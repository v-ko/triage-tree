"""Local workspace, worktree slot, issue-worktree binding, and next-action queue entities.

Kept strictly separate from `TaskItem`, `Folder`, and `Note` so the issue model stays
clean and exportable to external issue trackers.
"""

from __future__ import annotations

import attrs
from sivkit.libs.model import Entity, entity_type

from triage_tree_server.model.tree_node import _now_iso

LOCK_RESPECTING_ACTIONS: tuple[str, ...] = ("implement", "continue")
NON_LOCKING_ACTIONS: tuple[str, ...] = ("assess", "plan", "review", "qa", "next-step")


def project_workspace_id(project_id: str) -> str:
    return f"ws:{project_id}"


def primary_worktree_slot_id(project_id: str) -> str:
    return f"wt:{project_id}:primary"


def issue_worktree_binding_id(issue_id: str) -> str:
    return f"iwb:{issue_id}"


@entity_type
class ProjectWorkspace(Entity):
    """Machine-local repository binding for a TriageTree Project (`Folder.is_project=True`).

    `id` is `ws:<project_id>`, `parent_id` is `<project_id>`.
    """

    repo_path: str | None = None
    worktrees_base_dir: str | None = None
    created_at: str = attrs.Factory(_now_iso)


@entity_type
class WorktreeSlot(Entity):
    """One worktree/branch slot owned by a Project (`parent_id = <project_id>`).

    At most one active issue holds the lock via `active_issue_id`, or an external
    agent/tool holds `<git-dir>/triage.lock.json` via `external_lock_owner`.
    """

    is_primary: bool = False
    worktree_path: str | None = None
    branch: str | None = None
    active_issue_id: str | None = None
    external_lock_owner: str | None = None
    external_lock_source: str | None = None
    locked_at: str | None = None
    ahead_count: int = 0
    behind_count: int = 0
    upstream: str | None = None
    rank: float = 1.0
    created_at: str = attrs.Factory(_now_iso)

    @property
    def is_locked(self) -> bool:
        return bool(self.active_issue_id or self.external_lock_owner)


@entity_type
class IssueWorktreeBinding(Entity):
    """Explicit local binding of an issue to a non-primary `WorktreeSlot`.

    `id` is `iwb:<issue_id>`, `parent_id` is `<worktree_slot_id>`.
    Issues without a binding implicitly target their enclosing Project's primary `WorktreeSlot`.
    """

    issue_id: str = ""
    created_at: str = attrs.Factory(_now_iso)


@entity_type
class QueuedAction(Entity):
    """One queued next-action waiting on a locked `WorktreeSlot` (`parent_id = <worktree_slot_id>`)."""

    issue_id: str = ""
    action_kind: str = "implement"  # implement | continue
    agent_id: str | None = None
    rank: float = 1.0
    queued_at: str = attrs.Factory(_now_iso)
