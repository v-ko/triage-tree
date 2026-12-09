"""First-class Folder entity (tree grouping scope & multi-agent lobby)."""

from __future__ import annotations

from typing import Any

import attrs
from sivkit.libs.model import entity_type

from triage_tree_server.model.tree_node import TreeNode


@entity_type
class Folder(TreeNode):
    """A folder / project / periodic host node in the tree that groups child nodes, supports done/frozen/importance/deps, and hosts lobby agents."""

    title: str = ""
    description: str = ""
    is_project: bool = False
    is_periodic: bool = False
    period: str | None = None
    period_days: str | None = None
    period_anchor: str | None = None
    period_leeway: str | None = None
    done: bool = False
    importance: float | None = None
    frozen: bool = False
    leeway_until: str | None = None
    leeway_since: str | None = None
    depends_on: list[str] = attrs.Factory(list)
    t3_project_id: str | None = None
    background: dict[str, Any] | None = None
    private: bool = False
    archived_at: str | None = None
    metadata: dict[str, str] = attrs.Factory(dict)
