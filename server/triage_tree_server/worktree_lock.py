"""Deterministic per-worktree lock coordinator, unified dispatch, and auto-drain queue."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import attrs
from sivkit.libs.action import action
from sivkit.libs.model import dump_to_dict
from sivkit.storage.delta import Delta
from sivkit.storage.origin import Origin

from triage_tree_server.actions.worktrees import (
    claim_worktree_slot,
    clear_project_worktrees,
    enqueue_worktree_action,
    is_t3_scratch_path,
    release_worktree_slot,
    remove_queued_action,
    reorder_queued_action,
)
from triage_tree_server.model import (
    LOCK_RESPECTING_ACTIONS,
    Agent,
    Folder,
    IssueWorktreeBinding,
    ProjectWorkspace,
    QueuedAction,
    T3Thread,
    TaskItem,
    TreeNode,
    WorktreeSlot,
)
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_uri import parse_file_uri
from triage_tree_server.worktree_lockfile import (
    acquire_worktree_lockfile,
    read_worktree_lockfile,
    release_worktree_lockfile,
)
from triage_tree_server.worktree_service import (
    WorktreeService,
    find_enclosing_project_id,
    get_effective_worktree_slot,
    get_project_workspace,
    is_agent_worktree_compatible,
    normalize_fs_path,
)

log = logging.getLogger(__name__)

VALID_DISPATCH_KINDS = (
    "implement",
    "review",
    "qa",
    "assess",
    "plan",
    "continue",
    "next-step",
)

_LOCK_RELEASING_STATUSES = ("done", "rejected", "qa-needed", "review-needed")

_INTRO_BY_KIND: dict[str, str] = {
    "implement": "You have been assigned to implement TriageTree issue `{id}`: **{title}**",
    "review": "You have been assigned to prepare a Guided Review for TriageTree issue `{id}`: **{title}**",
    "qa": "You have been assigned to QA TriageTree issue `{id}`: **{title}**",
    "assess": "You have been assigned to assess TriageTree issue `{id}`: **{title}**",
    "plan": "You have been assigned to triage & plan TriageTree issue `{id}`: **{title}**",
    "continue": "You have been assigned to continue TriageTree issue `{id}`: **{title}**",
    "next-step": "You have been assigned to TriageTree issue `{id}`: **{title}**",
}

_DIRECTIVE_BY_KIND: dict[str, str] = {
    "implement": (
        "Please start implementing this issue. Update its status to `in-progress` "
        "when you start. When done, commit your changes first and then update its status "
        "to `qa-needed` (which releases the worktree lock)."
    ),
    "review": (
        "Please prepare a Guided Review for this issue: create a `*.review.md` doc "
        "(following `<project>-<phase>-<title>.review.md` naming), link it to this issue "
        "via `triage_attach_note` (`parent_id=\"{id}\"` and its absolute path as `url`), "
        "open it via `guidedReview_openSession`, write the initial structure/sections "
        "incrementally via suggestions, and stay attached for feedback with "
        "`guidedReview_waitForFeedback`."
    ),
    "qa": "Please QA and verify the completed implementation for this issue and report any problems.",
    "assess": (
        "Please assess this issue, inspect the relevant context, clarify open questions, "
        "and report back before implementing."
    ),
    "plan": "Please inspect the relevant context, clarify open questions, and propose a plan before implementing.",
    "continue": (
        "Please check the current progress and continue implementing the remaining work. "
        "When done, commit your changes first and then update its status (e.g. `qa-needed` "
        "or `review-needed`), which releases the worktree lock."
    ),
    "next-step": "Please inspect the context and take or propose the next step for this issue.",
}


def default_dispatch_kind_for_item(item: TaskItem) -> str | None:
    """Return the default next-action kind for a TaskItem (mirrors frontend AgentDispatchButton)."""
    if item.status == "done":
        return None
    if item.status == "review-needed":
        return "review"
    if item.status == "qa-needed":
        return "qa"
    if item.status == "ready":
        return "implement"
    if item.status == "in-progress":
        return "continue"
    if item.frozen or item.status == "rejected":
        return "plan"
    return "assess"


def _is_effectively_archived(storage: StorageService, node_id: str) -> bool:
    cur_id = node_id
    seen: set[str] = set()
    while cur_id and cur_id not in seen:
        seen.add(cur_id)
        ent = storage.store.find_one(id=cur_id)
        if not isinstance(ent, TreeNode):
            break
        if getattr(ent, "archived_at", None):
            return True
        cur_id = ent.parent_id
    return False


def _open_blocker_titles(storage: StorageService, item: TaskItem) -> list[str]:
    titles: list[str] = []
    for dep_id in item.depends_on or []:
        dep = storage.store.find_one(id=dep_id)
        if isinstance(dep, TaskItem) and dep.status != "done":
            if dep.title:
                titles.append(dep.title)
        elif isinstance(dep, Folder) and not dep.done:
            if dep.title:
                titles.append(dep.title)
    return titles


def _attached_doc_paths(storage: StorageService, item_id: str) -> list[str]:
    notes = storage.list_notes(parent_id=item_id)
    paths: list[str] = []
    seen: set[str] = set()
    for note in notes:
        if not note.url:
            continue
        fp = parse_file_uri(note.url)
        if fp and fp not in seen:
            seen.add(fp)
            paths.append(fp)
    return paths


_MAX_CHILD_ISSUES_IN_PROMPT = 25
_MAX_CHILD_DESC_CHARS = 120


def _child_issue_lines(storage: StorageService, item_id: str) -> list[str]:
    """Return succinct bullet lines for open descendant TaskItems under `item_id`."""
    entries: list[tuple[int, TaskItem]] = []
    seen: set[str] = {item_id}

    def _walk(parent_id: str, depth: int) -> None:
        children = [
            e
            for e in storage.store.find(type=TreeNode, parent_id=parent_id)
            if isinstance(e, (TaskItem, Folder))
        ]
        children.sort(key=lambda n: (n.rank, n.id))
        for child in children:
            if child.id in seen:
                continue
            seen.add(child.id)
            if child.archived_at:
                continue
            if isinstance(child, TaskItem):
                if child.status == "rejected":
                    continue
                if child.status == "done":
                    _walk(child.id, depth)
                    continue
                entries.append((depth, child))
                _walk(child.id, depth + 1)
            elif isinstance(child, Folder):
                if child.done:
                    continue
                _walk(child.id, depth)

    _walk(item_id, 0)
    if not entries:
        return []

    lines: list[str] = []
    shown = entries[:_MAX_CHILD_ISSUES_IN_PROMPT]
    for depth, child in shown:
        indent = "  " * depth
        tags: list[str] = []
        if child.status:
            tags.append(child.status)
        if child.frozen:
            tags.append("frozen")
        tag_part = f"[{', '.join(tags)}] " if tags else ""
        title = " ".join(child.title.split()) or "(untitled)"
        desc = " ".join(child.description.split())
        if len(desc) > _MAX_CHILD_DESC_CHARS:
            desc = desc[: _MAX_CHILD_DESC_CHARS - 1].rstrip() + "…"
        desc_part = f" — {desc}" if desc else ""
        lines.append(f"{indent}- `{child.id}` {tag_part}{title}{desc_part}")

    remaining = len(entries) - len(shown)
    if remaining > 0:
        noun = "issue" if remaining == 1 else "issues"
        lines.append(f"- …and {remaining} more child {noun}")
    return lines


def format_dispatch_prompt(
    storage: StorageService,
    item: TaskItem,
    kind: str,
    *,
    locked_by_other_title: str | None = None,
) -> str:
    """Build the standardized next-action prompt, including child issues, attached docs, and lock notices."""
    resolved_kind = kind if kind in VALID_DISPATCH_KINDS else "next-step"
    chain = [*storage.get_ancestor_chain(item.parent_id), item.title]
    chain = [c for c in chain if c]
    open_blockers = _open_blocker_titles(storage, item)
    attached_docs = _attached_doc_paths(storage, item.id)
    child_issue_lines = _child_issue_lines(storage, item.id)

    lines = [_INTRO_BY_KIND[resolved_kind].format(id=item.id, title=item.title)]
    if len(chain) > 1:
        lines.append(f"Path: {' › '.join(chain)}")
    if open_blockers:
        lines.append(f"Open blockers: {', '.join(open_blockers)}")
    if attached_docs:
        lines.append(f"Attached docs: {', '.join(attached_docs)}")
    if item.description.strip():
        lines.extend(["", "Description:", item.description.strip()])
    item_comments = [c for c in storage.list_comments(parent_id=item.id) if c.body.strip()]
    if item_comments:
        lines.extend(["", "Comments:"])
        for c in item_comments:
            author = c.author.strip() or "Comment"
            stamp = c.created_at[:10] if c.created_at else ""
            header = f"{author} ({stamp})" if stamp else author
            lines.append(f"- **{header}**:\n  " + c.body.strip().replace("\n", "\n  "))
    if child_issue_lines:
        lines.extend(["", "Child issues (to address/consider):", *child_issue_lines])

    if resolved_kind == "review":
        review_docs = [p for p in attached_docs if p.lower().endswith(".review.md")]
        if review_docs:
            docs_list = ", ".join(f"`{p}`" for p in review_docs)
            directive = (
                f"Please continue the Guided Review using the attached review doc ({docs_list}): "
                "open it via `guidedReview_openSession`, write/update the review incrementally "
                "via suggestions, and stay attached for feedback with `guidedReview_waitForFeedback`."
            )
        else:
            directive = _DIRECTIVE_BY_KIND["review"].format(id=item.id)
    else:
        directive = _DIRECTIVE_BY_KIND[resolved_kind]
    lines.extend(["", directive])

    if locked_by_other_title and resolved_kind not in LOCK_RESPECTING_ACTIONS:
        lines.extend(
            [
                "",
                (
                    f'Note: This worktree is currently locked by another in-progress issue '
                    f'("{locked_by_other_title}"). Please do not modify repository files '
                    f"or git state while working on this."
                ),
            ]
        )
    return "\n".join(lines)


@action("triage.clear_agent_pending", issuer="service")
def _clear_agent_pending(store: Any, agent_id: str) -> None:
    ag = store.find_one(id=agent_id)
    if isinstance(ag, Agent) and ag.pending_dispatch:
        store.update_one(attrs.evolve(ag, pending_dispatch=False))


@action("triage.restore_queued_action", issuer="service")
def _restore_queued_action(store: Any, entry: QueuedAction) -> None:
    if store.find_one(id=entry.id) is None:
        store.insert_one(attrs.evolve(entry))


@action("triage.rollback_item_status", issuer="service")
def _rollback_item_status(
    store: Any, item_id: str, expected_current: str, prev_status: str
) -> None:
    item = store.find_one(id=item_id)
    if isinstance(item, TaskItem) and item.status == expected_current:
        store.update_one(attrs.evolve(item, status=prev_status))


@action("triage.remove_stale_binding", issuer="service")
def _remove_stale_binding(store: Any, binding_id: str) -> None:
    existing = store.find_one(id=binding_id)
    if isinstance(existing, IssueWorktreeBinding):
        store.remove_one(existing)


class WorktreeLockService:
    """Watches SivKit store mutations to maintain deterministic worktree locks and auto-drain queues."""

    def __init__(
        self,
        storage: StorageService,
        worktree_service: WorktreeService,
        t3_bridge: Any | None = None,
    ) -> None:
        self._storage = storage
        self._worktrees = worktree_service
        self._t3 = t3_bridge
        self._slot_locks: dict[str, asyncio.Lock] = {}
        self._reconcile_task: asyncio.Task[None] | None = None
        self._reconcile_pending = False
        self._reconciling = False
        self._drain_errors: dict[str, str] = {}
        # `(slot_id, issue_id)` pairs explicitly unlocked by the user so reconciliation won't reclaim them
        self._manually_released: set[tuple[str, str]] = set()
        # `slot_id -> issue_id` for `<git-dir>/triage.lock.json` files written/observed by TriageTree
        self._written_lockfiles: dict[str, str] = {}
        # `project_id -> prune_missing`
        self._pending_refresh_projects: dict[str, bool] = {}
        self._started = False

    def _slot_lock(self, slot_id: str) -> asyncio.Lock:
        lock = self._slot_locks.get(slot_id)
        if lock is None:
            lock = asyncio.Lock()
            self._slot_locks[slot_id] = lock
        return lock

    def _write_slot_lockfile(
        self,
        slot: WorktreeSlot,
        issue_id: str,
        *,
        agent_id: str | None = None,
        force: bool = False,
    ) -> bool:
        ok, written = acquire_worktree_lockfile(
            slot.worktree_path,
            issue_id=issue_id,
            agent_id=agent_id,
            source="triage-tree",
            force=force,
        )
        if ok and written is not None:
            self._written_lockfiles[slot.id] = issue_id
        return ok

    def _remove_slot_lockfile(
        self,
        slot: WorktreeSlot,
        *,
        expected_issue_id: str | None = None,
        force: bool = False,
    ) -> None:
        release_worktree_lockfile(
            slot.worktree_path,
            expected_issue_id=expected_issue_id,
            force=force,
        )
        self._written_lockfiles.pop(slot.id, None)

    def _read_external_lock_owner(self, slot: WorktreeSlot) -> str | None:
        """Return external lock owner if `<git-dir>/triage.lock.json` is held outside TriageTree."""
        if slot.worktree_path:
            lock_data = read_worktree_lockfile(slot.worktree_path)
            if lock_data is None:
                return None
            if lock_data.issue_id:
                ent = self._storage.store.find_one(id=lock_data.issue_id)
                if (
                    isinstance(ent, TaskItem)
                    and find_enclosing_project_id(self._storage.store, ent.id) == slot.parent_id
                ):
                    return None
            return lock_data.display_owner
        return slot.external_lock_owner

    def _sync_slot_lockfile_from_disk(self, slot: WorktreeSlot) -> WorktreeSlot:
        """Sync `<git-dir>/triage.lock.json` with a slot's `active_issue_id` and `external_lock_owner`."""
        store = self._storage.store
        if not slot.worktree_path:
            return slot
        lock_data = read_worktree_lockfile(slot.worktree_path)

        if slot.active_issue_id:
            if lock_data is None:
                if self._written_lockfiles.get(slot.id) == slot.active_issue_id:
                    # Lock file we wrote was deleted externally -> unlock the slot
                    self._manually_released.add((slot.id, slot.active_issue_id))
                    self._written_lockfiles.pop(slot.id, None)
                    released = release_worktree_slot(store, slot.id)
                    self._drain_errors.pop(slot.id, None)
                    return released or slot
                # Pre-existing DB lock with no file yet -> materialize lock file on disk
                self._write_slot_lockfile(slot, slot.active_issue_id)
                return slot

            if lock_data.issue_id == slot.active_issue_id:
                self._written_lockfiles[slot.id] = slot.active_issue_id
                return slot

            # File on disk was replaced by an external owner -> respect external owner
            self._written_lockfiles.pop(slot.id, None)
            if lock_data.issue_id:
                other = store.find_one(id=lock_data.issue_id)
                if (
                    isinstance(other, TaskItem)
                    and find_enclosing_project_id(store, other.id) == slot.parent_id
                ):
                    claimed = claim_worktree_slot(store, slot.id, other.id)
                    self._written_lockfiles[slot.id] = other.id
                    return claimed
            updated = attrs.evolve(
                slot,
                active_issue_id=None,
                external_lock_owner=lock_data.display_owner,
                external_lock_source=lock_data.source or "external",
                locked_at=lock_data.acquired_at or slot.locked_at,
            )
            store.update_one(updated)
            return updated

        # Slot has no `active_issue_id`
        if lock_data is None:
            self._written_lockfiles.pop(slot.id, None)
            if slot.external_lock_owner is not None:
                released = release_worktree_slot(store, slot.id)
                self._drain_errors.pop(slot.id, None)
                return released or slot
            return slot

        if lock_data.issue_id:
            ent = store.find_one(id=lock_data.issue_id)
            if (
                isinstance(ent, TaskItem)
                and find_enclosing_project_id(store, ent.id) == slot.parent_id
                and ent.status not in _LOCK_RELEASING_STATUSES
                and not ent.frozen
                and not _is_effectively_archived(self._storage, ent.id)
            ):
                claimed = claim_worktree_slot(store, slot.id, ent.id)
                self._written_lockfiles[slot.id] = ent.id
                return claimed

        ext_owner = lock_data.display_owner
        ext_source = lock_data.source or "external"
        if slot.external_lock_owner != ext_owner or slot.external_lock_source != ext_source:
            updated = attrs.evolve(
                slot,
                external_lock_owner=ext_owner,
                external_lock_source=ext_source,
                locked_at=lock_data.acquired_at or slot.locked_at,
            )
            store.update_one(updated)
            return updated
        return slot

    def _on_worktree_refresh(self, _project_id: str, _slots: list[WorktreeSlot]) -> None:
        if self._started:
            self.schedule_reconcile()

    def start(self) -> None:
        if self._started:
            return
        self._started = True
        self._storage.store.add_on_changes_callback(self._on_store_changes)
        self._worktrees.add_refresh_callback(self._on_worktree_refresh)

    def stop(self) -> None:
        self._started = False
        task, self._reconcile_task = self._reconcile_task, None
        if task is not None and not task.done():
            task.cancel()

    def get_drain_errors(self) -> dict[str, str]:
        return dict(self._drain_errors)

    def _find_usable_local_agent(self, item_id: str) -> T3Thread | None:
        local_env = getattr(self._t3, "environment_id", None) if self._t3 is not None else None
        for agent in self._storage.list_agents(parent_id=item_id):
            if not isinstance(agent, T3Thread):
                continue
            if agent.archived:
                continue
            if (
                local_env is not None
                and agent.environment_id is not None
                and agent.environment_id != local_env
            ):
                continue
            return agent
        return None

    def _project_t3_id(self, project_id: str) -> str | None:
        folder = self._storage.store.find_one(id=project_id)
        return folder.t3_project_id if isinstance(folder, Folder) else None

    def _should_release_slot(self, slot: WorktreeSlot) -> bool:
        issue_id = slot.active_issue_id
        if not issue_id:
            return False
        item = self._storage.store.find_one(id=issue_id)
        if not isinstance(item, TaskItem):
            return True
        if item.status in _LOCK_RELEASING_STATUSES or item.frozen:
            return True
        if _is_effectively_archived(self._storage, item.id):
            return True
        proj_id, eff_slot = get_effective_worktree_slot(
            self._storage.store, item.id, ensure_primary=False
        )
        if proj_id != slot.parent_id:
            return True
        if eff_slot is not None and eff_slot.id != slot.id:
            return True
        return False

    def _is_queue_entry_stale(self, slot: WorktreeSlot, entry: QueuedAction) -> bool:
        item = self._storage.store.find_one(id=entry.issue_id)
        if not isinstance(item, TaskItem):
            return True
        if item.status in _LOCK_RELEASING_STATUSES or item.frozen:
            return True
        if _is_effectively_archived(self._storage, item.id):
            return True
        proj_id, eff_slot = get_effective_worktree_slot(
            self._storage.store, item.id, ensure_primary=False
        )
        if proj_id != slot.parent_id:
            return True
        if eff_slot is not None and eff_slot.id != slot.id:
            return True
        return False

    def _on_store_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        if not self._started or self._reconciling:
            return
        store = self._storage.store
        relevant = False
        for change in delta.changes():
            ent = store.find_one(id=change.entity_id)
            if change.entity_id.startswith("ws:"):
                pid = change.entity_id[3:]
                self._pending_refresh_projects[pid] = True
                relevant = True
                continue
            if change.is_delete():
                relevant = True
                continue
            if isinstance(ent, TaskItem):
                relevant = True
                if ent.status != "in-progress":
                    self._manually_released = {
                        pair for pair in self._manually_released if pair[1] != ent.id
                    }
            elif isinstance(
                ent,
                (Folder, ProjectWorkspace, WorktreeSlot, IssueWorktreeBinding, QueuedAction, Agent),
            ):
                relevant = True
                if isinstance(ent, Folder) and not ent.is_project:
                    if any(store.find(type=WorktreeSlot, parent_id=ent.id)):
                        self._pending_refresh_projects[ent.id] = True
                if isinstance(ent, T3Thread) and ent.worktree_path:
                    pid = find_enclosing_project_id(store, ent.parent_id)
                    if pid:
                        norm_wt = normalize_fs_path(ent.worktree_path)
                        ws = get_project_workspace(store, pid)
                        norm_repo = normalize_fs_path(ws.repo_path) if ws else None
                        known = {
                            normalize_fs_path(s.worktree_path)
                            for s in store.find(type=WorktreeSlot, parent_id=pid)
                            if isinstance(s, WorktreeSlot) and s.worktree_path
                        }
                        if (
                            norm_repo
                            and norm_wt
                            and not is_t3_scratch_path(norm_wt)
                            and norm_wt != norm_repo
                            and norm_wt not in known
                        ):
                            self._pending_refresh_projects.setdefault(pid, False)
        if not relevant:
            return
        self.schedule_reconcile()

    def schedule_reconcile(self) -> None:
        self._reconcile_pending = True
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._reconcile_pending = False
            self._reconcile_locks_sync()
            return
        if self._reconcile_task is not None and not self._reconcile_task.done():
            return
        self._reconcile_task = loop.create_task(self._reconcile_loop())

    async def _reconcile_loop(self) -> None:
        while (self._reconcile_pending or self._pending_refresh_projects) and self._started:
            self._reconcile_pending = False
            if self._pending_refresh_projects:
                refresh_items = list(self._pending_refresh_projects.items())
                self._pending_refresh_projects.clear()
                for pid, prune in refresh_items:
                    if not self._started:
                        return
                    try:
                        await self._worktrees.refresh_project(pid, prune_missing=prune)
                    except (KeyError, ValueError):
                        clear_project_worktrees(self._storage.store, pid)
            await self.reconcile_and_drain()

    def _reconcile_locks_sync(self) -> list[str]:
        """Synchronously prune stale bindings/queue items, release expired locks, and claim free slots."""
        store = self._storage.store
        self._reconciling = True
        try:
            # 1. Prune stale IssueWorktreeBindings (deleted issue, unbound repo, or moved to another project)
            for binding in list(store.find(type=IssueWorktreeBinding)):
                if not isinstance(binding, IssueWorktreeBinding):
                    continue
                item = store.find_one(id=binding.issue_id)
                slot = store.find_one(id=binding.parent_id)
                ws = get_project_workspace(store, slot.parent_id) if isinstance(slot, WorktreeSlot) else None
                if (
                    not isinstance(item, TaskItem)
                    or not isinstance(slot, WorktreeSlot)
                    or ws is None
                    or not ws.repo_path
                    or find_enclosing_project_id(store, item.id) != slot.parent_id
                ):
                    _remove_stale_binding(store, binding.id)

            # 2. Sync `<git-dir>/triage.lock.json` and release locks whose active issue reached
            #    done/rejected/qa-needed/review-needed/frozen/archived/moved/rebound
            slots = [
                e for e in store.find(type=WorktreeSlot) if isinstance(e, WorktreeSlot)
            ]
            for slot in slots:
                slot = self._sync_slot_lockfile_from_disk(slot)
                if slot.active_issue_id and self._should_release_slot(slot):
                    prev_issue_id = slot.active_issue_id
                    release_worktree_slot(store, slot.id)
                    self._remove_slot_lockfile(slot, expected_issue_id=prev_issue_id)
                    self._drain_errors.pop(slot.id, None)

            # 3. Prune stale queue entries (closed/frozen/archived/deleted/moved)
            for qa in list(store.find(type=QueuedAction)):
                if not isinstance(qa, QueuedAction):
                    continue
                slot = store.find_one(id=qa.parent_id)
                if not isinstance(slot, WorktreeSlot) or self._is_queue_entry_stale(slot, qa):
                    remove_queued_action(store, qa.id)

            # 4. Auto-claim free worktree slots for issues manually moved to `in-progress`
            #    (never steals a lock, never jumps ahead of any queued action, respects manual unlock)
            in_prog_items = [
                e
                for e in store.find(type=TaskItem)
                if isinstance(e, TaskItem)
                and e.status == "in-progress"
                and not e.frozen
                and not _is_effectively_archived(self._storage, e.id)
            ]
            in_prog_items.sort(key=lambda it: (it.created_at, it.id))
            for item in in_prog_items:
                proj_id, eff_slot = get_effective_worktree_slot(
                    store, item.id, ensure_primary=True
                )
                if not proj_id or eff_slot is None:
                    continue
                if eff_slot.is_locked:
                    continue
                if (eff_slot.id, item.id) in self._manually_released:
                    continue
                if any(store.find(type=QueuedAction, parent_id=eff_slot.id)):
                    continue
                if not self._write_slot_lockfile(eff_slot, item.id):
                    continue
                claim_worktree_slot(store, eff_slot.id, item.id)

            # 5. Collect unlocked slots that have queued work waiting
            drainable: list[str] = []
            for slot in store.find(type=WorktreeSlot):
                if not isinstance(slot, WorktreeSlot) or slot.is_locked:
                    continue
                if any(store.find(type=QueuedAction, parent_id=slot.id)):
                    drainable.append(slot.id)
            return drainable
        finally:
            self._reconciling = False

    async def reconcile_and_drain(self) -> list[dict[str, Any]]:
        """Reconcile lock state and drain #1 queued item for every newly-freed slot."""
        drainable = self._reconcile_locks_sync()
        dispatched: list[dict[str, Any]] = []
        for slot_id in drainable:
            res = await self.drain_slot(slot_id)
            if res is not None:
                dispatched.append(res)
        return dispatched

    async def drain_slot(self, slot_id: str) -> dict[str, Any] | None:
        """Attempt to pop and dispatch the #1 queued action for an unlocked `WorktreeSlot`."""
        async with self._slot_lock(slot_id):
            store = self._storage.store
            slot = store.find_one(id=slot_id)
            if not isinstance(slot, WorktreeSlot) or slot.is_locked:
                return None

            ext_owner = self._read_external_lock_owner(slot)
            if ext_owner:
                self._reconciling = True
                try:
                    slot = self._sync_slot_lockfile_from_disk(slot)
                finally:
                    self._reconciling = False
                return None

            entries = [
                e
                for e in store.find(type=QueuedAction, parent_id=slot_id)
                if isinstance(e, QueuedAction)
            ]
            entries.sort(key=lambda e: (e.rank, e.id))
            valid_entry: QueuedAction | None = None
            for cand in entries:
                if self._is_queue_entry_stale(slot, cand):
                    remove_queued_action(store, cand.id)
                    continue
                valid_entry = cand
                break

            if valid_entry is None:
                self._drain_errors.pop(slot_id, None)
                return None

            if self._t3 is None or not self._t3.connected:
                return None

            item = store.find_one(id=valid_entry.issue_id)
            if not isinstance(item, TaskItem):
                remove_queued_action(store, valid_entry.id)
                return None

            agent = self._find_usable_local_agent(item.id)
            if agent is None:
                self._drain_errors[slot_id] = (
                    f'Queued issue "{item.title}" has no active local T3 agent assigned — auto-dispatch paused.'
                )
                return None

            ws = get_project_workspace(store, slot.parent_id)
            repo_path = ws.repo_path if ws else None
            if not is_agent_worktree_compatible(
                agent.worktree_path,
                slot,
                repo_path,
                agent_t3_project_id=agent.t3_project_id,
                project_t3_project_id=self._project_t3_id(slot.parent_id),
            ):
                self._drain_errors[slot_id] = (
                    f'Agent "{agent.name}" is on a different worktree than "{item.title}" — auto-dispatch paused.'
                )
                return None

            if valid_entry.action_kind == "implement" and slot.worktree_path:
                refreshed_slot = await self._worktrees.refresh_slot_sync_status(slot_id)
                if refreshed_slot is not None:
                    slot = refreshed_slot
                if slot.behind_count > 0:
                    slot_label = slot.branch or slot.worktree_path or "main"
                    up_label = slot.upstream or "remote"
                    self._drain_errors[slot_id] = (
                        f'Worktree "{slot_label}" is {slot.behind_count} commit(s) behind '
                        f"{up_label} — pull first to resume queued implement."
                    )
                    return None

            if not self._write_slot_lockfile(slot, item.id, agent_id=agent.id):
                self._reconciling = True
                try:
                    self._sync_slot_lockfile_from_disk(slot)
                finally:
                    self._reconciling = False
                return None

            prev_status = item.status
            flipped_status = prev_status == "ready" and valid_entry.action_kind == "implement"
            prompt = format_dispatch_prompt(self._storage, item, valid_entry.action_kind)
            self._manually_released.discard((slot_id, item.id))

            self._reconciling = True
            try:
                claimed_slot = claim_worktree_slot(
                    store,
                    slot_id,
                    item.id,
                    flip_ready_to_in_progress=flipped_status,
                    clear_queue_entry_id=valid_entry.id,
                    clear_agent_pending_id=agent.id,
                )
                claimed_locked_at = claimed_slot.locked_at
            finally:
                self._reconciling = False

            try:
                cmd_id = await self._t3.send_prompt(agent.id, prompt)
            except BaseException as exc:  # noqa: BLE001
                log.warning(
                    "Auto-drain prompt failed for issue %s on slot %s: %s",
                    item.id,
                    slot_id,
                    exc,
                )
                self._reconciling = True
                try:
                    cur_slot = store.find_one(id=slot_id)
                    if (
                        isinstance(cur_slot, WorktreeSlot)
                        and cur_slot.active_issue_id == item.id
                        and cur_slot.locked_at == claimed_locked_at
                    ):
                        release_worktree_slot(store, slot_id)
                        self._remove_slot_lockfile(cur_slot, expected_issue_id=item.id)
                    if flipped_status:
                        _rollback_item_status(store, item.id, "in-progress", prev_status)
                    _restore_queued_action(store, valid_entry)
                finally:
                    self._reconciling = False
                if not isinstance(exc, Exception):
                    raise
                self._drain_errors[slot_id] = f"Auto-dispatch failed: {exc}"
                return None

            self._drain_errors.pop(slot_id, None)
            return {
                "status": "dispatched",
                "slot_id": slot_id,
                "issue_id": item.id,
                "agent_id": agent.id,
                "action_kind": valid_entry.action_kind,
                "command_id": cmd_id,
            }

    async def dispatch_issue(
        self,
        item_id: str,
        kind: str,
        *,
        force: bool = False,
    ) -> dict[str, Any]:
        """Dispatch or queue a next-action for `item_id` using deterministic worktree lock rules."""
        clean_kind = (kind or "").strip().lower()
        if clean_kind not in VALID_DISPATCH_KINDS:
            raise ValueError(
                f"Invalid dispatch kind {kind!r}; expected one of {', '.join(VALID_DISPATCH_KINDS)}"
            )

        store = self._storage.store
        for _attempt in range(3):
            pre_item = store.find_one(id=item_id)
            if not isinstance(pre_item, TaskItem):
                raise KeyError(f"TaskItem {item_id!r} not found")

            pre_project_id, pre_slot = get_effective_worktree_slot(
                store, pre_item.id, ensure_primary=True
            )

            # Outside any Project -> immediate dispatch (no locking/queuing)
            if pre_slot is None or pre_project_id is None:
                agent = self._find_usable_local_agent(pre_item.id)
                if agent is None:
                    raise ValueError(f"TaskItem {item_id!r} has no active local T3 agent assigned")
                if self._t3 is None or not self._t3.connected:
                    raise ConnectionError("Triage Tree is not connected to local T3 Code server")
                prompt = format_dispatch_prompt(self._storage, pre_item, clean_kind)
                cmd_id = await self._t3.send_prompt(agent.id, prompt)
                _clear_agent_pending(store, agent.id)
                return {
                    "status": "dispatched",
                    "issue_id": pre_item.id,
                    "agent_id": agent.id,
                    "action_kind": clean_kind,
                    "command_id": cmd_id,
                    "prompt": prompt,
                    "locked_notice": False,
                }

            async with self._slot_lock(pre_slot.id):
                # Re-validate issue, agent, and effective slot INSIDE the mutex
                item = store.find_one(id=item_id)
                if not isinstance(item, TaskItem):
                    raise KeyError(f"TaskItem {item_id!r} not found")

                project_id, cur_slot = get_effective_worktree_slot(
                    store, item.id, ensure_primary=True
                )
                if cur_slot is None or project_id is None:
                    continue
                if cur_slot.id != pre_slot.id:
                    # Issue moved or rebound while waiting for the mutex — retry on new slot
                    continue

                agent = self._find_usable_local_agent(item.id)
                if agent is None:
                    raise ValueError(f"TaskItem {item_id!r} has no active local T3 agent assigned")

                self._reconciling = True
                try:
                    cur_slot = self._sync_slot_lockfile_from_disk(cur_slot)
                finally:
                    self._reconciling = False

                if cur_slot.active_issue_id and self._should_release_slot(cur_slot):
                    prev_issue_id = cur_slot.active_issue_id
                    cur_slot = release_worktree_slot(store, cur_slot.id) or cur_slot
                    self._remove_slot_lockfile(cur_slot, expected_issue_id=prev_issue_id)

                ws = get_project_workspace(store, project_id)
                repo_path = ws.repo_path if ws else None
                wt_compatible = is_agent_worktree_compatible(
                    agent.worktree_path,
                    cur_slot,
                    repo_path,
                    agent_t3_project_id=agent.t3_project_id,
                    project_t3_project_id=self._project_t3_id(project_id),
                )
                if not force and not wt_compatible:
                    agent_wt_label = agent.branch or agent.worktree_path or "main"
                    slot_label = cur_slot.branch or cur_slot.worktree_path or "main"
                    raise ValueError(
                        f'Worktree mismatch: agent "{agent.name}" is on "{agent_wt_label}" '
                        f'but issue targets "{slot_label}". Spawn/assign a matching agent, '
                        f"change the issue's worktree, or Shift+click to override."
                    )

                ext_owner = cur_slot.external_lock_owner
                locked_by_other = bool(
                    (cur_slot.active_issue_id and cur_slot.active_issue_id != item.id)
                    or ext_owner
                )
                slot_queue = [
                    e
                    for e in store.find(type=QueuedAction, parent_id=cur_slot.id)
                    if isinstance(e, QueuedAction) and not self._is_queue_entry_stale(cur_slot, e)
                ]
                has_queue_ahead = any(qa.issue_id != item.id for qa in slot_queue)

                active_other_title: str | None = None
                if locked_by_other:
                    if cur_slot.active_issue_id and cur_slot.active_issue_id != item.id:
                        other_ent = store.find_one(id=cur_slot.active_issue_id)
                        active_other_title = (
                            other_ent.title
                            if isinstance(other_ent, TaskItem) and other_ent.title
                            else cur_slot.active_issue_id
                        )
                    elif ext_owner:
                        active_other_title = f"external lock ({ext_owner})"

                # Lock-respecting action while locked by another issue/external lock OR behind an existing queue -> enqueue
                if (
                    clean_kind in LOCK_RESPECTING_ACTIONS
                    and (locked_by_other or has_queue_ahead)
                    and not force
                ):
                    entry = enqueue_worktree_action(
                        store,
                        cur_slot.id,
                        item.id,
                        clean_kind,
                        agent_id=agent.id,
                        clear_agent_pending_id=agent.id,
                    )
                    return {
                        "status": "queued",
                        "slot_id": cur_slot.id,
                        "issue_id": item.id,
                        "agent_id": agent.id,
                        "action_kind": clean_kind,
                        "entry": dump_to_dict(entry),
                        "locked_by_issue_id": cur_slot.active_issue_id,
                        "locked_by_title": active_other_title,
                    }

                if clean_kind == "implement" and not force and cur_slot.worktree_path:
                    synced = await self._worktrees.refresh_slot_sync_status(cur_slot.id)
                    if synced is not None:
                        cur_slot = synced
                    if cur_slot.behind_count > 0:
                        slot_label = cur_slot.branch or cur_slot.worktree_path or "main"
                        up_label = cur_slot.upstream or "remote"
                        raise ValueError(
                            f'Worktree "{slot_label}" is {cur_slot.behind_count} commit(s) behind '
                            f"{up_label}. Pull first before implementing, or Shift+click to override."
                        )

                if self._t3 is None or not self._t3.connected:
                    raise ConnectionError("Triage Tree is not connected to local T3 Code server")

                existing_qa = next(
                    (
                        e
                        for e in store.find(type=QueuedAction)
                        if isinstance(e, QueuedAction) and e.issue_id == item.id
                    ),
                    None,
                )

                newly_claimed = False
                claimed_locked_at: str | None = None
                prev_status = item.status
                flipped_status = False
                should_claim = (
                    clean_kind in LOCK_RESPECTING_ACTIONS
                    and not locked_by_other
                    and wt_compatible
                )
                if should_claim:
                    if not self._write_slot_lockfile(
                        cur_slot, item.id, agent_id=agent.id, force=force
                    ):
                        # External lock appeared right as we tried to acquire — sync and enqueue
                        self._reconciling = True
                        try:
                            cur_slot = self._sync_slot_lockfile_from_disk(cur_slot)
                        finally:
                            self._reconciling = False
                        entry = enqueue_worktree_action(
                            store,
                            cur_slot.id,
                            item.id,
                            clean_kind,
                            agent_id=agent.id,
                            clear_agent_pending_id=agent.id,
                        )
                        return {
                            "status": "queued",
                            "slot_id": cur_slot.id,
                            "issue_id": item.id,
                            "agent_id": agent.id,
                            "action_kind": clean_kind,
                            "entry": dump_to_dict(entry),
                            "locked_by_issue_id": cur_slot.active_issue_id,
                            "locked_by_title": (
                                f"external lock ({cur_slot.external_lock_owner})"
                                if cur_slot.external_lock_owner
                                else None
                            ),
                        }
                    self._manually_released.discard((cur_slot.id, item.id))
                    newly_claimed = cur_slot.active_issue_id != item.id
                    flipped_status = prev_status == "ready" and clean_kind == "implement"
                    self._reconciling = True
                    try:
                        cur_slot = claim_worktree_slot(
                            store,
                            cur_slot.id,
                            item.id,
                            flip_ready_to_in_progress=flipped_status,
                            clear_agent_pending_id=agent.id,
                        )
                        claimed_locked_at = cur_slot.locked_at
                    finally:
                        self._reconciling = False
                else:
                    _clear_agent_pending(store, agent.id)

                refreshed_item = store.find_one(id=item.id)
                assert isinstance(refreshed_item, TaskItem)
                prompt = format_dispatch_prompt(
                    self._storage,
                    refreshed_item,
                    clean_kind,
                    locked_by_other_title=active_other_title if locked_by_other else None,
                )
                try:
                    cmd_id = await self._t3.send_prompt(agent.id, prompt)
                except BaseException:
                    if newly_claimed or flipped_status:
                        self._reconciling = True
                        try:
                            if newly_claimed:
                                live_slot = store.find_one(id=cur_slot.id)
                                if (
                                    isinstance(live_slot, WorktreeSlot)
                                    and live_slot.active_issue_id == item.id
                                    and live_slot.locked_at == claimed_locked_at
                                ):
                                    release_worktree_slot(store, cur_slot.id)
                                    self._remove_slot_lockfile(live_slot, expected_issue_id=item.id)
                            if flipped_status:
                                _rollback_item_status(store, item.id, "in-progress", prev_status)
                        finally:
                            self._reconciling = False
                    raise

                # Only remove any prior queued entry after send_prompt succeeded
                if existing_qa is not None:
                    remove_queued_action(store, existing_qa.id)

                return {
                    "status": "dispatched",
                    "slot_id": cur_slot.id,
                    "issue_id": item.id,
                    "agent_id": agent.id,
                    "action_kind": clean_kind,
                    "command_id": cmd_id,
                    "prompt": prompt,
                    "locked_notice": bool(
                        locked_by_other and clean_kind not in LOCK_RESPECTING_ACTIONS
                    ),
                }

        raise RuntimeError(f"Worktree binding for issue {item_id!r} changed repeatedly; retry dispatch")

    async def manual_release_slot(self, slot_id: str) -> dict[str, Any]:
        async with self._slot_lock(slot_id):
            slot = self._storage.store.find_one(id=slot_id)
            if not isinstance(slot, WorktreeSlot):
                raise KeyError(f"WorktreeSlot {slot_id!r} not found")
            prev_holder = slot.active_issue_id
            if prev_holder:
                self._manually_released.add((slot_id, prev_holder))
            self._remove_slot_lockfile(slot, force=True)
            self._reconciling = True
            try:
                released = release_worktree_slot(self._storage.store, slot_id)
            finally:
                self._reconciling = False
            self._drain_errors.pop(slot_id, None)
        drained = await self.drain_slot(slot_id)
        return {
            "ok": True,
            "slot": dump_to_dict(released) if released else None,
            "drained": drained,
        }

    async def on_worktree_pulled(self, slot_id: str) -> dict[str, Any] | None:
        """Clear any behind-remote drain error and resume queued work if the slot is unlocked."""
        self._drain_errors.pop(slot_id, None)
        return await self.drain_slot(slot_id)

    def cancel_queued_action(self, slot_id: str, entry_id: str) -> bool:
        entry = self._storage.store.find_one(id=entry_id)
        if not isinstance(entry, QueuedAction) or entry.parent_id != slot_id:
            return False
        self._drain_errors.pop(slot_id, None)
        return remove_queued_action(self._storage.store, entry_id)

    def reorder_queue(self, slot_id: str, entry_id: str, new_index: int) -> list[dict[str, Any]]:
        entries = reorder_queued_action(self._storage.store, slot_id, entry_id, new_index)
        return [dump_to_dict(e) for e in entries]
