"""Periodic folder occurrence spawning logic."""

from __future__ import annotations

from sivkit.libs.model import get_entity_id
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore

from triage_tree_server.model import BUFFER_ROOT_ID, TREE_ROOT_ID, Folder, Note, TaskItem, TreeNode
from triage_tree_server.model.periodic import (
    compute_periodic_current_due,
    normalize_leeway_spec,
    resolve_periodic_leeway,
)
from triage_tree_server.services.helpers import clean_str_metadata, normalize_importance, now_iso


def is_periodic_host_active_in_tree(store: InMemoryStore, folder: Folder) -> bool:
    """True iff `folder` sits under TREE_ROOT_ID with no frozen, archived, or periodic ancestor."""
    cur_id = folder.parent_id
    seen: set[str] = {folder.id}
    while cur_id and cur_id not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur_id not in seen:
        seen.add(cur_id)
        anc = store.find_one(id=cur_id)
        if not isinstance(anc, TreeNode):
            return False
        if getattr(anc, "archived_at", None):
            return False
        if isinstance(anc, Folder) and anc.is_periodic:
            return False
        if isinstance(anc, (Folder, TaskItem)) and anc.frozen:
            return False
        cur_id = anc.parent_id
    return cur_id == TREE_ROOT_ID


def collect_sorted_children(store: InMemoryStore, parent_id: str) -> list[TreeNode]:
    kids: list[TreeNode] = []
    for cls in (Folder, TaskItem, Note):
        for ent in store.find(type=cls, parent_id=parent_id):
            if isinstance(ent, TreeNode) and not getattr(ent, "archived_at", None):
                kids.append(ent)
    kids.sort(key=lambda n: (n.rank, n.id))
    return kids


def sibling_ranks_after(store: InMemoryStore, host: Folder, count: int) -> list[float]:
    """Allocate `count` strictly ascending ranks immediately after `host` inside `host.parent_id`."""
    if count <= 0:
        return []
    next_sib_rank: float | None = None
    for cls in (Folder, TaskItem, Note):
        for ent in store.find(type=cls, parent_id=host.parent_id):
            if not isinstance(ent, TreeNode) or ent.id == host.id:
                continue
            if isinstance(ent, Note) and ent.url:
                continue
            if ent.rank > host.rank:
                if next_sib_rank is None or ent.rank < next_sib_rank:
                    next_sib_rank = ent.rank
    if next_sib_rank is not None:
        step = (next_sib_rank - host.rank) / float(count + 1)
        return [host.rank + step * (i + 1) for i in range(count)]
    return [host.rank + float(i + 1) for i in range(count)]


def existing_periodic_spawns(store: InMemoryStore) -> set[tuple[str, str]]:
    """Return `(host_id, occ_iso)` pairs already present anywhere in the store (including done/rejected/archived)."""
    existing: set[tuple[str, str]] = set()
    for cls in (TaskItem, Folder):
        for ent in store.find(type=cls):
            if not isinstance(ent, (TaskItem, Folder)):
                continue
            host_id = str(ent.metadata.get("periodic-host") or "").strip()
            if not host_id:
                continue
            occ = str(ent.metadata.get("periodic-occ") or "").strip()
            if not occ and isinstance(ent, TaskItem) and ent.leeway_until:
                occ = ent.leeway_until.strip()
            if occ:
                existing.add((host_id, occ))
    return existing


def spawn_periodic_items(store: InMemoryStore, today: str | None = None) -> int:
    """Spawn the current cycle occurrence for Periodic Folders if no linked item exists yet."""
    changes: list[Change] = []
    spawned_count = 0
    now = now_iso()
    existing_spawns = existing_periodic_spawns(store)

    for host in list(store.find(type=Folder)):
        if not isinstance(host, Folder) or not host.is_periodic:
            continue
        if not is_periodic_host_active_in_tree(store, host):
            continue
        due = compute_periodic_current_due(
            is_periodic=host.is_periodic,
            period=host.period,
            period_days=host.period_days,
            period_anchor=host.period_anchor,
            created_at=host.created_at,
            frozen=host.frozen,
            done=host.done,
            archived_at=host.archived_at,
            today=today,
        )
        if not due:
            continue
        occ_iso, next_occ_iso = due
        if (host.id, occ_iso) in existing_spawns:
            continue
        host_leeway_until, host_leeway_since = resolve_periodic_leeway(
            occ_iso, next_occ_iso, host.period_leeway
        )

        direct_children = collect_sorted_children(store, host.id)
        template_roots = [n for n in direct_children if not (isinstance(n, Note) and n.url)]
        host_attachments = [n for n in direct_children if isinstance(n, Note) and bool(n.url)]
        per_spawn_roots = max(1, len(template_roots))
        top_ranks = sibling_ranks_after(store, host, per_spawn_roots)
        rank_cursor = 0

        if not template_roots:
            # 0-child Periodic host fallback: spawn 1 TaskItem from the host itself
            base_title = host.title.strip() or "Untitled"
            bare_meta = {"periodic-host": host.id, "periodic-occ": occ_iso}
            if normalize_leeway_spec(host.period_leeway, allow_cycle=False) == "none":
                bare_meta["leeway-override"] = "none"
            spawned_task = TaskItem(
                parent_id=host.parent_id,
                title=f"{base_title} ({occ_iso})",
                description=host.description,
                status="ready",
                importance=host.importance,
                frozen=False,
                leeway_until=host_leeway_until,
                leeway_since=host_leeway_since,
                private=host.private,
                rank=top_ranks[rank_cursor],
                metadata=bare_meta,
            )
            rank_cursor += 1
            changes.append(Change.create(spawned_task))
            spawned_count += 1
            for att in host_attachments:
                att_copy = Note(
                    parent_id=spawned_task.id,
                    content=dict(att.content),
                    style=dict(att.style),
                    metadata=dict(att.metadata),
                    rank=att.rank,
                    created_at=now,
                    modified_at=now,
                    private=att.private,
                )
                changes.append(Change.create(att_copy))
            existing_spawns.add((host.id, occ_iso))
            continue

        # Deep-copy the Periodic host's template children into host.parent_id
        template_nodes: list[tuple[TreeNode, bool]] = []
        id_map: dict[str, str] = {}
        visited_tpl: set[str] = set()

        def collect_subtree(node: TreeNode, is_root: bool) -> None:
            if node.id in visited_tpl:
                return
            visited_tpl.add(node.id)
            id_map[node.id] = get_entity_id()
            template_nodes.append((node, is_root))
            for kid in collect_sorted_children(store, node.id):
                collect_subtree(kid, False)

        for root_tpl in template_roots:
            collect_subtree(root_tpl, True)

        for tpl, is_root in template_nodes:
            new_id = id_map[tpl.id]
            new_parent = host.parent_id if is_root else id_map[tpl.parent_id]
            new_rank = top_ranks[rank_cursor] if is_root else tpl.rank
            if is_root:
                rank_cursor += 1

            if isinstance(tpl, Folder):
                title = (
                    f"{(tpl.title.strip() or 'Untitled')} ({occ_iso})"
                    if is_root
                    else tpl.title
                )
                meta = dict(tpl.metadata)
                meta["periodic-host"] = host.id
                meta["periodic-occ"] = occ_iso
                folder_imp = (
                    normalize_importance(
                        (tpl.importance if tpl.importance is not None else 1.0) * host.importance
                    )
                    if is_root and host.importance is not None
                    else tpl.importance
                )
                cloned: TreeNode = Folder(
                    id=new_id,
                    parent_id=new_parent,
                    rank=new_rank,
                    created_at=now,
                    title=title,
                    description=tpl.description,
                    is_project=tpl.is_project,
                    is_periodic=False,
                    period=None,
                    period_days=None,
                    period_anchor=None,
                    period_leeway=None,
                    done=False,
                    importance=folder_imp,
                    frozen=False,
                    leeway_until=None,
                    leeway_since=None,
                    depends_on=[id_map.get(d, d) for d in tpl.depends_on],
                    t3_project_id=tpl.t3_project_id,
                    background=(
                        dict(tpl.background)
                        if tpl.is_project and isinstance(tpl.background, dict)
                        else None
                    ),
                    private=tpl.private or host.private,
                    archived_at=None,
                    metadata=meta,
                )
            elif isinstance(tpl, TaskItem):
                title = (
                    f"{(tpl.title.strip() or 'Untitled')} ({occ_iso})"
                    if is_root
                    else tpl.title
                )
                meta = dict(tpl.metadata)
                raw_child_leeway = str(meta.pop("periodic-leeway", "") or "").strip()
                norm_child_leeway = normalize_leeway_spec(raw_child_leeway, allow_cycle=True)
                eff_leeway = norm_child_leeway if norm_child_leeway else host.period_leeway
                item_leeway_until, item_leeway_since = resolve_periodic_leeway(
                    occ_iso, next_occ_iso, eff_leeway
                )
                meta["periodic-host"] = host.id
                meta["periodic-occ"] = occ_iso
                if eff_leeway == "none":
                    meta["leeway-override"] = "none"
                else:
                    meta.pop("leeway-override", None)
                status = (
                    tpl.status
                    if tpl.status and tpl.status not in ("done", "rejected")
                    else "ready"
                )
                # Fold host's prism multiplier onto direct spawned roots; nested descendants keep local multiplier
                imp = (
                    normalize_importance(
                        (tpl.importance if tpl.importance is not None else 1.0) * host.importance
                    )
                    if is_root and host.importance is not None
                    else tpl.importance
                )
                cloned = TaskItem(
                    id=new_id,
                    parent_id=new_parent,
                    rank=new_rank,
                    created_at=now,
                    title=title,
                    description=tpl.description,
                    status=status,
                    importance=imp,
                    tomatoes=0,
                    frozen=False,
                    leeway_until=item_leeway_until,
                    leeway_since=item_leeway_since,
                    depends_on=[id_map.get(d, d) for d in tpl.depends_on],
                    human_assignee=tpl.human_assignee,
                    last_assignee_name=None,
                    private=tpl.private or host.private,
                    archived_at=None,
                    external_ref=None,
                    metadata=meta,
                )
            else:
                assert isinstance(tpl, Note)
                if not tpl.url:
                    raw_txt = str(tpl.content.get("text") or "")
                    lines = raw_txt.splitlines()
                    first = (lines[0].strip() if lines else "") or "Untitled"
                    body = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
                    title = f"{first} ({occ_iso})" if is_root else first
                    meta = clean_str_metadata(tpl.metadata)
                    raw_child_leeway = str(meta.pop("periodic-leeway", "") or "").strip()
                    norm_child_leeway = normalize_leeway_spec(raw_child_leeway, allow_cycle=True)
                    eff_leeway = norm_child_leeway if norm_child_leeway else host.period_leeway
                    note_leeway_until, note_leeway_since = resolve_periodic_leeway(
                        occ_iso, next_occ_iso, eff_leeway
                    )
                    meta["periodic-host"] = host.id
                    meta["periodic-occ"] = occ_iso
                    if eff_leeway == "none":
                        meta["leeway-override"] = "none"
                    else:
                        meta.pop("leeway-override", None)
                    cloned = TaskItem(
                        id=new_id,
                        parent_id=new_parent,
                        rank=new_rank,
                        created_at=now,
                        title=title,
                        description=body,
                        status="ready",
                        importance=host.importance if is_root else None,
                        tomatoes=0,
                        frozen=False,
                        leeway_until=note_leeway_until,
                        leeway_since=note_leeway_since,
                        depends_on=[],
                        human_assignee=None,
                        last_assignee_name=None,
                        private=tpl.private or host.private,
                        archived_at=None,
                        external_ref=None,
                        metadata=meta,
                    )
                else:
                    cloned = Note(
                        id=new_id,
                        parent_id=new_parent,
                        rank=new_rank,
                        created_at=now,
                        modified_at=now,
                        content=dict(tpl.content),
                        style=dict(tpl.style),
                        metadata=dict(tpl.metadata),
                        private=tpl.private or host.private,
                        archived_at=None,
                    )
            changes.append(Change.create(cloned))
            if is_root:
                spawned_count += 1
        existing_spawns.add((host.id, occ_iso))

    if changes:
        store.apply_delta(Delta.from_changes(changes))
    return spawned_count
