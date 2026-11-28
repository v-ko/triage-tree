"""Storage service owning the SivKit InMemoryStore, SQLite persistence, and WS sync."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from sivkit.libs.action import action
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.websocket_sync_service import WebSocketSyncService

from triage_tree_server.model.task_item import (
    BUFFER_ROOT_ID,
    TREE_ROOT_ID,
    TaskItem,
)
from triage_tree_server.sqlite_persistence import SqlitePersistence

log = logging.getLogger(__name__)


class StorageService:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.store = InMemoryStore()
        self.persistence = SqlitePersistence(data_dir / "triage_tree.db", self.store)
        self.ws_sync_service = WebSocketSyncService(self.store, role="authority")
        self.store.add_on_changes_callback(self._on_store_changes)

    def start(self) -> None:
        self.persistence.open()
        loaded = self.persistence.load_into_store()
        log.info("Loaded %d entities from %s", loaded, self.data_dir / "triage_tree.db")

    def stop(self) -> None:
        self.persistence.close()

    def _on_store_changes(self, delta: Delta, origin: str | None = None) -> None:
        self.persistence.on_changes(delta, origin)

    def next_rank(self, parent_id: str, prepend: bool = False) -> float:
        siblings = [
            e for e in self.store.find(type=TaskItem, parent_id=parent_id)
            if isinstance(e, TaskItem)
        ]
        if not siblings:
            return 1.0
        ranks = sorted(s.rank for s in siblings)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    @action("triage.add_item", issuer="service")
    def add_item(
        self,
        title: str,
        parent_id: str = BUFFER_ROOT_ID,
        notes: str = "",
        metadata: dict[str, Any] | None = None,
        prepend: bool = False,
    ) -> TaskItem:
        item = TaskItem(
            parent_id=parent_id,
            title=title,
            notes=notes,
            rank=self.next_rank(parent_id, prepend=prepend),
            metadata=dict(metadata) if metadata else {},
        )
        self.store.insert_one(item)
        return item

    @action("triage.import_prototype_json", issuer="service")
    def import_prototype_json(self, payload: dict[str, Any], replace: bool = False) -> int:
        """Import nested {nodes, buffer} prototype JSON into flat SivKit TaskItem entities."""
        changes: list[Change] = []
        if replace:
            for existing in list(self.store.find(type=TaskItem)):
                changes.append(Change.delete(existing))

        imported: list[TaskItem] = []

        def walk(items: list[dict[str, Any]], parent_id: str) -> None:
            for idx, raw in enumerate(items, start=1):
                item_id = raw.get("id")
                kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": str(raw.get("title", "")),
                    "notes": str(raw.get("notes", "")),
                    "rank": float(idx),
                    "collapsed": bool(raw.get("collapsed", False)),
                    "metadata": dict(raw.get("meta") or raw.get("metadata") or {}),
                }
                if item_id:
                    kwargs["id"] = str(item_id)
                entity = TaskItem(**kwargs)
                imported.append(entity)
                children = raw.get("children") or []
                if isinstance(children, list) and children:
                    walk(children, entity.id)

        walk(payload.get("nodes") or [], TREE_ROOT_ID)
        walk(payload.get("buffer") or [], BUFFER_ROOT_ID)

        for entity in imported:
            changes.append(Change.create(entity))
        if changes:
            self.store.apply_delta(Delta.from_changes(changes))
        return len(imported)
