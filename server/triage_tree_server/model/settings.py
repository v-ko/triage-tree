"""User settings entity synced via the SivKit config store."""

from __future__ import annotations

from typing import Literal

from sivkit.libs.model import Entity, entity_type

USER_SETTINGS_ID = "user-settings"
ThreadOpenTarget = Literal["triage-tree", "t3"]


@entity_type
class UserSettings(Entity):
    thread_open_target: ThreadOpenTarget = "triage-tree"
