"""Pure reactive view state for the TriageTree desktop Chat window.

Follows SivKit principles: this QObject holds only state and Signals.
All mutations happen inside synchronous `@action` functions in `actions.py`.
"""

from __future__ import annotations

from PySide6.QtCore import QObject, Signal
from sivkit.platform.qt_widgets import Property

DEFAULT_WINDOW_TITLE = "TriageTree Chat"


class ChatWindowViewState(QObject):
    """Reactive view state exposed to ChatWindow.qml as `chatState`."""

    threadIdChanged = Signal(str)
    pageUrlChanged = Signal(str)
    windowTitleChanged = Signal(str)
    devToolsVisibleChanged = Signal(bool)

    # Imperative shell effects triggered by @action functions
    switchThreadRequested = Signal(str)
    raiseRequested = Signal()

    def __init__(self, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self._thread_id: str = ""
        self._page_url: str = ""
        self._window_title: str = DEFAULT_WINDOW_TITLE
        self._dev_tools_visible: bool = False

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
