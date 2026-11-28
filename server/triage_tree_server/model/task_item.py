from datetime import datetime, timezone

import attrs
from sivkit.libs.model import Entity, entity_type

TREE_ROOT_ID = "__tree_root__"
BUFFER_ROOT_ID = "__buffer_root__"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@entity_type
class TaskItem(Entity):
    title: str = ""
    notes: str = ""
    rank: float = 1.0
    collapsed: bool = False
    metadata: dict = attrs.Factory(dict)
    created_at: str = attrs.Factory(_now_iso)
