"""Storage service owning the SivKit InMemoryStore, SQLite persistence, and WS sync."""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import attrs
from sivkit.libs.action import action
from sivkit.libs.model import dump_to_dict
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin
from sivkit.storage.starlette_sync import StarletteSyncEndpoint

from triage_tree_server.model import (
    BUFFER_ROOT_ID,
    SUGGESTIONS_ROOT_ID,
    TREE_ROOT_ID,
    Note,
    Suggestion,
    TaskItem,
)
from triage_tree_server.sqlite_persistence import SqlitePersistence
from triage_tree_server.t3_uri import normalize_resource_uri, parse_t3_thread_uri

log = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_human_assignee(uri: str | None) -> bool:
    return (uri or "").strip().lower() == "user:me"


def _same_agent_uri(
    a_uri: str,
    b_uri: str,
    *,
    local_environment_id: str | None = None,
) -> bool:
    a_norm = normalize_resource_uri(a_uri, local_environment_id=local_environment_id) if a_uri else ""
    b_norm = normalize_resource_uri(b_uri, local_environment_id=local_environment_id) if b_uri else ""
    if not a_norm or not b_norm:
        return False
    if a_norm == b_norm:
        return True
    a_ref = parse_t3_thread_uri(a_norm)
    b_ref = parse_t3_thread_uri(b_norm)
    if a_ref is not None and b_ref is not None and a_ref.thread_id == b_ref.thread_id:
        if not a_ref.environment_id or not b_ref.environment_id:
            return True
        return a_ref.environment_id == b_ref.environment_id
    return False


class StorageService:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.store = InMemoryStore()
        self.persistence = SqlitePersistence(data_dir / "triage_tree.db", self.store)
        self.ws_sync_endpoint = StarletteSyncEndpoint(self.store, role="authority")
        self.store.add_on_changes_callback(self._on_store_changes)

    def start(self) -> None:
        self.store.bind_to_current_thread()
        self.persistence.open()
        loaded = self.persistence.load_into_store()
        log.info("Loaded %d entities from %s", loaded, self.data_dir / "triage_tree.db")

    def stop(self) -> None:
        self.persistence.close()

    def _on_store_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        self.persistence.on_changes(delta, origin)

    def next_rank(self, parent_id: str, prepend: bool = False) -> float:
        siblings = [
            e
            for e in self.store.find(type=TaskItem, parent_id=parent_id)
            if isinstance(e, TaskItem)
        ]
        if not siblings:
            return 1.0
        ranks = sorted(s.rank for s in siblings)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    def next_suggestion_rank(self, prepend: bool = False) -> float:
        suggestions = [
            e
            for e in self.store.find(type=Suggestion, parent_id=SUGGESTIONS_ROOT_ID)
            if isinstance(e, Suggestion)
        ]
        if not suggestions:
            return 1.0
        ranks = sorted(s.rank for s in suggestions)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    def next_note_rank(self, parent_id: str, prepend: bool = False) -> float:
        siblings = [
            e
            for e in self.store.find(type=Note, parent_id=parent_id)
            if isinstance(e, Note)
        ]
        if not siblings:
            return 1.0
        ranks = sorted(s.rank for s in siblings)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    def get_ancestor_chain(self, parent_id: str) -> list[str]:
        """Return ordered ancestor TaskItem titles from tree root down to parent_id."""
        chain: list[str] = []
        seen: set[str] = set()
        cur_id = parent_id
        while cur_id and cur_id not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur_id not in seen:
            seen.add(cur_id)
            entity = self.store.find_one(id=cur_id)
            if not isinstance(entity, TaskItem):
                break
            chain.append(entity.title)
            cur_id = entity.parent_id
        chain.reverse()
        return chain

    def serialize_note(self, note: Note) -> dict[str, Any]:
        raw = dump_to_dict(note)
        raw["chain"] = self.get_ancestor_chain(note.parent_id)
        return raw

    def list_notes(
        self,
        *,
        parent_id: str | None = None,
        url: str | None = None,
        local_environment_id: str | None = None,
    ) -> list[Note]:
        notes = [e for e in self.store.find(type=Note) if isinstance(e, Note)]
        if parent_id is not None:
            notes = [n for n in notes if n.parent_id == parent_id]
        if url is not None:
            query_ref = parse_t3_thread_uri(url)
            try:
                norm_url = normalize_resource_uri(
                    url, local_environment_id=local_environment_id
                )
            except ValueError:
                norm_url = url

            def _matches(note: Note) -> bool:
                if not note.url:
                    return False
                if note.url == url or note.url == norm_url:
                    return True
                if query_ref is not None:
                    note_ref = parse_t3_thread_uri(note.url)
                    if note_ref is not None and note_ref.thread_id == query_ref.thread_id:
                        if query_ref.environment_id is None:
                            return True
                        return note_ref.environment_id == query_ref.environment_id
                return False

            notes = [n for n in notes if _matches(n)]
        notes.sort(key=lambda n: (n.rank, n.id))
        return notes

    def _validate_note_parent(self, parent_id: str) -> None:
        if parent_id in (TREE_ROOT_ID, BUFFER_ROOT_ID):
            return
        parent = self.store.find_one(id=parent_id)
        if parent is None:
            raise KeyError(f"Parent {parent_id!r} not found")
        if not isinstance(parent, TaskItem):
            raise ValueError(
                f"Parent {parent_id!r} must be a TaskItem, tree root, or buffer root"
            )

    @action("triage.add_note", issuer="service")
    def add_note(
        self,
        *,
        text: str = "",
        url: str = "",
        parent_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        style: dict[str, Any] | None = None,
        prepend: bool = False,
        note_id: str | None = None,
        local_environment_id: str | None = None,
    ) -> Note:
        resolved_parent = parent_id or BUFFER_ROOT_ID
        self._validate_note_parent(resolved_parent)
        content: dict[str, Any] = {}
        clean_text = text.strip()
        clean_url = url.strip()
        if clean_text:
            content["text"] = clean_text
        if clean_url:
            content["url"] = normalize_resource_uri(
                clean_url, local_environment_id=local_environment_id
            )
        if not content:
            raise ValueError("Note requires non-empty text or url")
        now = _now_iso()
        kwargs: dict[str, Any] = {
            "parent_id": resolved_parent,
            "content": content,
            "style": dict(style) if style else {},
            "metadata": dict(metadata) if metadata else {},
            "rank": self.next_note_rank(resolved_parent, prepend=prepend),
            "created": now,
            "modified": now,
        }
        if note_id:
            kwargs["id"] = note_id
        note = Note(**kwargs)
        self.store.insert_one(note)
        return note

    @action("triage.update_note", issuer="service")
    def update_note(
        self,
        note_id: str,
        *,
        parent_id: str | None = None,
        text: str | None = None,
        url: str | None = None,
        metadata: dict[str, Any] | None = None,
        style: dict[str, Any] | None = None,
        rank: float | None = None,
        local_environment_id: str | None = None,
    ) -> Note:
        existing = self.store.find_one(id=note_id)
        if not isinstance(existing, Note):
            raise KeyError(f"Note {note_id!r} not found")
        if parent_id is not None and parent_id != existing.parent_id:
            self._validate_note_parent(parent_id)
            existing.parent_id = parent_id
            if rank is None:
                existing.rank = self.next_note_rank(parent_id, prepend=False)
        if text is not None:
            existing.text = text
        if url is not None:
            existing.url = (
                normalize_resource_uri(url, local_environment_id=local_environment_id)
                if url.strip()
                else ""
            )
        if metadata is not None:
            existing.metadata = dict(metadata)
        if style is not None:
            existing.style = dict(style)
        if rank is not None:
            existing.rank = float(rank)
        existing.modified = _now_iso()
        self.store.update_one(existing)
        return existing

    @action("triage.remove_note", issuer="service")
    def remove_note(self, note_id: str) -> bool:
        existing = self.store.find_one(id=note_id)
        if not isinstance(existing, Note):
            return False
        self.store.remove_one(existing)
        return True

    def get_tree_summary(self) -> dict[str, Any]:
        """Return nested tree & buffer structure for LLM inspection."""
        all_items = [e for e in self.store.find(type=TaskItem) if isinstance(e, TaskItem)]
        by_parent: dict[str, list[TaskItem]] = {}
        for item in all_items:
            by_parent.setdefault(item.parent_id, []).append(item)
        for lst in by_parent.values():
            lst.sort(key=lambda x: (x.rank, x.id))

        notes_by_parent: dict[str, list[Note]] = {}
        for note in self.store.find(type=Note):
            if isinstance(note, Note):
                notes_by_parent.setdefault(note.parent_id, []).append(note)
        for lst in notes_by_parent.values():
            lst.sort(key=lambda x: (x.rank, x.id))

        def serialize_note_summary(note: Note) -> dict[str, Any]:
            out: dict[str, Any] = {
                "id": note.id,
                "parent_id": note.parent_id,
                "type_name": "Note",
            }
            if note.text:
                out["text"] = note.text
            if note.url:
                out["url"] = note.url
            if note.metadata:
                out["metadata"] = note.metadata
            return out

        def serialize_node(item: TaskItem) -> dict[str, Any]:
            node: dict[str, Any] = {
                "id": item.id,
                "parent_id": item.parent_id,
                "title": item.title,
            }
            if item.notes:
                node["notes"] = item.notes
            if item.metadata:
                node["metadata"] = item.metadata
            attachments = notes_by_parent.get(item.id, [])
            if attachments:
                node["attachments"] = [serialize_note_summary(n) for n in attachments]
            kids = by_parent.get(item.id, [])
            if kids:
                node["children"] = [serialize_node(k) for k in kids]
            return node

        summary: dict[str, Any] = {
            "tree_root_id": TREE_ROOT_ID,
            "nodes": [serialize_node(n) for n in by_parent.get(TREE_ROOT_ID, [])],
            "buffer": [serialize_note_summary(n) for n in notes_by_parent.get(BUFFER_ROOT_ID, [])],
        }
        root_attachments = notes_by_parent.get(TREE_ROOT_ID, [])
        if root_attachments:
            summary["attachments"] = [serialize_note_summary(n) for n in root_attachments]
        return summary

    def build_tree_entity_delta(
        self,
        tree_items: list[dict[str, Any]] | None = None,
        tree_ops: list[dict[str, Any]] | None = None,
        *,
        local_environment_id: str | None = None,
    ) -> dict[str, Any]:
        """Convert ergonomic tree_items / tree_ops specs into raw SivKit DeltaData."""
        delta_data: dict[str, Any] = {}
        rank_cursor: dict[str, float] = {}
        note_rank_cursor: dict[str, float] = {}
        created_task_ids: set[str] = set()
        created_parents: dict[str, str] = {}
        updated_parents: dict[str, str] = {}
        deleted_ids: set[str] = set()

        def alloc_rank(parent_id: str) -> float:
            if parent_id not in rank_cursor:
                rank_cursor[parent_id] = self.next_rank(parent_id, prepend=False)
            else:
                rank_cursor[parent_id] += 1.0
            return rank_cursor[parent_id]

        def alloc_note_rank(parent_id: str) -> float:
            if parent_id not in note_rank_cursor:
                note_rank_cursor[parent_id] = self.next_note_rank(parent_id, prepend=False)
            else:
                note_rank_cursor[parent_id] += 1.0
            return note_rank_cursor[parent_id]

        def parent_of(item_id: str) -> str | None:
            if item_id in updated_parents:
                return updated_parents[item_id]
            if item_id in created_parents:
                return created_parents[item_id]
            ent = self.store.find_one(id=item_id)
            return ent.parent_id if isinstance(ent, TaskItem) else None

        def validate_parent(parent_id: str, *, moving_task_id: str | None = None) -> None:
            if parent_id in (TREE_ROOT_ID, BUFFER_ROOT_ID):
                return
            if parent_id in deleted_ids:
                raise ValueError(f"Target parent {parent_id!r} is deleted in the same suggestion")
            if parent_id not in created_task_ids:
                parent_ent = self.store.find_one(id=parent_id)
                if parent_ent is None:
                    raise ValueError(f"Target parent {parent_id!r} not found")
                if not isinstance(parent_ent, TaskItem):
                    raise ValueError(
                        f"Target parent {parent_id!r} must be a TaskItem, tree root, or buffer root"
                    )
            if moving_task_id is not None:
                cur: str | None = parent_id
                seen: set[str] = set()
                while cur and cur not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur not in seen:
                    if cur == moving_task_id:
                        raise ValueError(
                            f"Cannot move TaskItem {moving_task_id!r} under itself or its descendant"
                        )
                    seen.add(cur)
                    cur = parent_of(cur)

        def create_task_tree(specs: list[dict[str, Any]], default_parent: str) -> None:
            for spec in specs:
                parent_id = str(spec.get("parent_id") or default_parent)
                validate_parent(parent_id)
                kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": str(spec.get("title", "")).strip() or "Untitled item",
                    "notes": str(spec.get("notes", "")),
                    "rank": (
                        float(spec["rank"])
                        if "rank" in spec and spec["rank"] is not None
                        else alloc_rank(parent_id)
                    ),
                    "metadata": dict(spec.get("metadata") or {}),
                }
                if spec.get("id"):
                    explicit_id = str(spec["id"])
                    if explicit_id in delta_data or self.store.find_one(id=explicit_id) is not None:
                        raise ValueError(f"Item id {explicit_id!r} already exists")
                    kwargs["id"] = explicit_id
                entity = TaskItem(**kwargs)
                delta_data[entity.id] = Change.create(entity).asdict()
                created_task_ids.add(entity.id)
                created_parents[entity.id] = parent_id
                children = spec.get("children") or []
                if isinstance(children, list) and children:
                    create_task_tree(children, entity.id)

        if tree_items:
            create_task_tree(tree_items, TREE_ROOT_ID)

        for spec in tree_ops or []:
            if not isinstance(spec, dict):
                raise ValueError("Each tree_ops entry must be an object")
            op = str(spec.get("op") or "").strip().lower()

            if op == "create":
                create_task_tree([spec], TREE_ROOT_ID)
                continue

            if op in ("add_note", "attach_note"):
                raw_url = str(spec.get("url") or spec.get("uri") or "").strip()
                raw_text = str(spec.get("text") or spec.get("title") or "").strip()
                if not raw_url and not raw_text:
                    raise ValueError(f"{op} op requires 'text' or 'url'")
                parent_id = str(spec.get("parent_id") or TREE_ROOT_ID)
                validate_parent(parent_id)
                content: dict[str, Any] = {}
                if raw_text:
                    content["text"] = raw_text
                if raw_url:
                    content["url"] = normalize_resource_uri(
                        raw_url, local_environment_id=local_environment_id
                    )
                now = _now_iso()
                kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "content": content,
                    "style": dict(spec.get("style") or {}),
                    "metadata": dict(spec.get("metadata") or {}),
                    "rank": (
                        float(spec["rank"])
                        if "rank" in spec and spec["rank"] is not None
                        else alloc_note_rank(parent_id)
                    ),
                    "created": now,
                    "modified": now,
                }
                if spec.get("id"):
                    explicit_id = str(spec["id"])
                    if explicit_id in delta_data or self.store.find_one(id=explicit_id) is not None:
                        raise ValueError(f"Note id {explicit_id!r} already exists")
                    kwargs["id"] = explicit_id
                note = Note(**kwargs)
                delta_data[note.id] = Change.create(note).asdict()
                continue

            if op == "promote":
                # Atomically convert a Note (e.g. from Buffer) into a TaskItem in the tree
                source_id = str(spec.get("id") or "").strip()
                if not source_id:
                    raise ValueError("promote op requires 'id'")
                if source_id in delta_data:
                    raise ValueError(f"Entity {source_id!r} was already mutated in this suggestion")
                existing = self.store.find_one(id=source_id)
                if not isinstance(existing, Note):
                    raise ValueError(f"Note {source_id!r} not found")
                parent_id = str(spec.get("parent_id") or TREE_ROOT_ID)
                validate_parent(parent_id)

                title = str(spec.get("title") or existing.text or existing.url or "Untitled item").strip()
                notes_val = str(spec.get("notes") or "")
                meta = dict(existing.metadata)
                if isinstance(spec.get("metadata"), dict):
                    for mk, mv in spec["metadata"].items():
                        if mv is None:
                            meta.pop(str(mk), None)
                        else:
                            meta[str(mk)] = mv
                task_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": title,
                    "notes": notes_val,
                    "rank": (
                        float(spec["rank"])
                        if "rank" in spec and spec["rank"] is not None
                        else alloc_rank(parent_id)
                    ),
                    "metadata": meta,
                }
                if spec.get("new_id"):
                    explicit_id = str(spec["new_id"])
                    if explicit_id in delta_data or self.store.find_one(id=explicit_id) is not None:
                        raise ValueError(f"Item id {explicit_id!r} already exists")
                    task_kwargs["id"] = explicit_id
                new_task = TaskItem(**task_kwargs)
                delta_data[existing.id] = Change.delete(existing).asdict()
                deleted_ids.add(existing.id)
                delta_data[new_task.id] = Change.create(new_task).asdict()
                created_task_ids.add(new_task.id)
                created_parents[new_task.id] = parent_id
                continue

            if op in ("move", "update"):
                target_id = str(spec.get("id") or "").strip()
                if not target_id:
                    raise ValueError(f"{op} op requires 'id'")
                if target_id in delta_data:
                    raise ValueError(f"Duplicate mutation for entity {target_id!r} in same suggestion")
                existing = self.store.find_one(id=target_id)
                if not isinstance(existing, (TaskItem, Note)):
                    raise ValueError(f"Item or note {target_id!r} not found")

                if op == "move" and not spec.get("parent_id"):
                    raise ValueError("move op requires 'parent_id'")

                new_parent = (
                    str(spec["parent_id"])
                    if spec.get("parent_id") is not None
                    else existing.parent_id
                )
                parent_changed = new_parent != existing.parent_id
                if parent_changed:
                    validate_parent(
                        new_parent,
                        moving_task_id=existing.id if isinstance(existing, TaskItem) else None,
                    )

                updates: dict[str, Any] = {}
                if parent_changed:
                    updates["parent_id"] = new_parent
                if "rank" in spec and spec["rank"] is not None:
                    updates["rank"] = float(spec["rank"])
                elif parent_changed:
                    updates["rank"] = (
                        alloc_rank(new_parent)
                        if isinstance(existing, TaskItem)
                        else alloc_note_rank(new_parent)
                    )

                if isinstance(existing, TaskItem):
                    if "title" in spec and spec["title"] is not None:
                        updates["title"] = str(spec["title"])
                    if "notes" in spec and spec["notes"] is not None:
                        updates["notes"] = str(spec["notes"])
                    if "metadata" in spec and spec["metadata"] is not None:
                        if not isinstance(spec["metadata"], dict):
                            raise ValueError("metadata must be an object")
                        merge = bool(spec.get("merge_metadata", True))
                        meta = dict(existing.metadata) if merge else {}
                        for mk, mv in spec["metadata"].items():
                            if mv is None:
                                meta.pop(str(mk), None)
                            else:
                                meta[str(mk)] = mv
                        updates["metadata"] = meta
                else:
                    content = dict(existing.content)
                    content_changed = False
                    if "text" in spec or "title" in spec:
                        raw_text = spec.get("text") if "text" in spec else spec.get("title")
                        if raw_text is not None:
                            s = str(raw_text).strip()
                            if s:
                                content["text"] = s
                            else:
                                content.pop("text", None)
                            content_changed = True
                    if "url" in spec or "uri" in spec:
                        raw_url = spec.get("url") if "url" in spec else spec.get("uri")
                        if raw_url is not None:
                            s = str(raw_url).strip()
                            if s:
                                content["url"] = normalize_resource_uri(
                                    s, local_environment_id=local_environment_id
                                )
                            else:
                                content.pop("url", None)
                            content_changed = True
                    if content_changed:
                        updates["content"] = content
                    if "metadata" in spec and spec["metadata"] is not None:
                        if not isinstance(spec["metadata"], dict):
                            raise ValueError("metadata must be an object")
                        merge = bool(spec.get("merge_metadata", True))
                        meta = dict(existing.metadata) if merge else {}
                        for mk, mv in spec["metadata"].items():
                            if mv is None:
                                meta.pop(str(mk), None)
                            else:
                                meta[str(mk)] = mv
                        updates["metadata"] = meta
                    if "style" in spec and spec["style"] is not None:
                        if not isinstance(spec["style"], dict):
                            raise ValueError("style must be an object")
                        updates["style"] = dict(spec["style"])
                    if updates:
                        updates["modified"] = _now_iso()

                new_entity = attrs.evolve(existing, **updates)
                change = Change.update(existing, new_entity)
                if not change.reverse_component and not change.forward_component:
                    raise ValueError(f"No fields changed for {target_id!r}")
                delta_data[existing.id] = change.asdict()
                updated_parents[existing.id] = new_entity.parent_id
                continue

            if op == "delete":
                target_id = str(spec.get("id") or "").strip()
                if not target_id:
                    raise ValueError("delete op requires 'id'")
                if target_id in deleted_ids:
                    continue
                if target_id in delta_data:
                    raise ValueError(f"Entity {target_id!r} was already mutated in this suggestion")
                existing = self.store.find_one(id=target_id)
                if not isinstance(existing, (TaskItem, Note)):
                    raise ValueError(f"Item or note {target_id!r} not found")

                if isinstance(existing, Note):
                    delta_data[existing.id] = Change.delete(existing).asdict()
                    deleted_ids.add(existing.id)
                else:
                    queue: list[TaskItem] = [existing]
                    seen_tasks: set[str] = {existing.id}
                    to_delete: list[TaskItem | Note] = []
                    while queue:
                        cur_task = queue.pop(0)
                        to_delete.append(cur_task)
                        for child in self.store.find(type=TaskItem, parent_id=cur_task.id):
                            if not isinstance(child, TaskItem) or child.id in seen_tasks:
                                continue
                            if child.id in updated_parents and updated_parents[child.id] != cur_task.id:
                                continue
                            seen_tasks.add(child.id)
                            queue.append(child)
                        for note in self.store.find(type=Note, parent_id=cur_task.id):
                            if not isinstance(note, Note):
                                continue
                            if note.id in updated_parents and updated_parents[note.id] != cur_task.id:
                                continue
                            to_delete.append(note)
                    for ent in to_delete:
                        if ent.id in deleted_ids or ent.id in delta_data:
                            continue
                        delta_data[ent.id] = Change.delete(ent).asdict()
                        deleted_ids.add(ent.id)
                continue

            raise ValueError(
                f"Unsupported tree_ops op {op!r}; expected create, add_note, attach_note, promote, move, update, or delete"
            )

        if not delta_data:
            raise ValueError("tree_items/tree_ops produced an empty delta")
        return delta_data

    @action("triage.add_item", issuer="service")
    def add_item(
        self,
        title: str,
        parent_id: str = TREE_ROOT_ID,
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

    def _resolve_suggestion_delta(
        self,
        delta: dict[str, Any] | None,
        tree_items: list[dict[str, Any]] | None,
        tree_ops: list[dict[str, Any]] | None,
        *,
        local_environment_id: str | None = None,
    ) -> dict[str, Any]:
        if delta is not None:
            if not isinstance(delta, dict) or not delta:
                raise ValueError("Suggestion 'delta' must be a non-empty SivKit DeltaData object")
            return delta
        if tree_items or tree_ops:
            return self.build_tree_entity_delta(
                tree_items=tree_items,
                tree_ops=tree_ops,
                local_environment_id=local_environment_id,
            )
        raise ValueError("Suggestion requires 'delta', 'tree_ops', or 'tree_items'")

    @action("triage.add_suggestion", issuer="service")
    def add_suggestion(
        self,
        note: str = "",
        delta: dict[str, Any] | None = None,
        tree_items: list[dict[str, Any]] | None = None,
        tree_ops: list[dict[str, Any]] | None = None,
        prepend: bool = False,
        suggestion_id: str | None = None,
        local_environment_id: str | None = None,
    ) -> Suggestion:
        resolved = self._resolve_suggestion_delta(
            delta, tree_items, tree_ops, local_environment_id=local_environment_id
        )
        kwargs: dict[str, Any] = {
            "parent_id": SUGGESTIONS_ROOT_ID,
            "delta_json": json.dumps(resolved, ensure_ascii=False),
            "note": note,
            "rank": self.next_suggestion_rank(prepend=prepend),
        }
        if suggestion_id:
            kwargs["id"] = suggestion_id
        sugg = Suggestion(**kwargs)
        self.store.insert_one(sugg)
        return sugg

    @action("triage.update_suggestion", issuer="service")
    def update_suggestion(
        self,
        suggestion_id: str,
        *,
        note: str | None = None,
        rank: float | None = None,
        delta: dict[str, Any] | None = None,
        tree_items: list[dict[str, Any]] | None = None,
        tree_ops: list[dict[str, Any]] | None = None,
        local_environment_id: str | None = None,
    ) -> Suggestion:
        existing = self.store.find_one(id=suggestion_id)
        if not isinstance(existing, Suggestion):
            raise KeyError(f"Suggestion {suggestion_id!r} not found")

        if note is not None:
            existing.note = note
        if rank is not None:
            existing.rank = float(rank)
        if delta is not None or tree_items is not None or tree_ops is not None:
            resolved = self._resolve_suggestion_delta(
                delta, tree_items, tree_ops, local_environment_id=local_environment_id
            )
            existing.delta_json = json.dumps(resolved, ensure_ascii=False)

        self.store.update_one(existing)
        return existing

    @action("triage.remove_suggestion", issuer="service")
    def remove_suggestion(self, suggestion_id: str) -> bool:
        existing = self.store.find_one(id=suggestion_id)
        if not isinstance(existing, Suggestion):
            return False
        self.store.remove_one(existing)
        return True

    @action("triage.assign_item", issuer="service")
    def _is_effectively_archived(self, item_id: str) -> bool:
        cur = self.store.find_one(id=item_id)
        seen: set[str] = set()
        while isinstance(cur, TaskItem) and cur.id not in seen:
            seen.add(cur.id)
            if cur.metadata.get("archived") == "true":
                return True
            cur = self.store.find_one(id=cur.parent_id)
        return False

    def assign_item(
        self,
        item_id: str,
        assignee: str | None,
        *,
        assignee_title: str = "",
        return_displaced_to_buffer: bool = True,
        return_to_buffer: bool = False,
        pending: bool = False,
        local_environment_id: str | None = None,
    ) -> TaskItem:
        """Set or clear the single assignee on a TaskItem atomically."""
        target = self.store.find_one(id=item_id)
        if not isinstance(target, TaskItem):
            raise KeyError(f"TaskItem {item_id!r} not found")

        raw_assignee = (assignee or "").strip()
        changes: list[Change] = []
        now = _now_iso()

        # Unassign
        if not raw_assignee:
            prev_uri = str(target.metadata.get("assignee") or "")
            if not prev_uri:
                return target
            prev_title = str(target.metadata.get("assignee-title") or "")
            next_meta = dict(target.metadata)
            next_meta.pop("assignee", None)
            next_meta.pop("assignee-title", None)
            next_meta.pop("assignee-pending", None)
            updated = attrs.evolve(target, metadata=next_meta)
            changes.append(Change.update(target, updated))
            if return_to_buffer and not _is_human_assignee(prev_uri):
                already_in_buf = any(
                    isinstance(n, Note)
                    and n.url
                    and _same_agent_uri(
                        n.url, prev_uri, local_environment_id=local_environment_id
                    )
                    for n in self.store.find(type=Note, parent_id=BUFFER_ROOT_ID)
                )
                if not already_in_buf:
                    content: dict[str, Any] = {"url": prev_uri}
                    if prev_title:
                        content["text"] = prev_title
                    changes.append(
                        Change.create(
                            Note(
                                parent_id=BUFFER_ROOT_ID,
                                content=content,
                                rank=self.next_note_rank(BUFFER_ROOT_ID, prepend=True),
                                created=now,
                                modified=now,
                            )
                        )
                    )
            self.store.apply_delta(Delta.from_changes(changes))
            result = self.store.find_one(id=item_id)
            assert isinstance(result, TaskItem)
            return result

        norm_uri = normalize_resource_uri(
            raw_assignee, local_environment_id=local_environment_id
        )
        is_human = _is_human_assignee(norm_uri)
        clean_title = assignee_title.strip()

        # Remove duplicate buffer notes for T3 agents
        if not is_human:
            for buf_note in list(self.store.find(type=Note, parent_id=BUFFER_ROOT_ID)):
                if (
                    isinstance(buf_note, Note)
                    and buf_note.url
                    and _same_agent_uri(
                        buf_note.url, norm_uri, local_environment_id=local_environment_id
                    )
                ):
                    changes.append(Change.delete(buf_note))

        prev_uri = str(target.metadata.get("assignee") or "")
        if prev_uri and _same_agent_uri(
            prev_uri, norm_uri, local_environment_id=local_environment_id
        ):
            if clean_title and target.metadata.get("assignee-title") != clean_title:
                next_meta = dict(target.metadata)
                next_meta["assignee"] = norm_uri
                next_meta["assignee-title"] = clean_title
                changes.append(Change.update(target, attrs.evolve(target, metadata=next_meta)))
            if changes:
                self.store.apply_delta(Delta.from_changes(changes))
            result = self.store.find_one(id=item_id)
            assert isinstance(result, TaskItem)
            return result

        # Clear T3 agent from any other active issue (archived issues keep historical assignee;
        # human "user:me" may own multiple issues)
        if not is_human:
            for other in list(self.store.find(type=TaskItem)):
                if not isinstance(other, TaskItem) or other.id == target.id:
                    continue
                if self._is_effectively_archived(other.id):
                    continue
                other_uri = str(other.metadata.get("assignee") or "")
                if other_uri and _same_agent_uri(
                    other_uri, norm_uri, local_environment_id=local_environment_id
                ):
                    other_meta = dict(other.metadata)
                    other_meta.pop("assignee", None)
                    other_meta.pop("assignee-title", None)
                    other_meta.pop("assignee-pending", None)
                    changes.append(Change.update(other, attrs.evolve(other, metadata=other_meta)))

        # Return displaced T3 agent assignee (if any) to Buffer
        if prev_uri and return_displaced_to_buffer and not _is_human_assignee(prev_uri):
            prev_title = str(target.metadata.get("assignee-title") or "")
            content = {"url": prev_uri}
            if prev_title:
                content["text"] = prev_title
            changes.append(
                Change.create(
                    Note(
                        parent_id=BUFFER_ROOT_ID,
                        content=content,
                        rank=self.next_note_rank(BUFFER_ROOT_ID, prepend=True),
                        created=now,
                        modified=now,
                    )
                )
            )

        next_meta = dict(target.metadata)
        next_meta["assignee"] = norm_uri
        if clean_title:
            next_meta["assignee-title"] = clean_title
        else:
            next_meta.pop("assignee-title", None)
        if pending and not is_human:
            next_meta["assignee-pending"] = "true"
        else:
            next_meta.pop("assignee-pending", None)
        changes.append(Change.update(target, attrs.evolve(target, metadata=next_meta)))

        self.store.apply_delta(Delta.from_changes(changes))
        result = self.store.find_one(id=item_id)
        assert isinstance(result, TaskItem)
        return result

    @action("triage.import_prototype_json", issuer="service")
    def import_prototype_json(self, payload: dict[str, Any], replace: bool = False) -> int:
        """Import nested {nodes, buffer} prototype JSON into TaskItem + buffer Note entities."""
        changes: list[Change] = []
        if replace:
            for existing in list(self.store.find(type=TaskItem)):
                changes.append(Change.delete(existing))

        imported_tasks: list[TaskItem] = []
        imported_notes: list[Note] = []

        def walk_tasks(items: list[dict[str, Any]], parent_id: str) -> None:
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
                imported_tasks.append(entity)
                children = raw.get("children") or []
                if isinstance(children, list) and children:
                    walk_tasks(children, entity.id)

        walk_tasks(payload.get("nodes") or [], TREE_ROOT_ID)

        now = _now_iso()
        for idx, raw in enumerate(payload.get("buffer") or [], start=1):
            text = str(raw.get("text") or raw.get("title") or "").strip()
            extra = str(raw.get("notes") or "").strip()
            full_text = f"{text}\n\n{extra}" if (text and extra) else (text or extra)
            url = str(raw.get("url") or raw.get("uri") or "").strip()
            content: dict[str, Any] = {}
            if full_text:
                content["text"] = full_text
            if url:
                content["url"] = url
            kwargs = {
                "parent_id": BUFFER_ROOT_ID,
                "content": content,
                "style": dict(raw.get("style") or {}),
                "metadata": dict(raw.get("meta") or raw.get("metadata") or {}),
                "rank": float(idx),
                "created": now,
                "modified": now,
            }
            if raw.get("id"):
                kwargs["id"] = str(raw["id"])
            imported_notes.append(Note(**kwargs))

        if replace:
            surviving_task_ids = {entity.id for entity in imported_tasks}
            for note in list(self.store.find(type=Note)):
                if isinstance(note, Note) and note.parent_id not in (
                    TREE_ROOT_ID,
                    *surviving_task_ids,
                ):
                    changes.append(Change.delete(note))

        for entity in imported_tasks:
            changes.append(Change.create(entity))
        for note in imported_notes:
            changes.append(Change.create(note))
        if changes:
            self.store.apply_delta(Delta.from_changes(changes))
        return len(imported_tasks) + len(imported_notes)
