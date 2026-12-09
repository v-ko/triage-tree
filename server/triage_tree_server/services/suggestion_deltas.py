"""Ergonomic tree_items / tree_ops -> SivKit DeltaData builder for Suggestions."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import attrs
from sivkit.storage.change import Change

from triage_tree_server.model import (
    BUFFER_ROOT_ID,
    TREE_ROOT_ID,
    UNPLACED_AGENTS_ROOT_ID,
    Agent,
    Folder,
    Note,
    TaskItem,
    TreeNode,
)
from triage_tree_server.model.periodic import normalize_leeway_spec, normalize_period_spec
from triage_tree_server.services.helpers import (
    clamp_tomatoes,
    clean_str_metadata,
    normalize_importance,
    now_iso,
)
from triage_tree_server.t3_uri import normalize_resource_uri, parse_file_uri

if TYPE_CHECKING:
    from triage_tree_server.storage_service import StorageService


def _merge_metadata(
    existing_meta: dict[str, Any],
    raw_meta: Any,
    merge: bool,
    *,
    stringify: bool,
) -> dict[str, Any]:
    if not isinstance(raw_meta, dict):
        raise ValueError("metadata must be an object")
    meta: dict[str, Any] = dict(existing_meta) if merge else {}
    for mk, mv in raw_meta.items():
        if mv is None:
            meta.pop(str(mk), None)
        else:
            meta[str(mk)] = str(mv) if stringify else mv
    return meta


def build_tree_entity_delta(
    service: StorageService,
    tree_items: list[dict[str, Any]] | None = None,
    tree_ops: list[dict[str, Any]] | None = None,
    *,
    local_environment_id: str | None = None,
) -> dict[str, Any]:
    """Convert ergonomic tree_items / tree_ops specs into raw SivKit DeltaData."""
    store = service.store
    delta_data: dict[str, Any] = {}
    rank_cursor: dict[str, float] = {}
    agent_rank_cursor: dict[str, float] = {}
    created_node_ids: set[str] = set()
    created_parents: dict[str, str] = {}
    updated_parents: dict[str, str] = {}
    updated_agent_parents: dict[str, str] = {}
    deleted_ids: set[str] = set()

    def alloc_rank(parent_id: str) -> float:
        if parent_id not in rank_cursor:
            rank_cursor[parent_id] = service.next_rank(parent_id, prepend=False)
        else:
            rank_cursor[parent_id] += 1.0
        return rank_cursor[parent_id]

    def alloc_agent_rank(parent_id: str) -> float:
        if parent_id not in agent_rank_cursor:
            agent_rank_cursor[parent_id] = service.next_agent_rank(parent_id, prepend=False)
        else:
            agent_rank_cursor[parent_id] += 1.0
        return agent_rank_cursor[parent_id]

    def parent_of(item_id: str) -> str | None:
        if item_id in updated_parents:
            return updated_parents[item_id]
        if item_id in created_parents:
            return created_parents[item_id]
        ent = store.find_one(id=item_id)
        return ent.parent_id if isinstance(ent, TreeNode) else None

    def validate_parent(
        parent_id: str,
        *,
        moving_node_id: str | None = None,
        for_agent: bool = False,
    ) -> None:
        if for_agent:
            if parent_id in (UNPLACED_AGENTS_ROOT_ID, BUFFER_ROOT_ID):
                return
        else:
            if parent_id in (TREE_ROOT_ID, BUFFER_ROOT_ID):
                return
        if parent_id in deleted_ids:
            raise ValueError(f"Target parent {parent_id!r} is deleted in the same suggestion")
        if parent_id not in created_node_ids:
            parent_ent = store.find_one(id=parent_id)
            if parent_ent is None:
                raise ValueError(f"Target parent {parent_id!r} not found")
            if for_agent:
                if not isinstance(parent_ent, (Folder, TaskItem)):
                    raise ValueError(
                        f"Target parent {parent_id!r} for an Agent must be a Folder, TaskItem, buffer root, or unplaced root"
                    )
            elif not isinstance(parent_ent, TreeNode):
                raise ValueError(
                    f"Target parent {parent_id!r} must be a TreeNode, tree root, or buffer root"
                )
        if moving_node_id is not None:
            cur: str | None = parent_id
            seen: set[str] = set()
            while cur and cur not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur not in seen:
                if cur == moving_node_id:
                    raise ValueError(
                        f"Cannot move TreeNode {moving_node_id!r} under itself or its descendant"
                    )
                seen.add(cur)
                cur = parent_of(cur)

    def create_tree_nodes(specs: list[dict[str, Any]], default_parent: str) -> None:
        for spec in specs:
            parent_id = str(spec.get("parent_id") or default_parent)
            validate_parent(parent_id)
            meta = dict(spec.get("metadata") or {})
            raw_type = str(spec.get("type_name") or "").strip()
            raw_kind = str(spec.get("kind") or meta.get("kind") or "").strip().lower()
            wants_periodic = (
                raw_type == "Periodic"
                or raw_kind == "periodic"
                or bool(spec.get("is_periodic", False))
                or bool(normalize_period_spec(spec.get("period")))
            )
            is_folder = (
                raw_type in ("Folder", "Project", "Periodic")
                or raw_kind in ("folder", "project", "periodic")
                or wants_periodic
            )
            is_note = raw_type == "Note" or raw_kind == "note"

            explicit_id: str | None = None
            if spec.get("id"):
                explicit_id = str(spec["id"])
                if explicit_id in delta_data or store.find_one(id=explicit_id) is not None:
                    raise ValueError(f"Item id {explicit_id!r} already exists")

            rank_val = (
                float(spec["rank"])
                if "rank" in spec and spec["rank"] is not None
                else alloc_rank(parent_id)
            )

            entity: TreeNode
            if is_folder:
                meta.pop("kind", None)
                norm_period = normalize_period_spec(spec.get("period")) or None
                f_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": str(spec.get("title", "")).strip() or "Untitled folder",
                    "description": str(spec.get("description") or spec.get("notes") or ""),
                    "is_project": (
                        False
                        if wants_periodic
                        else (
                            bool(spec.get("is_project", False))
                            or raw_type == "Project"
                            or raw_kind == "project"
                        )
                    ),
                    "is_periodic": wants_periodic,
                    "period": norm_period or ("1w" if wants_periodic else None),
                    "period_days": spec.get("period_days") if wants_periodic else None,
                    "period_anchor": (
                        (spec.get("period_anchor") or spec.get("next_due"))
                        if wants_periodic
                        else None
                    ),
                    "period_leeway": (
                        normalize_leeway_spec(spec.get("period_leeway"))
                        if wants_periodic
                        else None
                    ),
                    "done": (
                        bool(spec.get("done", False))
                        or str(spec.get("status") or "").strip() == "done"
                    ),
                    "importance": normalize_importance(spec.get("importance")),
                    "frozen": (
                        bool(spec.get("frozen", False))
                        or ("leeway_until" not in spec and bool(spec.get("frozen_until")))
                    ),
                    "leeway_until": (
                        None
                        if wants_periodic
                        else (
                            spec.get("leeway_until")
                            if "leeway_until" in spec
                            else spec.get("frozen_until")
                        )
                    ),
                    "leeway_since": (
                        None
                        if wants_periodic
                        else (
                            spec.get("leeway_since")
                            if "leeway_since" in spec
                            else spec.get("frozen_since")
                        )
                    ),
                    "depends_on": list(spec.get("depends_on") or []),
                    "t3_project_id": spec.get("t3_project_id") or meta.pop("t3-project-id", None),
                    "private": bool(spec.get("private", False)),
                    "archived_at": spec.get("archived_at"),
                    "rank": rank_val,
                    "metadata": clean_str_metadata(meta),
                }
                if explicit_id:
                    f_kwargs["id"] = explicit_id
                entity = Folder(**f_kwargs)
            elif is_note:
                now = now_iso()
                content: dict[str, Any] = {}
                txt = str(spec.get("text") or spec.get("title") or "").strip()
                url = str(spec.get("url") or spec.get("uri") or "").strip()
                if txt:
                    content["text"] = txt
                if url:
                    content["url"] = normalize_resource_uri(
                        url, local_environment_id=local_environment_id
                    )
                n_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "content": content,
                    "style": dict(spec.get("style") or {}),
                    "metadata": meta,
                    "rank": rank_val,
                    "created_at": now,
                    "modified_at": now,
                }
                if explicit_id:
                    n_kwargs["id"] = explicit_id
                entity = Note(**n_kwargs)
            else:
                meta.pop("kind", None)
                t_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": str(spec.get("title", "")).strip() or "Untitled item",
                    "description": str(spec.get("description") or spec.get("notes") or ""),
                    "status": str(spec.get("status") or ""),
                    "importance": normalize_importance(spec.get("importance")),
                    "tomatoes": clamp_tomatoes(spec.get("tomatoes")),
                    "frozen": bool(spec.get("frozen", False)),
                    "leeway_until": (
                        spec.get("leeway_until")
                        if "leeway_until" in spec
                        else spec.get("frozen_until")
                    ),
                    "leeway_since": (
                        spec.get("leeway_since")
                        if "leeway_since" in spec
                        else spec.get("frozen_since")
                    ),
                    "depends_on": list(spec.get("depends_on") or []),
                    "human_assignee": spec.get("human_assignee"),
                    "private": bool(spec.get("private", False)),
                    "archived_at": spec.get("archived_at"),
                    "rank": rank_val,
                    "metadata": clean_str_metadata(meta),
                }
                if explicit_id:
                    t_kwargs["id"] = explicit_id
                entity = TaskItem(**t_kwargs)

            delta_data[entity.id] = Change.create(entity).asdict()
            created_node_ids.add(entity.id)
            created_parents[entity.id] = parent_id
            children = spec.get("children") or []
            if isinstance(children, list) and children:
                create_tree_nodes(children, entity.id)

    if tree_items:
        create_tree_nodes(tree_items, TREE_ROOT_ID)

    for spec in tree_ops or []:
        if not isinstance(spec, dict):
            raise ValueError("Each tree_ops entry must be an object")
        op = str(spec.get("op") or "").strip().lower()

        if op == "create":
            create_tree_nodes([spec], TREE_ROOT_ID)
            continue

        if op in ("add_note", "attach_note"):
            raw_url = str(spec.get("url") or spec.get("uri") or "").strip()
            raw_text = str(spec.get("text") or spec.get("title") or "").strip()
            if not raw_url and not raw_text:
                raise ValueError(f"{op} op requires 'text' or 'url'")
            parent_id = str(spec.get("parent_id") or TREE_ROOT_ID)
            validate_parent(parent_id)
            content = {}
            norm_url = (
                normalize_resource_uri(raw_url, local_environment_id=local_environment_id)
                if raw_url
                else ""
            )
            if norm_url:
                content["url"] = norm_url
            if raw_text and not (norm_url and parse_file_uri(norm_url) is not None):
                content["text"] = raw_text
            now = now_iso()
            kwargs: dict[str, Any] = {
                "parent_id": parent_id,
                "content": content,
                "style": dict(spec.get("style") or {}),
                "metadata": dict(spec.get("metadata") or {}),
                "rank": (
                    float(spec["rank"])
                    if "rank" in spec and spec["rank"] is not None
                    else alloc_rank(parent_id)
                ),
                "created_at": now,
                "modified_at": now,
            }
            if spec.get("id"):
                explicit_id = str(spec["id"])
                if explicit_id in delta_data or store.find_one(id=explicit_id) is not None:
                    raise ValueError(f"Note id {explicit_id!r} already exists")
                kwargs["id"] = explicit_id
            note = Note(**kwargs)
            delta_data[note.id] = Change.create(note).asdict()
            created_node_ids.add(note.id)
            created_parents[note.id] = parent_id
            continue

        if op == "promote":
            source_id = str(spec.get("id") or "").strip()
            if not source_id:
                raise ValueError("promote op requires 'id'")
            if source_id in delta_data:
                raise ValueError(f"Entity {source_id!r} was already mutated in this suggestion")
            existing = store.find_one(id=source_id)
            if not isinstance(existing, Note):
                raise ValueError(f"Note {source_id!r} not found")
            parent_id = str(spec.get("parent_id") or TREE_ROOT_ID)
            validate_parent(
                parent_id, moving_node_id=existing.id if not spec.get("new_id") else None
            )

            lines = existing.text.splitlines() if existing.text else []
            default_title = (lines[0].strip() if lines else "") or existing.url or "Untitled item"
            default_desc = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
            if (
                existing.url
                and default_title != existing.url
                and existing.url not in default_desc
            ):
                default_desc = (
                    f"{default_desc}\n\n{existing.url}" if default_desc else existing.url
                )
            title = str(spec.get("title") or default_title).strip()
            description = str(
                spec.get("description")
                if "description" in spec
                else spec.get("notes")
                if "notes" in spec
                else default_desc
            )
            meta = dict(existing.metadata)
            if isinstance(spec.get("metadata"), dict):
                for mk, mv in spec["metadata"].items():
                    if mv is None:
                        meta.pop(str(mk), None)
                    else:
                        meta[str(mk)] = mv
            rank_val = (
                float(spec["rank"])
                if "rank" in spec and spec["rank"] is not None
                else alloc_rank(parent_id)
            )

            target_type = str(
                spec.get("target_type") or spec.get("type_name") or "TaskItem"
            ).strip()
            if target_type in ("Folder", "Project", "Periodic"):
                wants_periodic = target_type == "Periodic" or bool(spec.get("is_periodic", False))
                norm_period = normalize_period_spec(spec.get("period")) or None
                promoted_kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "title": title,
                    "description": description,
                    "is_project": (
                        False
                        if wants_periodic
                        else (bool(spec.get("is_project", False)) or target_type == "Project")
                    ),
                    "is_periodic": wants_periodic,
                    "period": norm_period or ("1w" if wants_periodic else None),
                    "period_days": spec.get("period_days") if wants_periodic else None,
                    "period_anchor": (
                        (spec.get("period_anchor") or spec.get("next_due"))
                        if wants_periodic
                        else None
                    ),
                    "period_leeway": (
                        normalize_leeway_spec(spec.get("period_leeway"))
                        if wants_periodic
                        else None
                    ),
                    "done": (
                        bool(spec.get("done", False))
                        or str(spec.get("status") or "").strip() == "done"
                    ),
                    "importance": normalize_importance(spec.get("importance")),
                    "frozen": (
                        bool(spec.get("frozen", False))
                        or ("leeway_until" not in spec and bool(spec.get("frozen_until")))
                    ),
                    "leeway_until": (
                        None
                        if wants_periodic
                        else (
                            spec.get("leeway_until")
                            if "leeway_until" in spec
                            else spec.get("frozen_until")
                        )
                    ),
                    "depends_on": list(spec.get("depends_on") or []),
                    "t3_project_id": spec.get("t3_project_id"),
                    "private": existing.private,
                    "archived_at": existing.archived_at,
                    "rank": rank_val,
                    "created_at": existing.created_at,
                    "metadata": clean_str_metadata(meta),
                }
                target_cls: type[TreeNode] = Folder
            else:
                promoted_kwargs = {
                    "parent_id": parent_id,
                    "title": title,
                    "description": description,
                    "status": str(spec.get("status") or ""),
                    "importance": normalize_importance(spec.get("importance")),
                    "tomatoes": clamp_tomatoes(spec.get("tomatoes")),
                    "frozen": bool(spec.get("frozen", False)),
                    "leeway_until": (
                        spec.get("leeway_until")
                        if "leeway_until" in spec
                        else spec.get("frozen_until")
                    ),
                    "private": existing.private,
                    "archived_at": existing.archived_at,
                    "rank": rank_val,
                    "created_at": existing.created_at,
                    "metadata": clean_str_metadata(meta),
                }
                target_cls = TaskItem

            if spec.get("new_id"):
                explicit_id = str(spec["new_id"])
                if explicit_id in delta_data or store.find_one(id=explicit_id) is not None:
                    raise ValueError(f"Item id {explicit_id!r} already exists")
                promoted_kwargs["id"] = explicit_id
                new_node = target_cls(**promoted_kwargs)
                delta_data[existing.id] = Change.delete(existing).asdict()
                deleted_ids.add(existing.id)
                delta_data[new_node.id] = Change.create(new_node).asdict()
                created_node_ids.add(new_node.id)
                created_parents[new_node.id] = parent_id
            else:
                promoted_kwargs["id"] = existing.id
                new_node = target_cls(**promoted_kwargs)
                delta_data[existing.id] = Change.update(existing, new_node).asdict()
                updated_parents[existing.id] = parent_id
            continue

        if op in ("move", "update"):
            target_id = str(spec.get("id") or "").strip()
            if not target_id:
                raise ValueError(f"{op} op requires 'id'")
            if target_id in delta_data:
                raise ValueError(
                    f"Duplicate mutation for entity {target_id!r} in same suggestion"
                )
            existing = store.find_one(id=target_id)
            if not isinstance(existing, (TreeNode, Agent)):
                raise ValueError(f"Entity {target_id!r} not found")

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
                    moving_node_id=existing.id if isinstance(existing, TreeNode) else None,
                    for_agent=isinstance(existing, Agent),
                )

            updates: dict[str, Any] = {}
            if parent_changed:
                updates["parent_id"] = new_parent
            if "rank" in spec and spec["rank"] is not None:
                updates["rank"] = float(spec["rank"])
            elif parent_changed:
                updates["rank"] = (
                    alloc_agent_rank(new_parent)
                    if isinstance(existing, Agent)
                    else alloc_rank(new_parent)
                )

            if isinstance(existing, Folder):
                if "title" in spec and spec["title"] is not None:
                    updates["title"] = str(spec["title"])
                if "description" in spec or "notes" in spec:
                    desc = spec.get("description") if "description" in spec else spec.get("notes")
                    if desc is not None:
                        updates["description"] = str(desc)
                if "is_project" in spec and spec["is_project"] is not None:
                    updates["is_project"] = bool(spec["is_project"])
                    if updates["is_project"]:
                        updates["is_periodic"] = False
                        updates["period"] = None
                        updates["period_days"] = None
                        updates["period_anchor"] = None
                        updates["period_leeway"] = None
                if "is_periodic" in spec and spec["is_periodic"] is not None:
                    updates["is_periodic"] = bool(spec["is_periodic"])
                    if updates["is_periodic"]:
                        updates["is_project"] = False
                    else:
                        updates["period"] = None
                        updates["period_days"] = None
                        updates["period_anchor"] = None
                        updates["period_leeway"] = None
                if "period" in spec:
                    updates["period"] = normalize_period_spec(spec["period"]) or None
                    if updates["period"]:
                        updates["is_periodic"] = True
                        updates["is_project"] = False
                if "period_days" in spec:
                    updates["period_days"] = spec["period_days"]
                if "period_anchor" in spec or "next_due" in spec:
                    updates["period_anchor"] = (
                        spec.get("period_anchor")
                        if "period_anchor" in spec
                        else spec.get("next_due")
                    )
                if "period_leeway" in spec:
                    updates["period_leeway"] = normalize_leeway_spec(spec["period_leeway"])
                if "done" in spec and spec["done"] is not None:
                    updates["done"] = bool(spec["done"])
                elif "status" in spec and spec["status"] is not None:
                    updates["done"] = str(spec["status"]).strip() == "done"
                if "importance" in spec:
                    updates["importance"] = normalize_importance(spec["importance"])
                if "frozen" in spec and spec["frozen"] is not None:
                    updates["frozen"] = bool(spec["frozen"])
                if "leeway_until" in spec or "frozen_until" in spec:
                    updates["leeway_until"] = (
                        spec["leeway_until"] if "leeway_until" in spec else spec["frozen_until"]
                    )
                if "leeway_since" in spec or "frozen_since" in spec:
                    updates["leeway_since"] = (
                        spec["leeway_since"] if "leeway_since" in spec else spec["frozen_since"]
                    )
                if "depends_on" in spec and isinstance(spec["depends_on"], list):
                    updates["depends_on"] = [
                        str(d) for d in spec["depends_on"] if str(d).strip()
                    ]
                if "t3_project_id" in spec:
                    updates["t3_project_id"] = spec["t3_project_id"]
                if "private" in spec and spec["private"] is not None:
                    updates["private"] = bool(spec["private"])
                if "archived_at" in spec:
                    updates["archived_at"] = spec["archived_at"]
                if "metadata" in spec and spec["metadata"] is not None:
                    updates["metadata"] = _merge_metadata(
                        existing.metadata,
                        spec["metadata"],
                        bool(spec.get("merge_metadata", True)),
                        stringify=True,
                    )
            elif isinstance(existing, TaskItem):
                if "title" in spec and spec["title"] is not None:
                    updates["title"] = str(spec["title"])
                if "description" in spec or "notes" in spec:
                    desc = spec.get("description") if "description" in spec else spec.get("notes")
                    if desc is not None:
                        updates["description"] = str(desc)
                for field_name in (
                    "status",
                    "leeway_until",
                    "leeway_since",
                    "human_assignee",
                    "last_assignee_name",
                    "archived_at",
                ):
                    if field_name in spec:
                        updates[field_name] = spec[field_name]
                if "leeway_until" not in spec and "frozen_until" in spec:
                    updates["leeway_until"] = spec["frozen_until"]
                if "leeway_since" not in spec and "frozen_since" in spec:
                    updates["leeway_since"] = spec["frozen_since"]
                if "importance" in spec:
                    updates["importance"] = normalize_importance(spec["importance"])
                if "tomatoes" in spec and spec["tomatoes"] is not None:
                    updates["tomatoes"] = clamp_tomatoes(spec["tomatoes"])
                if "frozen" in spec and spec["frozen"] is not None:
                    updates["frozen"] = bool(spec["frozen"])
                if "private" in spec and spec["private"] is not None:
                    updates["private"] = bool(spec["private"])
                if "depends_on" in spec and spec["depends_on"] is not None:
                    updates["depends_on"] = list(spec["depends_on"])
                if "metadata" in spec and spec["metadata"] is not None:
                    updates["metadata"] = _merge_metadata(
                        existing.metadata,
                        spec["metadata"],
                        bool(spec.get("merge_metadata", True)),
                        stringify=True,
                    )
            elif isinstance(existing, Note):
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
                    updates["metadata"] = _merge_metadata(
                        existing.metadata,
                        spec["metadata"],
                        bool(spec.get("merge_metadata", True)),
                        stringify=False,
                    )
                if "style" in spec and spec["style"] is not None:
                    if not isinstance(spec["style"], dict):
                        raise ValueError("style must be an object")
                    updates["style"] = dict(spec["style"])
                if updates:
                    updates["modified_at"] = now_iso()
            else:
                assert isinstance(existing, Agent)
                if "name" in spec and spec["name"] is not None:
                    updates["name"] = str(spec["name"])
                if "pending_dispatch" in spec and spec["pending_dispatch"] is not None:
                    updates["pending_dispatch"] = bool(spec["pending_dispatch"])

            new_entity = attrs.evolve(existing, **updates)
            change = Change.update(existing, new_entity)
            if not change.reverse_component and not change.forward_component:
                raise ValueError(f"No fields changed for {target_id!r}")
            delta_data[existing.id] = change.asdict()
            if isinstance(existing, TreeNode):
                updated_parents[existing.id] = new_entity.parent_id
            elif isinstance(existing, Agent):
                updated_agent_parents[existing.id] = new_entity.parent_id
                if parent_changed:
                    target_parent_ent = store.find_one(id=new_parent)
                    if isinstance(target_parent_ent, TaskItem):
                        if (
                            target_parent_ent.human_assignee
                            and target_parent_ent.id not in delta_data
                        ):
                            delta_data[target_parent_ent.id] = Change.update(
                                target_parent_ent,
                                attrs.evolve(target_parent_ent, human_assignee=None),
                            ).asdict()
                        displace_parent = (
                            service.find_enclosing_folder_id(
                                target_parent_ent.parent_id, exclude_ids=deleted_ids
                            )
                            or BUFFER_ROOT_ID
                        )
                        for other in store.find(type=Agent, parent_id=target_parent_ent.id):
                            if not isinstance(other, Agent) or other.id == existing.id:
                                continue
                            eff_parent = updated_agent_parents.get(other.id, other.parent_id)
                            if eff_parent != target_parent_ent.id:
                                continue
                            displaced = attrs.evolve(
                                other,
                                parent_id=displace_parent,
                                pending_dispatch=False,
                                rank=alloc_agent_rank(displace_parent),
                            )
                            delta_data[other.id] = Change.update(other, displaced).asdict()
                            updated_agent_parents[other.id] = displace_parent
            continue

        if op == "delete":
            target_id = str(spec.get("id") or "").strip()
            if not target_id:
                raise ValueError("delete op requires 'id'")
            if target_id in deleted_ids:
                continue
            if target_id in delta_data:
                raise ValueError(f"Entity {target_id!r} was already mutated in this suggestion")
            existing = store.find_one(id=target_id)
            if not isinstance(existing, TreeNode):
                raise ValueError(f"TreeNode {target_id!r} not found")

            queue: list[TreeNode] = [existing]
            seen_nodes: set[str] = {existing.id}
            to_delete: list[TreeNode] = []
            while queue:
                cur_node = queue.pop(0)
                to_delete.append(cur_node)
                for child in store.find(type=TreeNode, parent_id=cur_node.id):
                    if not isinstance(child, TreeNode) or child.id in seen_nodes:
                        continue
                    if (
                        child.id in updated_parents
                        and updated_parents[child.id] != cur_node.id
                    ):
                        continue
                    seen_nodes.add(child.id)
                    queue.append(child)

            subtree_ids = {n.id for n in to_delete}
            rescue_parent = (
                service.find_enclosing_folder_id(
                    existing.parent_id, exclude_ids=deleted_ids | subtree_ids
                )
                or BUFFER_ROOT_ID
            )
            agents_to_rescue: list[Agent] = []
            seen_rescue_agents: set[str] = set()
            for node in to_delete:
                for agent in store.find(type=Agent, parent_id=node.id):
                    if not isinstance(agent, Agent) or agent.id in seen_rescue_agents:
                        continue
                    eff_parent = updated_agent_parents.get(agent.id, agent.parent_id)
                    if eff_parent in subtree_ids:
                        seen_rescue_agents.add(agent.id)
                        agents_to_rescue.append(agent)
            for aid, eff_parent in list(updated_agent_parents.items()):
                if eff_parent in subtree_ids and aid not in seen_rescue_agents:
                    orig_agent = store.find_one(id=aid)
                    if isinstance(orig_agent, Agent):
                        seen_rescue_agents.add(aid)
                        agents_to_rescue.append(orig_agent)

            for agent in agents_to_rescue:
                rescued = attrs.evolve(
                    agent,
                    parent_id=rescue_parent,
                    pending_dispatch=False,
                    rank=alloc_agent_rank(rescue_parent),
                )
                change = Change.update(agent, rescued)
                if change.reverse_component or change.forward_component:
                    delta_data[agent.id] = change.asdict()
                else:
                    delta_data.pop(agent.id, None)
                updated_agent_parents[agent.id] = rescue_parent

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


def resolve_suggestion_delta(
    service: StorageService,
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
        return build_tree_entity_delta(
            service,
            tree_items=tree_items,
            tree_ops=tree_ops,
            local_environment_id=local_environment_id,
        )
    raise ValueError("Suggestion requires 'delta', 'tree_ops', or 'tree_items'")
