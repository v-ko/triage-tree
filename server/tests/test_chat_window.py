"""Workflow tests for TriageTree's Vii chat client and /open-chat endpoint."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from triage_tree_server.server import create_app
from triage_tree_server.vii_client import (
    DEFAULT_VII_TOKEN_FILE,
    ViiOpenError,
    open_thread_in_vii,
    resolve_vii_token_file,
)


def test_resolve_vii_token_file_precedence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("VII_DESKTOP_TOKEN_FILE", raising=False)
    monkeypatch.delenv("VII_CONFIG_DIR", raising=False)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)

    assert DEFAULT_VII_TOKEN_FILE == Path.home() / ".config" / "vii" / "desktop-token"
    assert resolve_vii_token_file() == DEFAULT_VII_TOKEN_FILE

    xdg_dir = tmp_path / "xdg"
    monkeypatch.setenv("XDG_CONFIG_HOME", str(xdg_dir))
    assert resolve_vii_token_file() == xdg_dir / "vii" / "desktop-token"

    vii_cfg = tmp_path / "vii-cfg"
    monkeypatch.setenv("VII_CONFIG_DIR", str(vii_cfg))
    assert resolve_vii_token_file() == vii_cfg / "desktop-token"

    explicit_env = tmp_path / "custom-token"
    monkeypatch.setenv("VII_DESKTOP_TOKEN_FILE", str(explicit_env))
    assert resolve_vii_token_file() == explicit_env

    explicit_arg = tmp_path / "arg-token"
    assert resolve_vii_token_file(explicit_arg) == explicit_arg


def test_vii_client_and_open_chat_endpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    expected_token = "vii-test-token-123"
    received: list[dict[str, Any]] = []

    class _FakeViiHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/sessions/open":
                self.send_response(404)
                self.end_headers()
                return
            auth = self.headers.get("Authorization", "")
            if auth != f"Bearer {expected_token}":
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"detail": "Unauthorized"}).encode("utf-8"))
                return
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            received.append(payload)
            body = json.dumps(
                {
                    "ok": True,
                    "session_id": payload["session_id"],
                    "found": True,
                    "popped_out": True,
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    httpd = HTTPServer(("127.0.0.1", 0), _FakeViiHandler)
    port = httpd.server_port
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    token_file = tmp_path / "desktop-token"
    monkeypatch.setenv("VII_SERVER_URL", f"http://127.0.0.1:{port}")
    monkeypatch.setenv("VII_DESKTOP_TOKEN_FILE", str(token_file))

    try:
        # Missing token file reports Vii as not running (503)
        with pytest.raises(ViiOpenError) as exc_missing:
            open_thread_in_vii("thr-1")
        assert exc_missing.value.status_code == 503
        assert "not running" in str(exc_missing.value).lower()

        # Wrong token returns 502 with clear error
        token_file.write_text("wrong-token", encoding="utf-8")
        with pytest.raises(ViiOpenError) as exc_bad:
            open_thread_in_vii("thr-1")
        assert exc_bad.value.status_code == 502

        # Valid token opens t3:<thread_id> via /api/t3/threads/{id}/open-chat
        token_file.write_text(expected_token, encoding="utf-8")
        app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
        with TestClient(app) as client:
            r1 = client.post("/api/t3/threads/thr-123/open-chat")
            assert r1.status_code == 200
            assert r1.json() == {
                "ok": True,
                "action": "opened-in-vii",
                "thread_id": "thr-123",
                "session_id": "t3:thr-123",
                "found": True,
                "popped_out": True,
            }
            # Delegated T3 thread IDs containing ':' are still prefixed with t3:
            r2 = client.post("/api/t3/threads/thread:delegated-task:abc/open-chat")
            assert r2.status_code == 200
            assert r2.json()["session_id"] == "t3:thread:delegated-task:abc"
            assert received == [
                {"session_id": "t3:thr-123"},
                {"session_id": "t3:thread:delegated-task:abc"},
            ]

            # Non-local Origin is rejected by loopback guard
            r_bad = client.post(
                "/api/t3/threads/thr-123/open-chat",
                headers={"Origin": "https://evil.example"},
            )
            assert r_bad.status_code == 403
    finally:
        httpd.shutdown()
        httpd.server_close()

    # Stopped Vii server yields 503 via endpoint
    app2 = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app2) as client2:
        r_down = client2.post("/api/t3/threads/thr-123/open-chat")
        assert r_down.status_code == 503
        assert "not running" in r_down.json()["detail"].lower()
