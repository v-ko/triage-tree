"""Lightweight loopback HTTP control server for single-instance chat window IPC."""

from __future__ import annotations

import hmac
import json
import logging
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from triage_tree_server.chat_window.instance_check import APP_ID, TOKEN_HEADER

log = logging.getLogger(__name__)


class ChatWindowControlServer:
    """Loopback HTTP server allowing CLI/FastAPI to switch threads in a running window.

    Runs in a small daemon thread so binding an ephemeral port and shutting down are
    synchronous and independent of Qt/qasync startup timing. Callbacks are routed through
    ``dispatch`` (typically ``sivkit.main_loop().call_delayed`` in the Qt app).
    """

    def __init__(
        self,
        *,
        on_open_thread: Callable[[str | None], None],
        get_thread_id: Callable[[], str | None] = lambda: None,
        on_quit: Callable[[], None] | None = None,
        dispatch: Callable[[Callable[..., Any], list[Any]], None] | None = None,
        token: str | None = None,
    ) -> None:
        self._on_open_thread = on_open_thread
        self._get_thread_id = get_thread_id
        self._on_quit = on_quit
        self._dispatch = dispatch or (lambda fn, args: fn(*args))
        self.token = token or secrets.token_hex(24)
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        if self._server is None:
            raise RuntimeError("Control server is not started")
        return int(self._server.server_port)

    def start(self) -> int:
        if self._server is not None:
            return self.port

        parent = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _send_json(self, status: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def _is_authorized(self) -> bool:
                provided = self.headers.get(TOKEN_HEADER, "")
                return bool(provided) and hmac.compare_digest(provided, parent.token)

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/health":
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "app": APP_ID,
                            "pid": os.getpid(),
                            "thread_id": parent._get_thread_id(),
                        },
                    )
                    return
                self._send_json(404, {"error": "not_found"})

            def do_POST(self) -> None:  # noqa: N802
                if not self._is_authorized():
                    self._send_json(403, {"error": "forbidden"})
                    return

                if self.path == "/open":
                    try:
                        length = int(self.headers.get("Content-Length", "0"))
                    except ValueError:
                        self._send_json(400, {"error": "invalid_content_length"})
                        return
                    if length < 0 or length > 64 * 1024:
                        self._send_json(400, {"error": "payload_too_large"})
                        return
                    raw = self.rfile.read(length) if length > 0 else b"{}"
                    try:
                        payload = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        self._send_json(400, {"error": "invalid_json"})
                        return
                    if not isinstance(payload, dict):
                        self._send_json(400, {"error": "expected_json_object"})
                        return
                    raw_tid = payload.get("thread_id")
                    if raw_tid is not None and not isinstance(raw_tid, str):
                        self._send_json(400, {"error": "invalid_thread_id"})
                        return
                    thread_id = raw_tid.strip() if isinstance(raw_tid, str) and raw_tid.strip() else None
                    try:
                        parent._dispatch(parent._on_open_thread, [thread_id])
                    except Exception:
                        log.exception("Failed to dispatch open_thread")
                        self._send_json(500, {"error": "dispatch_failed"})
                        return
                    self._send_json(200, {"ok": True, "thread_id": thread_id})
                    return

                if self.path == "/quit" and parent._on_quit is not None:
                    parent._dispatch(parent._on_quit, [])
                    self._send_json(200, {"ok": True})
                    return

                self._send_json(404, {"error": "not_found"})

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        self._server = server
        self._thread = threading.Thread(
            target=server.serve_forever,
            name="triage-chat-control",
            daemon=True,
        )
        self._thread.start()
        return self.port

    def stop(self) -> None:
        server = self._server
        self._server = None
        if server is None:
            return
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            log.debug("Error closing chat window control server", exc_info=True)
        if self._thread is not None:
            self._thread.join(timeout=1.0)
            self._thread = None
