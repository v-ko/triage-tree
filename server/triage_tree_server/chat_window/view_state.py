"""Pure reactive view state for the TriageTree desktop Chat window.

Follows SivKit principles: this QObject holds only state and Signals.
All mutations happen inside synchronous `@action` functions in `actions.py`.
"""

from __future__ import annotations

import math

from PySide6.QtCore import QObject, Signal
from sivkit.platform.qt_widgets import Property

DEFAULT_WINDOW_TITLE = "TriageTree Chat"
ZOOM_LEVELS: tuple[float, ...] = (
    0.25,
    0.33,
    0.5,
    0.67,
    0.75,
    0.8,
    0.9,
    1.0,
    1.1,
    1.25,
    1.5,
    1.75,
    2.0,
    2.5,
    3.0,
    4.0,
    5.0,
)
DEFAULT_ZOOM_FACTOR = 1.0
MIN_ZOOM_FACTOR = ZOOM_LEVELS[0]
MAX_ZOOM_FACTOR = ZOOM_LEVELS[-1]


def clamp_zoom_factor(value: float) -> float:
    """Clamp and round a zoom factor into QtWebEngine's supported [0.25, 5.0] range."""
    try:
        numeric = float(value)
    except (TypeError, ValueError):
        return DEFAULT_ZOOM_FACTOR
    if not math.isfinite(numeric):
        return DEFAULT_ZOOM_FACTOR
    clamped = min(MAX_ZOOM_FACTOR, max(MIN_ZOOM_FACTOR, numeric))
    return round(clamped, 4)


class ChatWindowViewState(QObject):
    """Reactive view state exposed to ChatWindow.qml as `chatState`."""

    threadIdChanged = Signal(str)
    pageUrlChanged = Signal(str)
    windowTitleChanged = Signal(str)
    devToolsVisibleChanged = Signal(bool)
    zoomFactorChanged = Signal(float)

    # Imperative shell effects triggered by @action functions
    switchThreadRequested = Signal(str)
    raiseRequested = Signal()
    zoomFeedbackRequested = Signal(float)

    def __init__(self, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self._thread_id: str = ""
        self._page_url: str = ""
        self._window_title: str = DEFAULT_WINDOW_TITLE
        self._dev_tools_visible: bool = False
        self._zoom_factor: float = DEFAULT_ZOOM_FACTOR

    @Property(str, notify=threadIdChanged)
    def threadId(self) -> str:
        return self._thread_id

    @threadId.setter  # type: ignore[attr-defined]
    def threadId(self, value: str) -> None:
        normalized = value or ""
        if self._thread_id == normalized:
            return
        self._thread_id = normalized
        self.threadIdChanged.emit(normalized)

    @Property(str, notify=pageUrlChanged)
    def pageUrl(self) -> str:
        return self._page_url

    @pageUrl.setter  # type: ignore[attr-defined]
    def pageUrl(self, value: str) -> None:
        normalized = value or ""
        if self._page_url == normalized:
            return
        self._page_url = normalized
        self.pageUrlChanged.emit(normalized)

    @Property(str, notify=windowTitleChanged)
    def windowTitle(self) -> str:
        return self._window_title

    @windowTitle.setter  # type: ignore[attr-defined]
    def windowTitle(self, value: str) -> None:
        normalized = value.strip() if value and value.strip() else DEFAULT_WINDOW_TITLE
        if self._window_title == normalized:
            return
        self._window_title = normalized
        self.windowTitleChanged.emit(normalized)

    @Property(bool, notify=devToolsVisibleChanged)
    def devToolsVisible(self) -> bool:
        return self._dev_tools_visible

    @devToolsVisible.setter  # type: ignore[attr-defined]
    def devToolsVisible(self, value: bool) -> None:
        flag = bool(value)
        if self._dev_tools_visible == flag:
            return
        self._dev_tools_visible = flag
        self.devToolsVisibleChanged.emit(flag)

    @Property(float, notify=zoomFactorChanged)
    def zoomFactor(self) -> float:
        return self._zoom_factor

    @zoomFactor.setter  # type: ignore[attr-defined]
    def zoomFactor(self, value: float) -> None:
        normalized = clamp_zoom_factor(value)
        if self._zoom_factor == normalized:
            return
        self._zoom_factor = normalized
        self.zoomFactorChanged.emit(normalized)
