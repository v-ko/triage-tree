"""First-class Project entity (tree container & multi-agent lobby)."""

from __future__ import annotations

import attrs
from sivkit.libs.model import entity_type

from triage_tree_server.model.tree_node import TreeNode


@entity_type
class Project(TreeNode):
    """A project / area node in the tree that groups child nodes and hosts lobby agents."""

    title: str = ""
    description: str = ""
    t3_project_id: str | None = None
    private: bool = False
    archived_at: str | None = None
    metadata: dict[str, str] = attrs.Factory(dict)
