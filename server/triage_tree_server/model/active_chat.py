"""Transient runtime singleton entity tracking the active chat client's selected thread."""

from __future__ import annotations

from sivkit.libs.model import Entity, entity_type

ACTIVE_CHAT_STATE_ID = "__active_chat__"


@entity_type
class ActiveChatState(Entity):
    """Projects the currently mounted `ChatStateAdapter` into the SivKit store.

    This entity is transient (never persisted to SQLite) and synced over `/store/ws`
    so the UI highlights whichever thread is currently open in the active chat target
    (e.g. Vii Chat or T3 Code).
    """

    target: str = "vii"
    thread_id: str | None = None
    connected: bool = False
