"""TaskItem (issue) entity with typed top-level fields."""

from __future__ import annotations

from typing import Any

import attrs
from sivkit.libs.model import entity_type

from triage_tree_server.model.tree_node import BUFFER_ROOT_ID, TREE_ROOT_ID, TreeNode

__all__ = ["BUFFER_ROOT_ID", "TREE_ROOT_ID", "TaskItem"]


@entity_type
class TaskItem(TreeNode):
    """An actionable issue / task node in the tree."""

    title: str = ""
    description: str = ""
    status: str = ""  # "" | "ready" | "in-progress" | "review-needed" | "testing-needed" | "done" | "rejected"
    importance: float = 0.0
    tomatoes: int = 0
    frozen: bool = False
    frozen_until: str | None = None
    frozen_since: str | None = None
    period: str | None = None
    period_days: str | None = None
    next_due: str | None = None
    last_done: str | None = None
    period_history: list[dict[str, Any]] = attrs.Factory(list)
    depends_on: list[str] = attrs.Factory(list)
    human_assignee: str | None = None
    last_assignee_name: str | None = None
    private: bool = False
    archived_at: str | None = None
    external_ref: dict[str, Any] | None = None
    metadata: dict[str, str] = attrs.Factory(dict)
