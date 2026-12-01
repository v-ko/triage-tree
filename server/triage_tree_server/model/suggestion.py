from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

import attrs
from sivkit.libs.model import Entity, dump_to_dict, entity_type

SUGGESTIONS_ROOT_ID = "__suggestions_root__"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@entity_type
class Suggestion(Entity):
    """Proposed SivKit entity delta awaiting user acceptance or decline.

    Mirrors SivKit Commit's (message/note, delta_data) shape. Stored as a JSON string
    so nested delta dicts remain opaque to Entity's 3-level property depth invariant.
    """

    delta_json: str = ""
    note: str = ""
    rank: float = 1.0
    created_at: str = attrs.Factory(_now_iso)

    @property
    def delta(self) -> dict[str, Any]:
        if not self.delta_json:
            return {}
        parsed = json.loads(self.delta_json)
        return parsed if isinstance(parsed, dict) else {}

    def to_api_dict(self) -> dict[str, Any]:
        raw = dump_to_dict(self)
        raw["delta"] = self.delta
        return raw
