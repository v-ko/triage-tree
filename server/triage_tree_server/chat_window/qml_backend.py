"""Thin QML controller for the TriageTree desktop Chat window.

Routes QML @Slot calls to SivKit @action functions and provides non-state
platform helpers (external browser opening, internal-host checks, JS config
injection). Never mutates ChatWindowViewState directly.
"""

from __future__ import annotations

import json
import logging
from urllib.parse import urlparse

from PySide6.QtCore import Property, QObject, QUrl, Slot
from PySide6.QtGui import QDesktopServices

from triage_tree_server.chat_window.actions import (
    toggle_dev_tools,
    update_window_title,
)
from triage_tree_server.chat_window.view_state import ChatWindowViewState

log = logging.getLogger(__name__)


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
        parent: QObject | None = None,
    ) -> None:
        super().__init__(parent)
        self._state = state
        self._server_url = server_url.rstrip("/")
        self._frontend_url = frontend_url.rstrip("/")

        origins: set[tuple[str, str, int]] = set()
        for raw_url in (self._server_url, self._frontend_url):
            key = _origin_key(raw_url)
            if key is not None:
                origins.add(key)
        self._internal_origins = frozenset(origins)

        self._injection_script = (
            f"window.TRIAGE_TREE_SERVER_URL = {json.dumps(self._server_url)};"
        )

    @Property(str, constant=True)
    def injectionScript(self) -> str:
        return self._injection_script

    @Slot(str)
    def updateTitle(self, title: str) -> None:
        update_window_title(self._state, title)

    @Slot()
    def toggleDevTools(self) -> None:
        toggle_dev_tools(self._state)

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
