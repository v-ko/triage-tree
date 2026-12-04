"""Note entity (Pamet-aligned text/URL notes in Buffer and Tree)."""

from __future__ import annotations

from typing import Any

import attrs
from sivkit.libs.model import entity_type

from triage_tree_server.model.tree_node import TreeNode, _now_iso


@entity_type
class Note(TreeNode):
    """Lightweight note (content/style/metadata) for buffer jottings, pre-issue tree nodes,
    and local file/URL references (`content.url`).

    Note for future tracker integrations: URL/file link Notes (`content.url`) are local-only
    working references and must NOT be synced to external issue trackers — pinned plans and
    specs belong directly in `TaskItem.description` (the issue body).
    """

    content: dict[str, Any] = attrs.Factory(dict)
    style: dict[str, Any] = attrs.Factory(dict)
    metadata: dict[str, Any] = attrs.Factory(dict)
    modified_at: str = attrs.Factory(_now_iso)
    private: bool = False
    archived_at: str | None = None

    @property
    def text(self) -> str:
        val = self.content.get("text", "")
        return val if isinstance(val, str) else str(val)

    @text.setter
    def text(self, value: str) -> None:
        if value:
            self.content["text"] = value
        else:
            self.content.pop("text", None)

    @property
    def url(self) -> str:
        val = self.content.get("url", "")
        return val if isinstance(val, str) else str(val)

    @url.setter
    def url(self, value: str | None) -> None:
        if value:
            self.content["url"] = value
        else:
            self.content.pop("url", None)
