"""Service actions mutating local worktree, workspace, binding, and queue entities."""

from __future__ import annotations

import os
import uuid
from datetime import datetime, timezone
from typing import Any

import attrs
from sivkit.libs.action import action
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore

from triage_tree_server.model import (
    IssueWorktreeBinding,
    ProjectWorkspace,
    QueuedAction,
    TaskItem,
    WorktreeSlot,
    issue_worktree_binding_id,
    primary_worktree_slot_id,
    project_workspace_id,
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def normalize_fs_path(path: str | None) -> str | None:
    if not path or not path.strip():
        return None
    return os.path.normpath(os.path.expanduser(path.strip()))


def is_t3_scratch_path(path: str | None) -> bool:
    """Return True if `path` is a T3 Code 'No project' scratch directory (not a git worktree)."""
    norm = normalize_fs_path(path)
    if not norm:
        return False
    t3_home = normalize_fs_path(os.environ.get("T3CODE_HOME") or os.path.expanduser("~/.t3"))
    if t3_home:
        scratch_root = os.path.normpath(os.path.join(t3_home, "scratch"))
        if norm == scratch_root or norm.startswith(scratch_root + os.sep):
            return True
    parts = [p.lower() for p in norm.split(os.sep) if p]
    for idx in range(len(parts) - 1):
        if parts[idx] == ".t3" and parts[idx + 1] == "scratch":
            return True
    return False


@action("triage.clear_project_worktrees", issuer="service")
def clear_project_worktrees(store: InMemoryStore, project_id: str) -> None:
    """Remove all WorktreeSlots, IssueWorktreeBindings, and QueuedActions owned by `project_id`."""
    changes: list[Change] = []
    slots = [
        e
        for e in store.find(type=WorktreeSlot, parent_id=project_id)
        if isinstance(e, WorktreeSlot)
    ]
    for slot in slots:
        for qa in list(store.find(type=QueuedAction, parent_id=slot.id)):
            if isinstance(qa, QueuedAction):
                changes.append(Change.delete(qa))
        for binding in list(store.find(type=IssueWorktreeBinding, parent_id=slot.id)):
            if isinstance(binding, IssueWorktreeBinding):
                changes.append(Change.delete(binding))
        changes.append(Change.delete(slot))
    if changes:
        store.apply_delta(Delta.from_changes(changes))


@action("triage.set_project_workspace", issuer="service")
def set_project_workspace(
    store: InMemoryStore,
    project_id: str,
    repo_path: str | None,
    worktrees_base_dir: str | None = None,
) -> ProjectWorkspace | None:
    ws_id = project_workspace_id(project_id)
    norm_repo = normalize_fs_path(repo_path)
    norm_base = normalize_fs_path(worktrees_base_dir)
    existing = store.find_one(id=ws_id)

    if norm_repo is None and norm_base is None:
        if isinstance(existing, ProjectWorkspace):
            store.remove_one(existing)
        return None

    if isinstance(existing, ProjectWorkspace):
        updated = attrs.evolve(
            existing,
            repo_path=norm_repo,
            worktrees_base_dir=norm_base,
        )
        if not Change.update(existing, updated).is_empty():
            store.update_one(updated)
        return updated

    created = ProjectWorkspace(
        id=ws_id,
        parent_id=project_id,
        repo_path=norm_repo,
        worktrees_base_dir=norm_base,
        created_at=_now_iso(),
    )
    store.insert_one(created)
    return created


@action("triage.ensure_primary_worktree_slot", issuer="service")
def ensure_primary_worktree_slot(
    store: InMemoryStore,
    project_id: str,
    *,
    worktree_path: str | None = None,
    branch: str | None = None,
) -> WorktreeSlot:
    slot_id = primary_worktree_slot_id(project_id)
    norm_path = normalize_fs_path(worktree_path)
    clean_branch = (branch or "").strip() or None
    existing = store.find_one(id=slot_id)
    if isinstance(existing, WorktreeSlot):
        updates: dict[str, Any] = {}
        if not existing.is_primary:
            updates["is_primary"] = True
        if worktree_path is not None and norm_path != existing.worktree_path:
            updates["worktree_path"] = norm_path
        if branch is not None and clean_branch != existing.branch:
            updates["branch"] = clean_branch
        if updates:
            updated = attrs.evolve(existing, **updates)
            store.update_one(updated)
            return updated
        return existing

    created = WorktreeSlot(
        id=slot_id,
        parent_id=project_id,
        is_primary=True,
        worktree_path=norm_path,
        branch=clean_branch,
        rank=0.0,
        created_at=_now_iso(),
    )
    store.insert_one(created)
    return created


@action("triage.reconcile_project_worktrees", issuer="service")
def reconcile_project_worktrees(
    store: InMemoryStore,
    project_id: str,
    discovered: list[dict[str, Any]],
    *,
    prune_missing: bool = False,
) -> list[WorktreeSlot]:
    """Reconcile a project's `WorktreeSlot`s from git + T3 discovery in one atomic Delta."""
    changes: list[Change] = []
    primary_id = primary_worktree_slot_id(project_id)

    existing_slots: dict[str, WorktreeSlot] = {
        e.id: e
        for e in store.find(type=WorktreeSlot, parent_id=project_id)
        if isinstance(e, WorktreeSlot)
    }

    primary_entry = next((d for d in discovered if d.get("is_primary")), None)
    primary_path = normalize_fs_path(primary_entry.get("worktree_path")) if primary_entry else None
    primary_branch = (
        str(primary_entry.get("branch") or "").strip() or None if primary_entry else None
    )

    existing_primary = existing_slots.get(primary_id)
    if existing_primary is None:
        created_primary = WorktreeSlot(
            id=primary_id,
            parent_id=project_id,
            is_primary=True,
            worktree_path=primary_path,
            branch=primary_branch,
            rank=0.0,
            created_at=_now_iso(),
        )
        changes.append(Change.create(created_primary))
        existing_slots[primary_id] = created_primary
    else:
        updates: dict[str, Any] = {}
        if not existing_primary.is_primary:
            updates["is_primary"] = True
        if primary_entry is not None:
            if existing_primary.worktree_path != primary_path:
                updates["worktree_path"] = primary_path
            if existing_primary.branch != primary_branch:
                updates["branch"] = primary_branch
        if updates:
            updated_primary = attrs.evolve(existing_primary, **updates)
            changes.append(Change.update(existing_primary, updated_primary))
            existing_slots[primary_id] = updated_primary

    by_path: dict[str, WorktreeSlot] = {}
    max_rank = 0.0
    for slot in existing_slots.values():
        max_rank = max(max_rank, float(slot.rank))
        if not slot.is_primary and slot.worktree_path:
            norm = normalize_fs_path(slot.worktree_path)
            if norm:
                by_path[norm] = slot

    seen_slot_ids: set[str] = {primary_id}
    for entry in discovered:
        if entry.get("is_primary"):
            continue
        norm_path = normalize_fs_path(entry.get("worktree_path"))
        if not norm_path:
            continue
        if primary_path and norm_path == primary_path:
            continue
        branch = str(entry.get("branch") or "").strip() or None
        existing = by_path.get(norm_path)
        if existing is not None:
            seen_slot_ids.add(existing.id)
            if branch is not None and existing.branch != branch:
                updated = attrs.evolve(existing, branch=branch)
                changes.append(Change.update(existing, updated))
                existing_slots[existing.id] = updated
        else:
            max_rank += 1.0
            new_slot = WorktreeSlot(
                id=f"wt:{uuid.uuid4().hex[:10]}",
                parent_id=project_id,
                is_primary=False,
                worktree_path=norm_path,
                branch=branch,
                rank=max_rank,
                created_at=_now_iso(),
            )
            changes.append(Change.create(new_slot))
            existing_slots[new_slot.id] = new_slot
            by_path[norm_path] = new_slot
            seen_slot_ids.add(new_slot.id)

    for slot_id, slot in list(existing_slots.items()):
        if slot_id in seen_slot_ids or slot.is_primary:
            continue
        is_scratch = is_t3_scratch_path(slot.worktree_path)
        if not prune_missing and not is_scratch:
            continue
        if slot.active_issue_id:
            continue
        has_queue = any(store.find(type=QueuedAction, parent_id=slot_id))
        has_binding = any(store.find(type=IssueWorktreeBinding, parent_id=slot_id))
        if not has_queue and not has_binding:
            changes.append(Change.delete(slot))
            existing_slots.pop(slot_id, None)

    if changes:
        store.apply_delta(Delta.from_changes(changes))

    result = list(existing_slots.values())
    result.sort(key=lambda s: (0 if s.is_primary else 1, s.rank, s.id))
    return result


@action("triage.bind_issue_to_worktree", issuer="service")
def bind_issue_to_worktree(
    store: InMemoryStore,
    issue_id: str,
    slot_id: str | None,
) -> IssueWorktreeBinding | None:
    """Bind an issue to a non-primary `WorktreeSlot`, or clear binding for primary."""
    bind_id = issue_worktree_binding_id(issue_id)
    existing = store.find_one(id=bind_id)

    if not slot_id:
        if isinstance(existing, IssueWorktreeBinding):
            store.remove_one(existing)
        return None

    slot = store.find_one(id=slot_id)
    if not isinstance(slot, WorktreeSlot):
        raise KeyError(f"WorktreeSlot {slot_id!r} not found")

    if slot.is_primary:
        if isinstance(existing, IssueWorktreeBinding):
            store.remove_one(existing)
        return None

    if isinstance(existing, IssueWorktreeBinding):
        if existing.parent_id == slot.id and existing.issue_id == issue_id:
            return existing
        updated = attrs.evolve(existing, parent_id=slot.id, issue_id=issue_id)
        store.update_one(updated)
        return updated

    created = IssueWorktreeBinding(
        id=bind_id,
        parent_id=slot.id,
        issue_id=issue_id,
        created_at=_now_iso(),
    )
    store.insert_one(created)
    return created


@action("triage.claim_worktree_slot", issuer="service")
def claim_worktree_slot(
    store: InMemoryStore,
    slot_id: str,
    issue_id: str,
    *,
    flip_ready_to_in_progress: bool = False,
    clear_queue_entry_id: str | None = None,
    clear_agent_pending_id: str | None = None,
) -> WorktreeSlot:
    """Atomically lock `slot_id` for `issue_id`, optionally flipping `ready -> in-progress` and popping queue."""
    from triage_tree_server.model import Agent

    slot = store.find_one(id=slot_id)
    if not isinstance(slot, WorktreeSlot):
        raise KeyError(f"WorktreeSlot {slot_id!r} not found")

    changes: list[Change] = []
    if slot.active_issue_id != issue_id:
        updated_slot = attrs.evolve(slot, active_issue_id=issue_id, locked_at=_now_iso())
        changes.append(Change.update(slot, updated_slot))
    else:
        updated_slot = slot

    if flip_ready_to_in_progress:
        item = store.find_one(id=issue_id)
        if isinstance(item, TaskItem) and item.status == "ready":
            changes.append(
                Change.update(item, attrs.evolve(item, status="in-progress", frozen=False))
            )

    if clear_queue_entry_id:
        qa = store.find_one(id=clear_queue_entry_id)
        if isinstance(qa, QueuedAction):
            changes.append(Change.delete(qa))

    if clear_agent_pending_id:
        ag = store.find_one(id=clear_agent_pending_id)
        if isinstance(ag, Agent) and ag.pending_dispatch:
            changes.append(Change.update(ag, attrs.evolve(ag, pending_dispatch=False)))

    if changes:
        store.apply_delta(Delta.from_changes(changes))

    refreshed = store.find_one(id=slot_id)
    assert isinstance(refreshed, WorktreeSlot)
    return refreshed


@action("triage.release_worktree_slot", issuer="service")
def release_worktree_slot(store: InMemoryStore, slot_id: str) -> WorktreeSlot | None:
    slot = store.find_one(id=slot_id)
    if not isinstance(slot, WorktreeSlot):
        return None
    if slot.active_issue_id is None and slot.locked_at is None:
        return slot
    updated = attrs.evolve(slot, active_issue_id=None, locked_at=None)
    store.update_one(updated)
    return updated


@action("triage.enqueue_worktree_action", issuer="service")
def enqueue_worktree_action(
    store: InMemoryStore,
    slot_id: str,
    issue_id: str,
    action_kind: str,
    *,
    agent_id: str | None = None,
    clear_agent_pending_id: str | None = None,
) -> QueuedAction:
    """Append (or update existing) `QueuedAction` for `issue_id` on `slot_id`."""
    from triage_tree_server.model import Agent

    slot = store.find_one(id=slot_id)
    if not isinstance(slot, WorktreeSlot):
        raise KeyError(f"WorktreeSlot {slot_id!r} not found")

    changes: list[Change] = []
    existing_for_issue = [
        e
        for e in store.find(type=QueuedAction)
        if isinstance(e, QueuedAction) and e.issue_id == issue_id
    ]
    existing_slot_entries = [
        e
        for e in store.find(type=QueuedAction, parent_id=slot_id)
        if isinstance(e, QueuedAction)
    ]
    next_rank = (
        max((float(e.rank) for e in existing_slot_entries), default=0.0) + 1.0
    )

    result_entry: QueuedAction | None = None
    for old in existing_for_issue:
        if old.parent_id == slot_id and result_entry is None:
            updated = attrs.evolve(
                old,
                action_kind=action_kind,
                agent_id=agent_id,
                queued_at=_now_iso(),
            )
            if not Change.update(old, updated).is_empty():
                changes.append(Change.update(old, updated))
            result_entry = updated
        else:
            changes.append(Change.delete(old))

    if result_entry is None:
        result_entry = QueuedAction(
            id=f"qa:{uuid.uuid4().hex[:10]}",
            parent_id=slot_id,
            issue_id=issue_id,
            action_kind=action_kind,
            agent_id=agent_id,
            rank=next_rank,
            queued_at=_now_iso(),
        )
        changes.append(Change.create(result_entry))

    if clear_agent_pending_id:
        ag = store.find_one(id=clear_agent_pending_id)
        if isinstance(ag, Agent) and ag.pending_dispatch:
            changes.append(Change.update(ag, attrs.evolve(ag, pending_dispatch=False)))

    if changes:
        store.apply_delta(Delta.from_changes(changes))

    return result_entry


@action("triage.remove_queued_action", issuer="service")
def remove_queued_action(store: InMemoryStore, entry_id: str) -> bool:
    existing = store.find_one(id=entry_id)
    if not isinstance(existing, QueuedAction):
        return False
    store.remove_one(existing)
    return True


@action("triage.reorder_queued_action", issuer="service")
def reorder_queued_action(
    store: InMemoryStore,
    slot_id: str,
    entry_id: str,
    new_index: int,
) -> list[QueuedAction]:
    entries = [
        e
        for e in store.find(type=QueuedAction, parent_id=slot_id)
        if isinstance(e, QueuedAction)
    ]
    entries.sort(key=lambda e: (e.rank, e.id))
    idx = next((i for i, e in enumerate(entries) if e.id == entry_id), None)
    if idx is None:
        raise KeyError(f"QueuedAction {entry_id!r} not found on slot {slot_id!r}")

    item = entries.pop(idx)
    clamped = max(0, min(len(entries), int(new_index)))
    entries.insert(clamped, item)

    changes: list[Change] = []
    updated_list: list[QueuedAction] = []
    for i, e in enumerate(entries, start=1):
        target_rank = float(i)
        if float(e.rank) != target_rank:
            upd = attrs.evolve(e, rank=target_rank)
            changes.append(Change.update(e, upd))
            updated_list.append(upd)
        else:
            updated_list.append(e)
    if changes:
        store.apply_delta(Delta.from_changes(changes))
    return updated_list
