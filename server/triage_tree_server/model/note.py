from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import attrs
from sivkit.libs.model import Entity, entity_type


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@entity_type
class Note(Entity):
    """Pamet-compatible note (content/style/metadata) for buffer notes and URI/T3 attachments.

    Separate from TaskItem (does not inherit), structured for clean interop with Pamet CardNote:
    - content: {"text": "...", "url": "..."}
    - style: {"color_role": "...", "background_color_role": "..."}
    - metadata: arbitrary flat key/value dict
    """

    content: dict[str, Any] = attrs.Factory(dict)
    style: dict[str, Any] = attrs.Factory(dict)
    metadata: dict[str, Any] = attrs.Factory(dict)
    rank: float = 1.0
    created: str = attrs.Factory(_now_iso)
    modified: str = attrs.Factory(_now_iso)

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
