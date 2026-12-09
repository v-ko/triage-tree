"""Prototype JSON import logic."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import attrs
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta

from triage_tree_server.model import BUFFER_ROOT_ID, TREE_ROOT_ID, Agent, Folder, Note, TaskItem, TreeNode
from triage_tree_server.model.periodic import normalize_leeway_spec, normalize_period_spec
from triage_tree_server.services.helpers import (
    clamp_tomatoes,
    clean_str_metadata,
    normalize_importance,
    now_iso,
)

if TYPE_CHECKING:
    from triage_tree_server.storage_service import StorageService


def _parse_depends_on(raw_deps: Any) -> list[str]:
    if isinstance(raw_deps, list):
        return [str(d).strip() for d in raw_deps if str(d).strip()]
    if isinstance(raw_deps, str):
        return [d.strip() for d in raw_deps.split(",") if d.strip()]
    return []


def import_prototype_json(
    service: StorageService,
    payload: dict[str, Any],
    replace: bool = False,
) -> int:
    """Import nested {nodes, buffer} prototype JSON into Folder, TaskItem, and buffer Note entities."""
    store = service.store
    changes: list[Change] = []
    removed_node_ids: set[str] = set()
    if replace:
        for existing in list(store.find(type=Folder)):
            changes.append(Change.delete(existing))
            removed_node_ids.add(existing.id)
        for existing in list(store.find(type=TaskItem)):
            changes.append(Change.delete(existing))
            removed_node_ids.add(existing.id)

    imported_nodes: list[TreeNode] = []
    imported_notes: list[Note] = []
    now = now_iso()

    def walk_nodes(items: list[dict[str, Any]], parent_id: str) -> None:
        for idx, raw in enumerate(items, start=1):
            item_id = raw.get("id")
            raw_meta = dict(raw.get("meta") or raw.get("metadata") or {})
            raw_period = raw.get("period") or str(raw_meta.pop("period", "") or "").strip() or None
            raw_period_days = (
                raw.get("period_days")
                or str(raw_meta.pop("period-days", "") or "").strip()
                or None
            )
            raw_period_anchor = (
                raw.get("period_anchor")
                or raw.get("next_due")
                or str(raw_meta.pop("next-due", "") or "").strip()
                or None
            )
            raw_meta.pop("last-done", None)
            wants_periodic = (
                raw.get("type_name") == "Periodic"
                or str(raw_meta.get("kind") or "").lower() == "periodic"
                or bool(raw.get("is_periodic", False))
                or bool(normalize_period_spec(raw_period))
            )
            is_folder = (
                raw.get("type_name") in ("Folder", "Project", "Periodic")
                or str(raw_meta.get("kind") or "").lower() in ("folder", "project", "periodic")
                or str(raw_meta.get("container") or "").lower() == "true"
                or wants_periodic
            )
            raw_meta.pop("kind", None)
            raw_meta.pop("container", None)
            desc = str(raw.get("description") if "description" in raw else raw.get("notes") or "")
            private = (
                bool(raw.get("private", False))
                or str(raw_meta.pop("private", "")).strip().lower() == "true"
            )
            archived_raw = raw_meta.pop("archived", None)
            archived_at = (
                raw.get("archived_at")
                or str(raw_meta.pop("archived-at", "") or "").strip()
                or (
                    now
                    if (archived_raw is True or str(archived_raw).strip().lower() == "true")
                    else None
                )
            )
            leeway_until = (
                raw.get("leeway_until")
                or raw.get("frozen_until")
                or str(raw_meta.pop("frozen-until", "") or "").strip()
                or None
            )
            leeway_since = (
                raw.get("leeway_since")
                or raw.get("frozen_since")
                or str(raw_meta.pop("frozen-since", "") or "").strip()
                or None
            )
            raw_frozen = raw.get("frozen") if "frozen" in raw else raw_meta.pop("frozen", False)
            frozen = raw_frozen is True or str(raw_frozen).strip().lower() == "true"
            raw_deps = (
                raw.get("depends_on") if "depends_on" in raw else raw_meta.pop("depends-on", None)
            )
            depends_on = _parse_depends_on(raw_deps)
            raw_imp = (
                raw.get("importance") if "importance" in raw else raw_meta.pop("importance", None)
            )
            importance = normalize_importance(raw_imp)

            entity: TreeNode
            if is_folder:
                raw_status = str(
                    raw.get("status") if "status" in raw else raw_meta.pop("status", "") or ""
                ).strip()
                done = bool(raw.get("done", False)) or raw_status == "done"
                norm_period = normalize_period_spec(raw_period) or None
                raw_period_leeway = (
                    raw.get("period_leeway")
                    or str(raw_meta.pop("period-leeway", "") or "").strip()
                    or None
                )
                f_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": str(raw.get("title", "")),
                    "description": desc,
                    "is_project": (
                        False
                        if wants_periodic
                        else (bool(raw.get("is_project", False)) or raw.get("type_name") == "Project")
                    ),
                    "is_periodic": wants_periodic,
                    "period": norm_period or ("1w" if wants_periodic else None),
                    "period_days": raw_period_days if wants_periodic else None,
                    "period_anchor": raw_period_anchor if wants_periodic else None,
                    "period_leeway": (
                        normalize_leeway_spec(raw_period_leeway) if wants_periodic else None
                    ),
                    "done": done,
                    "importance": importance,
                    "frozen": frozen,
                    "leeway_until": None if wants_periodic else leeway_until,
                    "leeway_since": None if wants_periodic else leeway_since,
                    "depends_on": depends_on,
                    "t3_project_id": raw.get("t3_project_id") or raw_meta.pop("t3-project-id", None),
                    "private": private,
                    "archived_at": archived_at,
                    "rank": float(idx),
                    "metadata": clean_str_metadata(raw_meta),
                }
                if item_id:
                    f_kwargs["id"] = str(item_id)
                entity = Folder(**f_kwargs)
            else:
                status = str(
                    raw.get("status") if "status" in raw else raw_meta.pop("status", "") or ""
                ).strip()
                if status == "testing-needed":
                    status = "qa-needed"
                if status not in (
                    "",
                    "ready",
                    "in-progress",
                    "review-needed",
                    "qa-needed",
                    "done",
                    "rejected",
                ):
                    status = ""
                raw_assignee = str(raw_meta.pop("assignee", "") or "").strip()
                raw_meta.pop("assignee-title", None)
                raw_meta.pop("assignee-pending", None)
                human_assignee = raw.get("human_assignee") or (
                    "user:me" if raw_assignee.lower() == "user:me" else None
                )
                raw_tomatoes = (
                    raw.get("tomatoes") if "tomatoes" in raw else raw_meta.pop("tomatoes", 0)
                )
                tomatoes = clamp_tomatoes(raw_tomatoes)

                t_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": str(raw.get("title", "")),
                    "description": desc,
                    "status": status,
                    "importance": importance,
                    "tomatoes": tomatoes,
                    "frozen": frozen,
                    "leeway_until": leeway_until,
                    "leeway_since": leeway_since,
                    "depends_on": depends_on,
                    "human_assignee": human_assignee,
                    "private": private,
                    "archived_at": archived_at,
                    "rank": float(idx),
                    "metadata": clean_str_metadata(raw_meta),
                }
                if item_id:
                    t_kwargs["id"] = str(item_id)
                entity = TaskItem(**t_kwargs)
            imported_nodes.append(entity)
            children = raw.get("children") or []
            if isinstance(children, list) and children:
                walk_nodes(children, entity.id)

    walk_nodes(payload.get("nodes") or [], TREE_ROOT_ID)
    for idx, raw in enumerate(payload.get("buffer") or [], start=1):
        text = str(raw.get("text") or raw.get("title") or "").strip()
        extra = str(raw.get("notes") or raw.get("description") or "").strip()
        full_text = f"{text}\n\n{extra}" if (text and extra) else (text or extra)
        url = str(raw.get("url") or raw.get("uri") or "").strip()
        content: dict[str, Any] = {}
        if full_text:
            content["text"] = full_text
        if url:
            content["url"] = url
        kwargs: dict[str, Any] = {
            "parent_id": BUFFER_ROOT_ID,
            "content": content,
            "style": dict(raw.get("style") or {}),
            "metadata": dict(raw.get("meta") or raw.get("metadata") or {}),
            "rank": float(idx),
            "created_at": now,
            "modified_at": now,
        }
        if raw.get("id"):
            kwargs["id"] = str(raw["id"])
        imported_notes.append(Note(**kwargs))

    if replace:
        surviving_node_ids = {entity.id for entity in imported_nodes}
        for note in list(store.find(type=Note)):
            if isinstance(note, Note) and note.parent_id not in (
                TREE_ROOT_ID,
                *surviving_node_ids,
            ):
                changes.append(Change.delete(note))
        # Rescue any Agent whose parent was removed to BUFFER_ROOT_ID
        rescue_rank = service.next_agent_rank(BUFFER_ROOT_ID, prepend=True)
        for agent in list(store.find(type=Agent)):
            if (
                isinstance(agent, Agent)
                and agent.parent_id in removed_node_ids
                and agent.parent_id not in surviving_node_ids
            ):
                changes.append(
                    Change.update(
                        agent,
                        attrs.evolve(
                            agent,
                            parent_id=BUFFER_ROOT_ID,
                            pending_dispatch=False,
                            rank=rescue_rank,
                        ),
                    )
                )
                rescue_rank /= 2.0

    for entity in imported_nodes:
        changes.append(Change.create(entity))
    for note in imported_notes:
        changes.append(Change.create(note))
    if changes:
        store.apply_delta(Delta.from_changes(changes))
    return len(imported_nodes) + len(imported_notes)
