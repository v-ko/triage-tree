"""Singleton entity tracking user organization/review action counts since last Archive Settled."""

from __future__ import annotations

import attrs
from sivkit.libs.model import Entity, entity_type

ORG_STATS_ID = "org-activity-stats"


@entity_type
class OrgActivityStats(Entity):
    counts: dict[str, int] = attrs.Factory(dict)
    last_settled_at: str | None = None
