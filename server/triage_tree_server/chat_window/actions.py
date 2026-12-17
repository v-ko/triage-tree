"""Synchronous SivKit @action functions for the standalone Chat window.

All ChatWindowViewState mutations go through these actions — QML and
QmlChatBackend never mutate view state directly.
"""

from __future__ import annotations

from urllib.parse import quote

from sivkit.libs.action import action

from triage_tree_server.chat_window.view_state import (
    DEFAULT_WINDOW_TITLE,
    DEFAULT_ZOOM_FACTOR,
    MAX_ZOOM_FACTOR,
    MIN_ZOOM_FACTOR,
    ZOOM_LEVELS,
    ChatWindowViewState,
    clamp_zoom_factor,
)

_ZOOM_EPS = 1e-6


def next_zoom_in(current: float) -> float:
    """Return the next higher standard zoom step, clamped at MAX_ZOOM_FACTOR."""
    base = clamp_zoom_factor(current)
    for level in ZOOM_LEVELS:
        if level > base + _ZOOM_EPS:
            return level
    return MAX_ZOOM_FACTOR


def next_zoom_out(current: float) -> float:
    """Return the next lower standard zoom step, clamped at MIN_ZOOM_FACTOR."""
    base = clamp_zoom_factor(current)
    for level in reversed(ZOOM_LEVELS):
        if level < base - _ZOOM_EPS:
            return level
    return MIN_ZOOM_FACTOR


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


@action("chat_window.set_zoom_factor")
def set_zoom_factor(
    state: ChatWindowViewState,
    zoom_factor: float,
    *,
    show_feedback: bool = True,
) -> None:
    state.zoomFactor = clamp_zoom_factor(zoom_factor)
    if show_feedback:
        state.zoomFeedbackRequested.emit(state.zoomFactor)


@action("chat_window.zoom_in")
def zoom_in(state: ChatWindowViewState) -> None:
    state.zoomFactor = next_zoom_in(state.zoomFactor)
    state.zoomFeedbackRequested.emit(state.zoomFactor)


@action("chat_window.zoom_out")
def zoom_out(state: ChatWindowViewState) -> None:
    state.zoomFactor = next_zoom_out(state.zoomFactor)
    state.zoomFeedbackRequested.emit(state.zoomFactor)


@action("chat_window.reset_zoom")
def reset_zoom(state: ChatWindowViewState) -> None:
    state.zoomFactor = DEFAULT_ZOOM_FACTOR
    state.zoomFeedbackRequested.emit(state.zoomFactor)
