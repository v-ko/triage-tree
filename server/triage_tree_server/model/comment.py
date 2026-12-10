"""Comment entity attached to a TaskItem, Folder, or Note."""

from __future__ import annotations

import attrs
from sivkit.libs.model import Entity, entity_type

from triage_tree_server.model.tree_node import _now_iso


@entity_type
class Comment(Entity):
    """A Markdown comment on a tree node (`parent_id = <node_id>`)."""

    body: str = ""
    author: str = ""
    created_at: str = attrs.Factory(_now_iso)
    modified_at: str = attrs.Factory(_now_iso)
