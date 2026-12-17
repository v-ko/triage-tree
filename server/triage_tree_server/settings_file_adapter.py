"""File-system adapter persisting UserSettings from the config InMemoryStore to JSON.

Follows the SivKit config file adapter pattern (atomic_replace + UnknownFieldBuffer):
every mutation to the config store is serialized to ``{data_dir}/settings.json``.
"""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path

from sivkit.libs.model import Entity, UnknownFieldBuffer, dump_to_dict
from sivkit.storage.delta import Delta
from sivkit.storage.fs.ops import Conflict, atomic_replace, delete, make_folder
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin

from triage_tree_server.model.settings import USER_SETTINGS_ID, UserSettings

log = logging.getLogger(__name__)


def _config_bytes(
    entity: Entity, *, unknown_buffer: UnknownFieldBuffer | None = None
) -> bytes:
    data = (
        unknown_buffer.dump(entity)
        if unknown_buffer is not None
        else dump_to_dict(entity)
    )
    data.pop("parent_id", None)
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _write_config_file(path: Path, data: bytes | None) -> None:
    """Blocking: atomically replace a config file, or durably delete it."""
    if data is None:
        delete(path)
        return
    missing: list[Path] = []
    parent = path.parent
    while not parent.exists():
        missing.append(parent)
        parent = parent.parent
    for folder in reversed(missing):
        make_folder(folder)
    atomic_replace(path, data)


class SettingsFileAdapter:
    """Persists ``user-settings`` entity in ``config_store`` to a JSON file on disk."""

    def __init__(self, store: InMemoryStore, path: Path) -> None:
        self._store = store
        self.path = path
        self._unknown_fields = UnknownFieldBuffer()
        self._lock = asyncio.Lock()
        self._pending: set[asyncio.Task[None]] = set()
        self._closed = False
        self.last_error: str | None = None

    def load_into_store(self) -> UserSettings:
        """Read ``settings.json`` if present, or seed default ``UserSettings`` into store."""
        entity: UserSettings
        if self.path.exists():
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if not isinstance(raw, dict):
                    raise ValueError(f"Expected dict in {self.path}, got {type(raw).__name__}")
                raw.setdefault("id", USER_SETTINGS_ID)
                raw.setdefault("parent_id", "")
                raw.setdefault("type_name", "UserSettings")
                raw_target = raw.get("thread_open_target")
                if raw_target not in ("vii", "t3"):
                    raw["thread_open_target"] = "vii"
                raw.setdefault("theme_preference", "auto")
                raw.setdefault("default_t3_project_id", None)
                loaded = self._unknown_fields.load(raw)
                if not isinstance(loaded, UserSettings):
                    raise ValueError(f"Unexpected settings entity type: {type(loaded).__name__}")
                entity = loaded
            except Exception as exc:
                log.warning("Failed to load %s (%s); using defaults", self.path, exc)
                entity = UserSettings(id=USER_SETTINGS_ID)
        else:
            entity = UserSettings(id=USER_SETTINGS_ID)

        if self._store.find_one(id=entity.id):
            self._store.update_one(entity)
        else:
            self._store.insert_one(entity)
        return entity

    def on_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        for change in delta.changes():
            if change.entity_id != USER_SETTINGS_ID:
                continue
            if self._closed:
                return
            if change.is_delete():
                self._unknown_fields.drop(USER_SETTINGS_ID)
                payload: bytes | None = None
            else:
                entity = self._store.find_one(id=USER_SETTINGS_ID)
                if entity is None:
                    continue
                payload = _config_bytes(entity, unknown_buffer=self._unknown_fields)

            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                # Synchronous fallback outside an event loop (e.g. unit tests)
                self._write_sync(payload)
                continue

            task = loop.create_task(self._write_async(payload))
            self._pending.add(task)
            task.add_done_callback(self._on_write_done)

    def _write_sync(self, payload: bytes | None) -> None:
        try:
            _write_config_file(self.path, payload)
            self.last_error = None
        except (OSError, Conflict) as exc:
            self.last_error = f"Failed to write {self.path}: {exc}"
            log.error("SettingsFileAdapter: %s", self.last_error)

    async def _write_async(self, payload: bytes | None) -> None:
        async with self._lock:
            try:
                await asyncio.to_thread(_write_config_file, self.path, payload)
                self.last_error = None
            except (OSError, Conflict) as exc:
                self.last_error = f"Failed to write {self.path}: {exc}"
                log.error("SettingsFileAdapter: %s", self.last_error)

    def _on_write_done(self, task: asyncio.Task[None]) -> None:
        self._pending.discard(task)
        if not task.cancelled():
            task.exception()

    async def flush(self) -> None:
        if self._pending:
            await asyncio.shield(asyncio.gather(*list(self._pending)))

    async def close(self) -> None:
        self._closed = True
        await self.flush()
