"""Thin QML controller for the TriageTree desktop Chat window.

Routes QML @Slot calls to SivKit @action functions and provides non-state
platform helpers (external browser opening, internal-host checks, JS config
injection). Never mutates ChatWindowViewState directly.
"""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable
from urllib.parse import urlparse

from PySide6.QtCore import Property, QEvent, QObject, QPointF, QSettings, Qt, QUrl, Slot
from PySide6.QtGui import QDesktopServices, QWindow
from PySide6.QtQuick import QQuickItem

from triage_tree_server.chat_window.actions import (
    reset_zoom,
    set_zoom_factor,
    toggle_dev_tools,
    update_window_title,
    zoom_in,
    zoom_out,
)
from triage_tree_server.chat_window.view_state import (
    DEFAULT_ZOOM_FACTOR,
    ChatWindowViewState,
    clamp_zoom_factor,
)
from triage_tree_server.chat_window.window_geometry import ChatWindowGeometryController

log = logging.getLogger(__name__)

ZOOM_SETTINGS_KEY = "chatWindow/zoomFactor"
WHEEL_STEP_DELTA = 120
WHEEL_RESET_GAP_S = 0.4


def load_saved_zoom_factor(settings: QSettings) -> float:
    """Read and validate the persisted chat window zoom factor."""
    raw = settings.value(ZOOM_SETTINGS_KEY)
    if raw is None:
        return DEFAULT_ZOOM_FACTOR
    return clamp_zoom_factor(raw)


def save_zoom_factor(settings: QSettings, zoom_factor: float) -> None:
    """Persist the chat window zoom factor into QSettings."""
    settings.setValue(ZOOM_SETTINGS_KEY, f"{clamp_zoom_factor(zoom_factor):.4f}")


class ChatWindowZoomFilter(QObject):
    """Intercepts Ctrl+wheel and trackpad pinch-zoom over the chat WebEngineView.

    Installed on the root QQuickWindow so wheel events are handled before
    Chromium's WebEngineView consumes them (preventing simultaneous scroll).
    """

    def __init__(
        self,
        window: QWindow,
        state: ChatWindowViewState,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        super().__init__(window)
        self._window = window
        self._state = state
        self._clock = clock
        self._wheel_accum: int = 0
        self._last_wheel_ts: float = 0.0

    def _is_over_chat_view(self, position: QPointF) -> bool:
        chat_pane = self._window.findChild(QQuickItem, "chatViewContainer")
        if chat_pane is None:
            return True
        return bool(chat_pane.contains(chat_pane.mapFromScene(position)))

    def eventFilter(self, obj: QObject, event: QEvent) -> bool:
        etype = event.type()
        if etype == QEvent.Type.Wheel:
            mods = event.modifiers()
            is_ctrl_wheel = bool(mods & Qt.KeyboardModifier.ControlModifier) and not bool(
                mods & Qt.KeyboardModifier.AltModifier
            )
            if not is_ctrl_wheel:
                self._wheel_accum = 0
                return False
            if not self._is_over_chat_view(event.position()):
                return False

            dy = int(event.angleDelta().y())
            if dy == 0:
                py = int(event.pixelDelta().y())
                if py != 0:
                    dy = py * 2
            if dy == 0:
                return False

            now = self._clock()
            if (
                (now - self._last_wheel_ts) > WHEEL_RESET_GAP_S
                or (self._wheel_accum > 0 and dy < 0)
                or (self._wheel_accum < 0 and dy > 0)
            ):
                self._wheel_accum = 0
            self._last_wheel_ts = now
            self._wheel_accum += dy

            while self._wheel_accum >= WHEEL_STEP_DELTA:
                zoom_in(self._state)
                self._wheel_accum -= WHEEL_STEP_DELTA
            while self._wheel_accum <= -WHEEL_STEP_DELTA:
                zoom_out(self._state)
                self._wheel_accum += WHEEL_STEP_DELTA

            event.accept()
            return True

        if etype == QEvent.Type.NativeGesture:
            if event.gestureType() == Qt.NativeGestureType.ZoomNativeGesture:
                if not self._is_over_chat_view(event.position()):
                    return False
                delta = float(event.value())
                if delta != 0.0:
                    set_zoom_factor(self._state, self._state.zoomFactor * (1.0 + delta))
                event.accept()
                return True

        return False


def _origin_key(url: str) -> tuple[str, str, int] | None:
    parsed = urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme not in ("http", "https") or not host:
        return None
    port = parsed.port
    if port is None:
        port = 443 if scheme == "https" else 80
    return (scheme, host, port)


class QmlChatBackend(QObject):
    """Exposed to ChatWindow.qml as `backend`."""

    def __init__(
        self,
        state: ChatWindowViewState,
        *,
        server_url: str,
        frontend_url: str,
        settings: QSettings | None = None,
        parent: QObject | None = None,
    ) -> None:
        super().__init__(parent)
        self._state = state
        self._server_url = server_url.rstrip("/")
        self._frontend_url = frontend_url.rstrip("/")
        self._settings = settings
        self._zoom_filter: ChatWindowZoomFilter | None = None
        self._geometry_controller: ChatWindowGeometryController | None = None

        if self._settings is not None:
            self._state.zoomFactorChanged.connect(self._persist_zoom_factor)

        origins: set[tuple[str, str, int]] = set()
        for raw_url in (self._server_url, self._frontend_url):
            key = _origin_key(raw_url)
            if key is not None:
                origins.add(key)
        self._internal_origins = frozenset(origins)

        self._injection_script = (
            f"window.TRIAGE_TREE_SERVER_URL = {json.dumps(self._server_url)};"
        )

    def _persist_zoom_factor(self, factor: float) -> None:
        if self._settings is not None:
            save_zoom_factor(self._settings, factor)

    def install_zoom_event_filter(self, window: QWindow) -> ChatWindowZoomFilter:
        self._zoom_filter = ChatWindowZoomFilter(window, self._state)
        window.installEventFilter(self._zoom_filter)
        return self._zoom_filter

    def attach_window_geometry(
        self,
        window: QWindow,
        *,
        show: bool = True,
    ) -> ChatWindowGeometryController:
        self._geometry_controller = ChatWindowGeometryController(
            window,
            settings=self._settings,
            parent=self,
        )
        if show:
            self._geometry_controller.restore_and_show()
        return self._geometry_controller

    def save_window_geometry(self) -> None:
        if self._geometry_controller is not None:
            self._geometry_controller.save_now(sync=True)

    @Slot()
    def raiseWindow(self) -> None:
        if self._geometry_controller is not None:
            self._geometry_controller.raise_window()

    @Property(str, constant=True)
    def injectionScript(self) -> str:
        return self._injection_script

    @Slot(str)
    def updateTitle(self, title: str) -> None:
        update_window_title(self._state, title)

    @Slot()
    def toggleDevTools(self) -> None:
        toggle_dev_tools(self._state)

    @Slot()
    def zoomIn(self) -> None:
        zoom_in(self._state)

    @Slot()
    def zoomOut(self) -> None:
        zoom_out(self._state)

    @Slot()
    def resetZoom(self) -> None:
        reset_zoom(self._state)

    @Slot(float)
    def setZoomFactor(self, factor: float) -> None:
        set_zoom_factor(self._state, factor)

    @Slot(str, result=bool)
    def isInternalUrl(self, url: str) -> bool:
        if not url:
            return False
        if url == "about:blank":
            return True
        origin = _origin_key(url)
        return origin is not None and origin in self._internal_origins

    @Slot(str)
    def openInSystemBrowser(self, url: str) -> None:
        if not url:
            return
        parsed = urlparse(url)
        if (parsed.scheme or "").lower() not in ("http", "https", "mailto", "t3"):
            log.warning("Refusing to open external URL with unsupported scheme: %s", parsed.scheme)
            return
        log.info("Opening external URL in system browser: %s", url)
        QDesktopServices.openUrl(QUrl(url))
