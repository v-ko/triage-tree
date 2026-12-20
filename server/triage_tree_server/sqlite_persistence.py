"""Write-behind SQLite persistence for Triage Tree's InMemoryStore."""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import attrs
from sivkit.libs.model import (
    Entity,
    dump_to_dict,
    get_entity_class_by_name,
    load_from_dict,
)
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin

from triage_tree_server.model import (
    ACTIVE_CHAT_STATE_ID,
    BUFFER_ROOT_ID,
    SUGGESTIONS_ROOT_ID,
    TREE_ROOT_ID,
    UNPLACED_AGENTS_ROOT_ID,
)
from triage_tree_server.model.periodic import normalize_period_spec
from triage_tree_server.t3_uri import parse_t3_thread_uri

log = logging.getLogger(__name__)


def _parse_float(raw: Any, default: float = 0.0) -> float:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return default
    return val if val == val else default


def _parse_depends_on(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    if isinstance(raw, str):
        return [part.strip() for part in raw.split(",") if part.strip()]
    return []


def _make_t3_thread_dict(
    *,
    thread_id: str,
    parent_id: str,
    environment_id: str | None,
    name: str,
    rank: float,
    pending_dispatch: bool,
    created_at: str,
) -> dict[str, Any]:
    return {
        "id": thread_id,
        "parent_id": parent_id,
        "name": name,
        "display_state": "regular",
        "pending_dispatch": pending_dispatch,
        "rank": float(rank),
        "metadata": {},
        "created_at": created_at,
        "environment_id": environment_id,
        "t3_project_id": None,
        "worktree_path": None,
        "branch": None,
        "raw_status": "idle",
        "settled": False,
        "unread": False,
        "archived": False,
        "pinned": False,
        "is_subagent": False,
        "is_running": False,
        "context_used_tokens": None,
        "context_max_tokens": None,
        "snoozed_until": None,
        "pending_request": None,
        "updated_at": "",
        "type_name": "T3Thread",
    }


def _migrate_legacy_rows(conn: sqlite3.Connection, db_path: Path) -> None:
    """One-shot idempotent migrations for local SQLite DBs up to the reworked entity model:
    1. Purge legacy MarkdownDoc rows.
    2. Convert ResourceNote -> Note (then T3-URI Notes become T3Thread in step 5).
    3. Convert buffer TaskItem (parent_id == __buffer_root__) -> Note.
    4. Convert TandemSuggestion -> Suggestion (dropping legacy markdown suggestions).
    5. Migrate legacy TaskItem -> Project or typed TaskItem (+ T3Thread for active T3 assignees).
    6. Migrate legacy Note -> T3Thread (for T3 URIs) or Note(TreeNode) (created_at/modified_at).
    """
    now_iso = datetime.now(timezone.utc).isoformat()

    cur = conn.execute("DELETE FROM entities WHERE type_name = 'MarkdownDoc'")
    if cur.rowcount:
        log.info("Purged %d legacy MarkdownDoc rows from %s", cur.rowcount, db_path)

    # 1. ResourceNote -> Note
    migrated_rn_ids: set[str] = set()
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
            "created_at": created,
            "modified_at": created,
            "private": False,
            "archived_at": None,
            "type_name": "Note",
        }
        conn.execute(
            "UPDATE entities SET type_name = 'Note', data_json = ? WHERE id = ?",
            (json.dumps(migrated, ensure_ascii=False), ent_id),
        )
        migrated_rn_ids.add(ent_id)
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
        notes = str(old.get("notes") or old.get("description") or "").strip()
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
            "created_at": created,
            "modified_at": created,
            "private": False,
            "archived_at": None,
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

    # 3b. Project -> Folder (adds done, importance, frozen, depends_on)
    proj_rows = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Project'"
    ).fetchall()
    for ent_id, raw_json in proj_rows:
        old = json.loads(raw_json)
        folder_dict = {
            "id": old.get("id", ent_id),
            "parent_id": str(old.get("parent_id") or TREE_ROOT_ID),
            "rank": float(old.get("rank", 1.0)),
            "created_at": str(old.get("created_at") or now_iso),
            "title": str(old.get("title") or ""),
            "description": str(old.get("description") or ""),
            "is_project": bool(old.get("is_project", True)),
            "done": bool(old.get("done", False)),
            "importance": max(0.0, min(10.0, round(_parse_float(old.get("importance", 0.0), 0.0), 1))),
            "frozen": bool(old.get("frozen", False)),
            "frozen_until": old.get("frozen_until"),
            "frozen_since": old.get("frozen_since"),
            "depends_on": _parse_depends_on(old.get("depends_on")),
            "t3_project_id": old.get("t3_project_id"),
            "private": bool(old.get("private", False)),
            "archived_at": old.get("archived_at"),
            "metadata": dict(old.get("metadata") or {}) if isinstance(old.get("metadata"), dict) else {},
            "type_name": "Folder",
        }
        conn.execute(
            "UPDATE entities SET type_name = 'Folder', data_json = ? WHERE id = ?",
            (json.dumps(folder_dict, ensure_ascii=False), ent_id),
        )
    if proj_rows:
        log.info("Migrated %d Project rows to Folder in %s", len(proj_rows), db_path)

    # Backfill is_project on any existing Folder rows missing the field
    folder_rows_check = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Folder'"
    ).fetchall()
    backfilled_folders = 0
    for ent_id, raw_json in folder_rows_check:
        old = json.loads(raw_json)
        if "is_project" in old:
            continue
        old["is_project"] = False
        conn.execute(
            "UPDATE entities SET data_json = ? WHERE id = ?",
            (json.dumps(old, ensure_ascii=False), ent_id),
        )
        backfilled_folders += 1
    if backfilled_folders:
        log.info("Backfilled is_project on %d Folder rows in %s", backfilled_folders, db_path)

    # Track all existing entity IDs so we never overwrite an unrelated entity on T3Thread creation
    all_entity_ids: set[str] = set()
    existing_t3_ids: set[str] = set()
    for row_id, row_type in conn.execute("SELECT id, type_name FROM entities").fetchall():
        all_entity_ids.add(row_id)
        if row_type == "T3Thread":
            existing_t3_ids.add(row_id)

    # 4. Legacy TaskItem (notes/collapsed/untyped metadata) -> Folder or typed TaskItem + T3Thread
    migrated_folders = 0
    migrated_tasks = 0
    created_agents_from_tasks = 0
    ti_rows_post = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'TaskItem' ORDER BY id"
    ).fetchall()

    # Pre-scan parent & archived state across all TreeNodes so archived subtrees don't spawn live agents
    parent_by_id: dict[str, str] = {}
    directly_archived_ids: set[str] = set()
    for row_id, row_type, row_json in conn.execute(
        "SELECT id, type_name, data_json FROM entities WHERE type_name IN ('Folder', 'Project', 'TaskItem', 'Note')"
    ).fetchall():
        d = json.loads(row_json)
        parent_by_id[row_id] = str(d.get("parent_id") or "")
        meta_d = d.get("metadata") if isinstance(d.get("metadata"), dict) else {}
        if (
            d.get("archived_at")
            or meta_d.get("archived-at")
            or meta_d.get("archived") is True
            or str(meta_d.get("archived") or "").strip().lower() == "true"
        ):
            directly_archived_ids.add(row_id)

    def _is_archived_in_db(node_id: str) -> bool:
        cur_id = node_id
        seen: set[str] = set()
        while cur_id and cur_id not in seen:
            seen.add(cur_id)
            if cur_id in directly_archived_ids:
                return True
            cur_id = parent_by_id.get(cur_id, "")
        return False

    for ent_id, raw_json in ti_rows_post:
        old = json.loads(raw_json)
        if "description" in old and "notes" not in old and "collapsed" not in old:
            continue

        meta_in = old.get("metadata")
        meta: dict[str, Any] = dict(meta_in) if isinstance(meta_in, dict) else {}
        created_at = str(old.get("created_at") or now_iso)
        parent_id = str(old.get("parent_id") or TREE_ROOT_ID)
        rank = float(old.get("rank", 1.0))
        title = str(old.get("title") or "")
        description = str(old.get("description") if "description" in old else old.get("notes") or "")

        raw_kind = str(meta.pop("kind", "") or "").strip().lower()
        raw_container = meta.pop("container", None)
        is_folder = (
            raw_kind in ("project", "folder")
            or raw_container is True
            or str(raw_container).strip().lower() == "true"
        )

        raw_archived = meta.pop("archived", None)
        archived_at_raw = str(meta.pop("archived-at", "") or "").strip()
        is_archived = bool(archived_at_raw) or raw_archived is True or str(raw_archived).strip().lower() == "true"
        effectively_archived = is_archived or _is_archived_in_db(ent_id)
        archived_at = archived_at_raw or (now_iso if is_archived else None)

        private = str(meta.pop("private", "") or "").strip().lower() == "true"
        t3_project_id = str(meta.pop("t3-project-id", "") or "").strip() or None

        assignee_uri = str(meta.pop("assignee", "") or "").strip()
        assignee_title = str(meta.pop("assignee-title", "") or "").strip()
        assignee_pending = str(meta.pop("assignee-pending", "") or "").strip().lower() == "true"
        assignee_ref = parse_t3_thread_uri(assignee_uri) if assignee_uri else None

        if is_folder:
            raw_status = str(meta.pop("status", "") or "").strip()
            done = raw_status == "done"
            importance = max(0.0, min(10.0, round(_parse_float(meta.pop("importance", 0.0), 0.0), 1)))
            frozen_until = str(meta.pop("frozen-until", "") or "").strip() or None
            frozen_since = str(meta.pop("frozen-since", "") or "").strip() or None
            raw_frozen = meta.pop("frozen", None)
            frozen = bool(frozen_until) or raw_frozen is True or str(raw_frozen).strip().lower() == "true"
            depends_on = _parse_depends_on(meta.pop("depends-on", None))
            clean_meta = {str(k): str(v) for k, v in meta.items() if v is not None}
            folder_dict = {
                "id": old.get("id", ent_id),
                "parent_id": parent_id,
                "rank": rank,
                "created_at": created_at,
                "title": title,
                "description": description,
                "is_project": raw_kind == "project",
                "done": done,
                "importance": importance,
                "frozen": frozen,
                "frozen_until": frozen_until,
                "frozen_since": frozen_since,
                "depends_on": depends_on,
                "t3_project_id": t3_project_id,
                "private": private,
                "archived_at": archived_at,
                "metadata": clean_meta,
                "type_name": "Folder",
            }
            conn.execute(
                "UPDATE entities SET type_name = 'Folder', data_json = ? WHERE id = ?",
                (json.dumps(folder_dict, ensure_ascii=False), ent_id),
            )
            migrated_folders += 1
        else:
            raw_status = str(meta.pop("status", "") or "").strip()
            if raw_status not in ("", "ready", "in-progress", "done", "rejected"):
                raw_status = ""
            importance = max(0.0, min(10.0, round(_parse_float(meta.pop("importance", 0.0), 0.0), 1)))
            frozen_until = str(meta.pop("frozen-until", "") or "").strip() or None
            frozen_since = str(meta.pop("frozen-since", "") or "").strip() or None
            raw_frozen = meta.pop("frozen", None)
            frozen = bool(frozen_until) or raw_frozen is True or str(raw_frozen).strip().lower() == "true"

            period = str(meta.pop("period", "") or "").strip() or None
            period_days = str(meta.pop("period-days", "") or "").strip() or None
            next_due = str(meta.pop("next-due", "") or "").strip() or None
            last_done = str(meta.pop("last-done", "") or "").strip() or None
            # Drop retired legacy active-* metadata keys
            meta.pop("active", None)
            meta.pop("active-until", None)
            meta.pop("active-since", None)

            depends_on = _parse_depends_on(meta.pop("depends-on", None))
            human_assignee = "user:me" if assignee_uri.lower() == "user:me" else None
            last_assignee_name = (assignee_title or None) if (effectively_archived and assignee_uri) else None
            clean_meta = {str(k): str(v) for k, v in meta.items() if v is not None}

            task_dict = {
                "id": old.get("id", ent_id),
                "parent_id": parent_id,
                "rank": rank,
                "created_at": created_at,
                "title": title,
                "description": description,
                "status": raw_status,
                "importance": importance,
                "tomatoes": 0,
                "frozen": frozen,
                "frozen_until": frozen_until,
                "frozen_since": frozen_since,
                "period": period,
                "period_days": period_days,
                "next_due": next_due,
                "last_done": last_done,
                "period_history": [],
                "depends_on": depends_on,
                "human_assignee": human_assignee,
                "last_assignee_name": last_assignee_name,
                "private": private,
                "archived_at": archived_at,
                "external_ref": None,
                "metadata": clean_meta,
                "type_name": "TaskItem",
            }
            conn.execute(
                "UPDATE entities SET type_name = 'TaskItem', data_json = ? WHERE id = ?",
                (json.dumps(task_dict, ensure_ascii=False), ent_id),
            )
            migrated_tasks += 1

        if assignee_ref is not None and not effectively_archived and assignee_ref.thread_id not in existing_t3_ids:
            if assignee_ref.thread_id in all_entity_ids:
                log.warning(
                    "Skipping T3Thread migration for %r: id collides with existing non-T3Thread entity",
                    assignee_ref.thread_id,
                )
            else:
                t3_dict = _make_t3_thread_dict(
                    thread_id=assignee_ref.thread_id,
                    parent_id=old.get("id", ent_id),
                    environment_id=assignee_ref.environment_id,
                    name=assignee_title,
                    rank=1.0,
                    pending_dispatch=assignee_pending,
                    created_at=created_at,
                )
                conn.execute(
                    "INSERT INTO entities (id, type_name, data_json) VALUES (?, 'T3Thread', ?)",
                    (assignee_ref.thread_id, json.dumps(t3_dict, ensure_ascii=False)),
                )
                all_entity_ids.add(assignee_ref.thread_id)
                existing_t3_ids.add(assignee_ref.thread_id)
                created_agents_from_tasks += 1

    if migrated_folders or migrated_tasks:
        log.info(
            "Migrated %d Folders, %d TaskItems, %d active T3Thread placements in %s",
            migrated_folders,
            migrated_tasks,
            created_agents_from_tasks,
            db_path,
        )

    # 5. Legacy Notes -> T3Thread (for legacy T3 URIs) or Note(TreeNode) (created_at/modified_at)
    migrated_t3_notes = 0
    migrated_plain_notes = 0
    note_rows = conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Note' ORDER BY id"
    ).fetchall()
    for ent_id, raw_json in note_rows:
        old = json.loads(raw_json)
        is_legacy_note = (
            "created" in old
            or "modified" in old
            or "created_at" not in old
            or ent_id in migrated_rn_ids
        )
        if not is_legacy_note:
            continue

        content = dict(old.get("content") or {}) if isinstance(old.get("content"), dict) else {}
        url = str(content.get("url") or "").strip()
        ref = parse_t3_thread_uri(url) if url else None
        created_at = str(old.get("created_at") or old.get("created") or now_iso)
        modified_at = str(old.get("modified_at") or old.get("modified") or created_at)
        raw_parent = str(old.get("parent_id") or BUFFER_ROOT_ID)

        if ref is not None and not _is_archived_in_db(raw_parent):
            t3_parent = BUFFER_ROOT_ID if raw_parent == TREE_ROOT_ID else raw_parent
            if ref.thread_id in existing_t3_ids:
                # Agent already exists from an active issue or earlier migration; remove duplicate T3 note
                if ent_id != ref.thread_id:
                    conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
                    all_entity_ids.discard(ent_id)
                migrated_t3_notes += 1
                continue
            if ref.thread_id not in all_entity_ids or ent_id == ref.thread_id:
                t3_dict = _make_t3_thread_dict(
                    thread_id=ref.thread_id,
                    parent_id=t3_parent,
                    environment_id=ref.environment_id,
                    name=str(content.get("text") or "").strip(),
                    rank=float(old.get("rank", 1.0)),
                    pending_dispatch=False,
                    created_at=created_at,
                )
                if ent_id == ref.thread_id:
                    conn.execute(
                        "UPDATE entities SET type_name = 'T3Thread', data_json = ? WHERE id = ?",
                        (json.dumps(t3_dict, ensure_ascii=False), ent_id),
                    )
                else:
                    conn.execute(
                        "INSERT INTO entities (id, type_name, data_json) VALUES (?, 'T3Thread', ?)",
                        (ref.thread_id, json.dumps(t3_dict, ensure_ascii=False)),
                    )
                    conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
                    all_entity_ids.discard(ent_id)
                all_entity_ids.add(ref.thread_id)
                existing_t3_ids.add(ref.thread_id)
                migrated_t3_notes += 1
                continue
            log.warning(
                "Keeping legacy T3 Note %r as Note: thread id %r collides with existing non-T3Thread entity",
                ent_id,
                ref.thread_id,
            )

        note_dict = {
            "id": old.get("id", ent_id),
            "parent_id": str(old.get("parent_id") or BUFFER_ROOT_ID),
            "rank": float(old.get("rank", 1.0)),
            "created_at": created_at,
            "content": content,
            "style": dict(old.get("style") or {}) if isinstance(old.get("style"), dict) else {},
            "metadata": dict(old.get("metadata") or {}) if isinstance(old.get("metadata"), dict) else {},
            "modified_at": modified_at,
            "private": bool(old.get("private", False)),
            "archived_at": old.get("archived_at", None),
            "type_name": "Note",
        }
        conn.execute(
            "UPDATE entities SET type_name = 'Note', data_json = ? WHERE id = ?",
            (json.dumps(note_dict, ensure_ascii=False), ent_id),
        )
        migrated_plain_notes += 1

    if migrated_t3_notes or migrated_plain_notes:
        log.info(
            "Migrated %d T3 Notes -> T3Thread and %d Notes -> Note(TreeNode) in %s",
            migrated_t3_notes,
            migrated_plain_notes,
            db_path,
        )

    # 6. Migrate periodic TaskItems -> Periodic Folders and strip retired periodic fields from TaskItems
    migrated_periodic_hosts = 0
    stripped_task_periodic = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'TaskItem'"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(old, dict):
            continue
        raw_period = normalize_period_spec(old.get("period"))
        if raw_period:
            raw_days = str(old.get("period_days") or "").strip() or None
            raw_anchor = (
                str(old.get("period_anchor") or old.get("next_due") or old.get("created_at") or "")
                .strip()[:10]
                or None
            )
            folder_dict = {
                "id": old.get("id", ent_id),
                "parent_id": str(old.get("parent_id") or TREE_ROOT_ID),
                "rank": float(old.get("rank", 1.0)),
                "created_at": str(old.get("created_at") or now_iso),
                "title": str(old.get("title") or ""),
                "description": str(old.get("description") or ""),
                "is_project": False,
                "is_periodic": True,
                "period": raw_period,
                "period_days": raw_days,
                "period_anchor": raw_anchor,
                "done": False,
                "importance": max(
                    0.0, min(10.0, round(_parse_float(old.get("importance", 0.0), 0.0), 1))
                ),
                "frozen": bool(old.get("frozen", False)),
                "frozen_until": old.get("frozen_until"),
                "frozen_since": old.get("frozen_since"),
                "depends_on": _parse_depends_on(old.get("depends_on")),
                "t3_project_id": None,
                "private": bool(old.get("private", False)),
                "archived_at": old.get("archived_at"),
                "metadata": dict(old.get("metadata") or {})
                if isinstance(old.get("metadata"), dict)
                else {},
                "type_name": "Folder",
            }
            conn.execute(
                "UPDATE entities SET type_name = 'Folder', data_json = ? WHERE id = ?",
                (json.dumps(folder_dict, ensure_ascii=False), ent_id),
            )
            migrated_periodic_hosts += 1
            continue
        removed = False
        for retired_key in ("period", "period_days", "next_due", "last_done", "period_history"):
            if retired_key in old:
                old.pop(retired_key, None)
                removed = True
        if removed:
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            stripped_task_periodic += 1
    if migrated_periodic_hosts or stripped_task_periodic:
        log.info(
            "Migrated %d periodic TaskItems -> Periodic Folders and cleaned %d TaskItems in %s",
            migrated_periodic_hosts,
            stripped_task_periodic,
            db_path,
        )

    # 7. Rename status `testing-needed` -> `qa-needed` on TaskItems and drop stale `test` QueuedActions
    migrated_qa_items = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'TaskItem'"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if isinstance(old, dict) and old.get("status") == "testing-needed":
            old["status"] = "qa-needed"
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            migrated_qa_items += 1
    removed_test_queue = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'QueuedAction'"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if isinstance(old, dict) and old.get("action_kind") == "test":
            conn.execute("DELETE FROM entities WHERE id = ?", (ent_id,))
            removed_test_queue += 1
    if migrated_qa_items or removed_test_queue:
        log.info(
            "Migrated %d TaskItems (testing-needed -> qa-needed) and removed %d legacy test QueuedActions in %s",
            migrated_qa_items,
            removed_test_queue,
            db_path,
        )

    # 8. Migrate Folder `next_due` -> `period_anchor` and backfill `periodic-occ` on spawned items
    migrated_anchors = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Folder'"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(old, dict):
            continue
        changed = False
        if "next_due" in old:
            legacy_due = str(old.pop("next_due") or "").strip() or None
            if old.get("is_periodic") and not old.get("period_anchor"):
                created_day = str(old.get("created_at") or "").strip()[:10] or None
                old["period_anchor"] = created_day or legacy_due
            elif "period_anchor" not in old:
                old["period_anchor"] = None
            changed = True
        if changed:
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            migrated_anchors += 1

    backfilled_occ = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name IN ('TaskItem', 'Folder')"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(old, dict):
            continue
        meta = old.get("metadata")
        if not isinstance(meta, dict) or not str(meta.get("periodic-host") or "").strip():
            continue
        if str(meta.get("periodic-occ") or "").strip():
            continue
        occ = str(old.get("leeway_until") or old.get("frozen_until") or "").strip()
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", occ):
            m = re.search(r"\((\d{4}-\d{2}-\d{2})\)\s*$", str(old.get("title") or ""))
            occ = m.group(1) if m else ""
        if occ:
            meta["periodic-occ"] = occ
            old["metadata"] = meta
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            backfilled_occ += 1
    if migrated_anchors or backfilled_occ:
        log.info(
            "Migrated %d Folders (next_due -> period_anchor) and backfilled periodic-occ on %d spawned items in %s",
            migrated_anchors,
            backfilled_occ,
            db_path,
        )

    # 9. Rename `frozen_until`/`frozen_since` -> `leeway_until`/`leeway_since` on TaskItem and Folder
    migrated_leeway_fields = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name IN ('TaskItem', 'Folder')"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(old, dict):
            continue
        changed = False
        if "frozen_until" in old:
            legacy_until = old.pop("frozen_until")
            if "leeway_until" not in old:
                old["leeway_until"] = legacy_until
            changed = True
        if "frozen_since" in old:
            legacy_since = old.pop("frozen_since")
            if "leeway_since" not in old:
                old["leeway_since"] = legacy_since
            changed = True
        if changed:
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            migrated_leeway_fields += 1
    if migrated_leeway_fields:
        log.info(
            "Migrated %d TaskItem/Folder rows (frozen_until/since -> leeway_until/since) in %s",
            migrated_leeway_fields,
            db_path,
        )

    # 9b. Rewrite pending Suggestion `delta_json` payloads that still carry legacy `frozen_until`/`frozen_since`
    migrated_sugg_leeway = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Suggestion'"
    ).fetchall():
        try:
            sugg = json.loads(raw_json)
            delta_raw = sugg.get("delta_json")
            delta = json.loads(delta_raw) if isinstance(delta_raw, str) else None
        except Exception:
            continue
        if not isinstance(delta, dict):
            continue
        sugg_changed = False
        for change_val in delta.values():
            if not (isinstance(change_val, list) and len(change_val) == 3):
                continue
            for side in (change_val[1], change_val[2]):
                if not isinstance(side, dict):
                    continue
                if "frozen_until" in side:
                    legacy_u = side.pop("frozen_until")
                    if "leeway_until" not in side:
                        side["leeway_until"] = legacy_u
                    sugg_changed = True
                if "frozen_since" in side:
                    legacy_s = side.pop("frozen_since")
                    if "leeway_since" not in side:
                        side["leeway_since"] = legacy_s
                    sugg_changed = True
        if sugg_changed:
            sugg["delta_json"] = json.dumps(delta, ensure_ascii=False)
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(sugg, ensure_ascii=False), ent_id),
            )
            migrated_sugg_leeway += 1
    if migrated_sugg_leeway:
        log.info(
            "Migrated %d pending Suggestion deltas (frozen_until/since -> leeway_until/since) in %s",
            migrated_sugg_leeway,
            db_path,
        )

    # 10. Migrate legacy numeric 0 / 0.0 importance to null (unset) on TaskItem and Folder
    migrated_unset_imp = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name IN ('TaskItem', 'Folder')"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(old, dict):
            continue
        imp_val = old.get("importance")
        if isinstance(imp_val, (int, float)) and not isinstance(imp_val, bool) and imp_val <= 0:
            old["importance"] = None
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            migrated_unset_imp += 1
    if migrated_unset_imp:
        log.info(
            "Migrated %d TaskItem/Folder rows (importance 0 -> null) in %s",
            migrated_unset_imp,
            db_path,
        )

    # 10b. Rewrite pending Suggestion deltas carrying legacy numeric importance <= 0 -> None
    migrated_sugg_imp = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Suggestion'"
    ).fetchall():
        try:
            sugg = json.loads(raw_json)
            delta_raw = sugg.get("delta_json")
            delta = json.loads(delta_raw) if isinstance(delta_raw, str) else None
        except Exception:
            continue
        if not isinstance(delta, dict):
            continue
        sugg_changed = False
        for change_val in delta.values():
            if not (isinstance(change_val, list) and len(change_val) == 3):
                continue
            for side in (change_val[1], change_val[2]):
                if not isinstance(side, dict):
                    continue
                if "importance" in side:
                    imp_val = side["importance"]
                    if isinstance(imp_val, (int, float)) and not isinstance(imp_val, bool) and imp_val <= 0:
                        side["importance"] = None
                        sugg_changed = True
        if sugg_changed:
            sugg["delta_json"] = json.dumps(delta, ensure_ascii=False)
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(sugg, ensure_ascii=False), ent_id),
            )
            migrated_sugg_imp += 1
    if migrated_sugg_imp:
        log.info(
            "Migrated %d pending Suggestion deltas (importance 0 -> null) in %s",
            migrated_sugg_imp,
            db_path,
        )

    # 11. Strip retired `period_leeway` from Folder rows & Suggestion deltas, and `periodic-leeway` from metadata
    stripped_period_leeway = 0
    for ent_id, type_name, raw_json in conn.execute(
        "SELECT id, type_name, data_json FROM entities WHERE type_name IN ('Folder', 'TaskItem', 'Note')"
    ).fetchall():
        try:
            old = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(old, dict):
            continue
        changed = False
        if type_name == "Folder" and "period_leeway" in old:
            old.pop("period_leeway", None)
            changed = True
        meta = old.get("metadata")
        if isinstance(meta, dict) and "periodic-leeway" in meta:
            meta.pop("periodic-leeway", None)
            changed = True
        if changed:
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(old, ensure_ascii=False), ent_id),
            )
            stripped_period_leeway += 1
    if stripped_period_leeway:
        log.info(
            "Stripped retired periodic leeway fields from %d rows in %s",
            stripped_period_leeway,
            db_path,
        )

    stripped_sugg_period_leeway = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'Suggestion'"
    ).fetchall():
        try:
            sugg = json.loads(raw_json)
            delta_raw = sugg.get("delta_json")
            delta = json.loads(delta_raw) if isinstance(delta_raw, str) else None
        except Exception:
            continue
        if not isinstance(delta, dict):
            continue
        sugg_changed = False
        for change_val in delta.values():
            if not (isinstance(change_val, list) and len(change_val) == 3):
                continue
            for side in (change_val[1], change_val[2]):
                if not isinstance(side, dict):
                    continue
                if "period_leeway" in side:
                    side.pop("period_leeway", None)
                    sugg_changed = True
        if sugg_changed:
            sugg["delta_json"] = json.dumps(delta, ensure_ascii=False)
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(sugg, ensure_ascii=False), ent_id),
            )
            stripped_sugg_period_leeway += 1
    if stripped_sugg_period_leeway:
        log.info(
            "Stripped retired period_leeway from %d pending Suggestion deltas in %s",
            stripped_sugg_period_leeway,
            db_path,
        )

    # Promote legacy unplaced active T3Threads into Buffer (auto-add migration).
    # Explicitly dismissed agents carry `metadata.dismissed_from_buffer = True` and stay hidden.
    buf_agent_ranks: list[float] = []
    legacy_unplaced: list[tuple[str, dict[str, Any]]] = []
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'T3Thread'"
    ).fetchall():
        try:
            data = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        pid = data.get("parent_id")
        if pid == BUFFER_ROOT_ID:
            buf_agent_ranks.append(_parse_float(data.get("rank"), 1.0))
        elif pid == UNPLACED_AGENTS_ROOT_ID:
            meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
            if (
                not meta.get("dismissed_from_buffer")
                and not data.get("settled")
                and not data.get("archived")
                and not data.get("is_subagent")
            ):
                legacy_unplaced.append((ent_id, data))
    if legacy_unplaced:
        legacy_unplaced.sort(
            key=lambda pair: (str(pair[1].get("updated_at") or ""), pair[0]),
            reverse=True,
        )
        next_rank = (max(buf_agent_ranks) + 1.0) if buf_agent_ranks else 1.0
        for ent_id, data in legacy_unplaced:
            data["parent_id"] = BUFFER_ROOT_ID
            data["rank"] = next_rank
            next_rank += 1.0
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(data, ensure_ascii=False), ent_id),
            )
        log.info(
            "Promoted %d legacy unplaced T3Thread(s) into Buffer in %s",
            len(legacy_unplaced),
            db_path,
        )

    # Strip deprecated `active_in_t3` field from legacy T3Thread rows and purge any
    # stray transient ActiveChatState rows before strict deserialization.
    conn.execute("DELETE FROM entities WHERE id = ? OR type_name = 'ActiveChatState'", (ACTIVE_CHAT_STATE_ID,))
    stripped_active = 0
    for ent_id, raw_json in conn.execute(
        "SELECT id, data_json FROM entities WHERE type_name = 'T3Thread'"
    ).fetchall():
        try:
            data = json.loads(raw_json)
        except Exception:
            continue
        if isinstance(data, dict) and "active_in_t3" in data:
            data.pop("active_in_t3", None)
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(data, ensure_ascii=False), ent_id),
            )
            stripped_active += 1
    if stripped_active:
        log.info("Stripped legacy active_in_t3 from %d T3Thread row(s) in %s", stripped_active, db_path)

    _backfill_missing_default_fields(conn, db_path)


def _backfill_missing_default_fields(conn: sqlite3.Connection, db_path: Path) -> None:
    """Populate newly added defaulted fields on existing entity rows so SivKit's
    strict `load_from_dict` succeeds after additive model schema changes."""
    rows = conn.execute("SELECT id, type_name, data_json FROM entities").fetchall()
    counts: dict[str, int] = {}
    for ent_id, type_name, raw_json in rows:
        try:
            cls = get_entity_class_by_name(type_name)
        except Exception:
            continue
        try:
            data = json.loads(raw_json)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        changed = False
        for field in attrs.fields(cls):
            if not field.repr or field.name in data:
                continue
            if field.default is attrs.NOTHING:
                continue
            if isinstance(field.default, attrs.Factory):
                if field.default.takes_self:
                    continue
                data[field.name] = field.default.factory()
            else:
                data[field.name] = field.default
            changed = True
        if changed:
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(data, ensure_ascii=False), ent_id),
            )
            counts[type_name] = counts.get(type_name, 0) + 1
    if counts:
        summary = ", ".join(f"{n} {t}" for t, n in sorted(counts.items()))
        log.info("Backfilled missing default fields on %s in %s", summary, db_path)


class SqlitePersistence:
    """Stores SivKit entities in a single SQLite WAL table."""

    def __init__(self, db_path: Path, store: InMemoryStore) -> None:
        self._db_path = db_path
        self._store = store
        self._conn: sqlite3.Connection | None = None
        self._failed_entity_ids: set[str] = set()
        self.origin = Origin("persistence")

    @property
    def failed_entity_ids(self) -> frozenset[str]:
        """IDs of SQLite rows that failed deserialization and must not be clobbered."""
        return frozenset(self._failed_entity_ids)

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
        self._failed_entity_ids.clear()
        entities: list[Entity] = []
        rows = self._conn.execute("SELECT id, data_json FROM entities").fetchall()
        for ent_id, raw_json in rows:
            try:
                entities.append(load_from_dict(json.loads(raw_json)))
            except Exception:
                self._failed_entity_ids.add(ent_id)
                log.exception(
                    "Failed to deserialize entity %s (row preserved in SQLite): %s",
                    ent_id,
                    raw_json,
                )
        if entities:
            self._store.load_data(entities, origin=self.origin)
        return len(entities)

    def on_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        if origin is self.origin or self._conn is None:
            return
        with self._conn:
            for change_data in delta.asdict().values():
                entity_id = change_data[0]
                if entity_id == ACTIVE_CHAT_STATE_ID:
                    continue
                if entity_id in self._failed_entity_ids:
                    log.warning(
                        "Refusing to overwrite/delete entity %s in SQLite because it failed to deserialize on load",
                        entity_id,
                    )
                    continue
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
