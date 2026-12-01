"""Write-behind SQLite persistence for Triage Tree's InMemoryStore."""

from __future__ import annotations

import json
import logging
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sivkit.libs.model import Entity, dump_to_dict, load_from_dict
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin

from triage_tree_server.model import BUFFER_ROOT_ID, SUGGESTIONS_ROOT_ID

log = logging.getLogger(__name__)


def _migrate_legacy_rows(conn: sqlite3.Connection, db_path: Path) -> None:
    """One-shot brittle migration for local working-dir DBs:
    - Drop legacy MarkdownDoc rows.
    - Convert ResourceNote -> Pamet-compatible Note.
    - Convert buffer TaskItem (parent_id == __buffer_root__) -> Note.
    - Convert pure-tree TandemSuggestion -> Suggestion (dropping external-md or stale buffer-item updates).
    """
    now_iso = datetime.now(timezone.utc).isoformat()

    cur = conn.execute("DELETE FROM entities WHERE type_name = 'MarkdownDoc'")
    if cur.rowcount:
        log.info("Purged %d legacy MarkdownDoc rows from %s", cur.rowcount, db_path)

    # 1. ResourceNote -> Note
    rn_rows = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'ResourceNote'"
    ).fetchall()
    for ent_id, raw_json in rn_rows:
        old = json.loads(raw_json)
        content: dict[str, Any] = {}
        title = str(old.get("title") or "").strip()
        uri = str(old.get("uri") or "").strip()
        notes = str(old.get("notes") or "").strip()
        if title:
            content["text"] = title
        elif notes:
            content["text"] = notes
        if uri:
            content["url"] = uri
        metadata: dict[str, Any] = {}
        if title and notes:
            metadata["notes"] = notes
        created = str(old.get("created_at") or now_iso)
        migrated = {
            "id": old.get("id", ent_id),
            "parent_id": old.get("parent_id", BUFFER_ROOT_ID),
            "content": content,
            "style": {},
            "metadata": metadata,
            "rank": float(old.get("rank", 1.0)),
            "created": created,
            "modified": created,
            "type_name": "Note",
        }
        conn.execute(
            "UPDATE entities SET type_name = 'Note', data_json = ? WHERE id = ?",
            (json.dumps(migrated, ensure_ascii=False), ent_id),
        )
    if rn_rows:
        log.info("Migrated %d ResourceNote rows to Note in %s", len(rn_rows), db_path)

    # 2. Buffer TaskItems -> Note
    migrated_buffer_task_ids: set[str] = set()
    ti_rows = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'TaskItem'"
    ).fetchall()
    for ent_id, raw_json in ti_rows:
        old = json.loads(raw_json)
        if old.get("parent_id") != BUFFER_ROOT_ID:
            continue
        title = str(old.get("title") or "").strip()
        notes = str(old.get("notes") or "").strip()
        text = f"{title}\n\n{notes}" if (title and notes) else (title or notes)
        content = {"text": text} if text else {}
        created = str(old.get("created_at") or now_iso)
        migrated = {
            "id": old.get("id", ent_id),
            "parent_id": BUFFER_ROOT_ID,
            "content": content,
            "style": {},
            "metadata": dict(old.get("metadata") or {}),
            "rank": float(old.get("rank", 1.0)),
            "created": created,
            "modified": created,
            "type_name": "Note",
        }
        conn.execute(
            "UPDATE entities SET type_name = 'Note', data_json = ? WHERE id = ?",
            (json.dumps(migrated, ensure_ascii=False), ent_id),
        )
        migrated_buffer_task_ids.add(ent_id)
    if migrated_buffer_task_ids:
        log.info(
            "Migrated %d buffer TaskItem rows to Note in %s",
            len(migrated_buffer_task_ids),
            db_path,
        )

    # 3. TandemSuggestion -> Suggestion
    ts_rows = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'TandemSuggestion'"
    ).fetchall()
    migrated_suggs = 0
    dropped_suggs = 0
    for ent_id, raw_json in ts_rows:
        old = json.loads(raw_json)
        # Drop legacy external-markdown tandem suggestions
        if old.get("right_delta_json"):
            conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
            dropped_suggs += 1
            continue
        raw_left = old.get("left_delta_json") or ""
        if not raw_left:
            conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
            dropped_suggs += 1
            continue
        try:
            parsed_left = json.loads(raw_left)
        except json.JSONDecodeError:
            conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
            dropped_suggs += 1
            continue
        delta = (
            parsed_left.get("delta")
            if isinstance(parsed_left, dict) and parsed_left.get("kind") == "entity_delta"
            else parsed_left
        )
        if not isinstance(delta, dict) or not delta:
            conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
            dropped_suggs += 1
            continue
        # Drop suggestions whose updates targeted now-migrated buffer TaskItems (field shapes changed)
        touches_migrated_buf = any(
            (isinstance(c, list) and len(c) == 3 and c[0] in migrated_buffer_task_ids)
            for c in delta.values()
        )
        if touches_migrated_buf:
            conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
            dropped_suggs += 1
            continue

        title = str(old.get("title") or "").strip()
        note = str(old.get("note") or "").strip()
        combined_note = note or title
        migrated = {
            "id": old.get("id", ent_id),
            "parent_id": old.get("parent_id", SUGGESTIONS_ROOT_ID),
            "delta_json": json.dumps(delta, ensure_ascii=False),
            "note": combined_note,
            "rank": float(old.get("rank", 1.0)),
            "created_at": str(old.get("created_at") or now_iso),
            "type_name": "Suggestion",
        }
        conn.execute(
            "UPDATE entities SET type_name = 'Suggestion', data_json = ? WHERE id = ?",
            (json.dumps(migrated, ensure_ascii=False), ent_id),
        )
        migrated_suggs += 1
    if ts_rows:
        log.info(
            "Migrated %d TandemSuggestion rows to Suggestion (dropped %d legacy/stale) in %s",
            migrated_suggs,
            dropped_suggs,
            db_path,
        )

    # 4. TaskItem metadata.container -> metadata.kind = "project"
    migrated_projects = 0
    ti_rows_post = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'TaskItem'"
    ).fetchall()
    for ent_id, raw_json in ti_rows_post:
        data = json.loads(raw_json)
        meta = data.get("metadata")
        if not isinstance(meta, dict) or "container" not in meta:
            continue
        raw_val = meta.pop("container")
        if raw_val is True or str(raw_val).strip().lower() == "true":
            meta.setdefault("kind", "project")
        data["metadata"] = meta
        conn.execute(
            "UPDATE entities SET data_json = ? WHERE id = ?",
            (json.dumps(data, ensure_ascii=False), ent_id),
        )
        migrated_projects += 1
    if migrated_projects:
        log.info(
            "Migrated %d legacy container TaskItem rows to kind=project in %s",
            migrated_projects,
            db_path,
        )


class SqlitePersistence:
    """Stores SivKit entities in a single SQLite WAL table."""

    def __init__(self, db_path: Path, store: InMemoryStore) -> None:
        self._db_path = db_path
        self._store = store
        self._conn: sqlite3.Connection | None = None
        self.origin = Origin("persistence")

    def open(self) -> None:
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self._db_path), check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS entities (
                id TEXT PRIMARY KEY,
                type_name TEXT NOT NULL,
                data_json TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_entities_type ON entities (type_name)"
        )
        _migrate_legacy_rows(conn, self._db_path)
        conn.commit()
        self._conn = conn

    def load_into_store(self) -> int:
        if self._conn is None:
            raise RuntimeError("SQLite persistence is not open")
        entities: list[Entity] = []
        rows = self._conn.execute("SELECT data_json FROM entities").fetchall()
        for (raw_json,) in rows:
            try:
                entities.append(load_from_dict(json.loads(raw_json)))
            except Exception:
                log.exception("Failed to deserialize entity: %s", raw_json)
        if entities:
            self._store.load_data(entities, origin=self.origin)
        return len(entities)

    def on_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        if origin is self.origin or self._conn is None:
            return
        with self._conn:
            for change_data in delta.asdict().values():
                entity_id = change_data[0]
                change = Change(change_data[0], change_data[1], change_data[2])
                if change.is_delete():
                    self._conn.execute("DELETE FROM entities WHERE id = ?", (entity_id,))
                else:
                    entity = self._store.find_one(id=entity_id)
                    if entity is None:
                        continue
                    entity_dict = dump_to_dict(entity)
                    type_name = entity_dict.get("type_name", type(entity).__name__)
                    self._conn.execute(
                        "INSERT OR REPLACE INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
                        (entity_id, type_name, json.dumps(entity_dict, ensure_ascii=False)),
                    )

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None
