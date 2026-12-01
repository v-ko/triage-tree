"""Base tree-ordered entity for TriageTree (Project, TaskItem, Note)."""

from __future__ import annotations

from datetime import datetime, timezone

import attrs
from sivkit.libs.model import Entity, entity_type

TREE_ROOT_ID = "__tree_root__"
BUFFER_ROOT_ID = "__buffer_root__"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@entity_type
class TreeNode(Entity):
    """Abstract base for entities ordered in the tree or buffer by sibling rank."""

    rank: float = 1.0
    created_at: str = attrs.Factory(_now_iso)
