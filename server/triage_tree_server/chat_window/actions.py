"""Synchronous SivKit @action functions for the standalone Chat window.

All ChatWindowViewState mutations go through these actions — QML and
QmlChatBackend never mutate view state directly.
"""

from __future__ import annotations

from urllib.parse import quote

from sivkit.libs.action import action

from triage_tree_server.chat_window.view_state import (
    DEFAULT_WINDOW_TITLE,
    ChatWindowViewState,
)


def build_chat_url(frontend_url: str, thread_id: str | None) -> str:
    base = frontend_url.rstrip("/")
    if thread_id and thread_id.strip():
        return f"{base}/chat/{quote(thread_id.strip(), safe='')}"
    return f"{base}/chat"


@action("chat_window.open_thread")
def open_thread(
    state: ChatWindowViewState,
    frontend_url: str,
    thread_id: str | None,
    *,
    raise_window: bool = True,
) -> None:
    normalized = thread_id.strip() if thread_id and thread_id.strip() else ""
    state.threadId = normalized
    state.pageUrl = build_chat_url(frontend_url, normalized or None)
    state.switchThreadRequested.emit(normalized)
    if raise_window:
        state.raiseRequested.emit()


@action("chat_window.update_window_title")
def update_window_title(state: ChatWindowViewState, title: str) -> None:
    cleaned = title.strip() if title else ""
    state.windowTitle = cleaned or DEFAULT_WINDOW_TITLE


@action("chat_window.toggle_dev_tools")
def toggle_dev_tools(state: ChatWindowViewState) -> None:
    state.devToolsVisible = not state.devToolsVisible
