from datetime import datetime, timezone

import attrs
from sivkit.libs.model import Entity, entity_type

KANBAN_ROOT_ID = "__kanban_root__"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@entity_type
class KanbanColumn(Entity):
    title: str = ""
    rank: float = 1.0
    created_at: str = attrs.Factory(_now_iso)


@entity_type
class KanbanCard(Entity):
    title: str = ""
    notes: str = ""
    rank: float = 1.0
    created_at: str = attrs.Factory(_now_iso)
