"""Write-behind SQLite persistence for Triage Tree's InMemoryStore."""

from __future__ import annotations

import json
import logging
import sqlite3
from pathlib import Path

from sivkit.libs.model import Entity, dump_to_dict, load_from_dict
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore

log = logging.getLogger(__name__)


class SqlitePersistence:
    """Stores SivKit entities in a single SQLite WAL table."""

    def __init__(self, db_path: Path, store: InMemoryStore) -> None:
        self._db_path = db_path
        self._store = store
        self._conn: sqlite3.Connection | None = None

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
            self._store.load_data(entities, origin="persistence")
        return len(entities)

    def on_changes(self, delta: Delta, origin: str | None = None) -> None:
        if origin == "persistence" or self._conn is None:
            return
        with self._conn:
            for change in delta.changes():
                entity_id = change.entity_id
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
