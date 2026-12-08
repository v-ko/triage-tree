"""Workflow tests for the TriageTree standalone Chat window IPC, launcher, and Qt state."""

from __future__ import annotations

import json
import os
import stat
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from triage_tree_server.chat_window import launcher
from triage_tree_server.chat_window.control_server import ChatWindowControlServer
from triage_tree_server.chat_window.instance_check import (
    LockInfo,
    lock_path_for_data_dir,
    probe_running_instance,
    release_lock_file,
    send_open_thread,
    write_lock_file,
)
from triage_tree_server.server import create_app


def test_control_server_and_single_instance_handoff(tmp_path: Path) -> None:
    lock_path = lock_path_for_data_dir(tmp_path)
    received: list[str | None] = []

    # Stale lock with a dead PID is detected and cleaned up
    write_lock_file(lock_path, port=59999, token="stale-token", pid=999_999)
    assert probe_running_instance(lock_path) is None
    assert not lock_path.exists()

    # Live control server writes a 0600 lock file and responds to /health
    server = ChatWindowControlServer(
        on_open_thread=lambda tid: received.append(tid),
        get_thread_id=lambda: received[-1] if received else None,
    )
    port = server.start()
    try:
        info = write_lock_file(lock_path, port=port, token=server.token)
        assert stat.S_IMODE(lock_path.stat().st_mode) == 0o600

        probed = probe_running_instance(lock_path)
        assert probed == info

        # Unauthenticated /open requests are rejected with 403
        bad_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/open",
            data=json.dumps({"thread_id": "thr-bad"}).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json", "X-Chat-Window-Token": "wrong"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            opener.open(bad_req, timeout=2.0)
        assert exc_info.value.code == 403
        assert received == []

        # Authorized /open hands off and switches threads cleanly
        resp1 = send_open_thread(info, "thr-alpha")
        resp2 = send_open_thread(info, "thr-beta")
        assert resp1 == {"ok": True, "thread_id": "thr-alpha"}
        assert resp2 == {"ok": True, "thread_id": "thr-beta"}
        assert received == ["thr-alpha", "thr-beta"]

        # Releasing with a mismatched PID preserves the live lock file
        release_lock_file(lock_path, expected_pid=os.getpid() + 1)
        assert lock_path.exists()
    finally:
        server.stop()
        release_lock_file(lock_path)
    assert not lock_path.exists()


def test_open_chat_endpoint_focuses_running_or_launches_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = lock_path_for_data_dir(tmp_path)
    opened: list[str | None] = []
    server = ChatWindowControlServer(on_open_thread=lambda tid: opened.append(tid))
    port = server.start()
    write_lock_file(lock_path, port=port, token=server.token)

    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    try:
        with TestClient(app) as client:
            # Running instance receives thread switches via loopback control server
            r1 = client.post("/api/t3/threads/thr-123/open-chat")
            assert r1.status_code == 200
            assert r1.json()["action"] == "focused"
            assert r1.json()["thread_id"] == "thr-123"

            r2 = client.post("/api/t3/threads/thr-456/open-chat")
            assert r2.status_code == 200
            assert r2.json()["action"] == "focused"
            assert opened == ["thr-123", "thr-456"]

            # Non-local Origin is rejected by _require_local_http
            r_bad = client.post(
                "/api/t3/threads/thr-123/open-chat",
                headers={"Origin": "https://evil.example"},
            )
            assert r_bad.status_code == 403

            # Stop the running instance; missing PySide6 returns 501 with install instructions
            server.stop()
            release_lock_file(lock_path)
            monkeypatch.setattr(launcher, "_desktop_deps_available", lambda: False)
            r_missing = client.post("/api/t3/threads/thr-789/open-chat")
            assert r_missing.status_code == 501
            assert "triage-tree-server[desktop]" in r_missing.json()["detail"]

            # When PySide6 is available, endpoint spawns detached chat_window with dev Origin forwarded
            spawned: dict[str, Any] = {}

            class _FakeProc:
                pid = 42424

                def poll(self) -> int | None:
                    return None

            def _fake_popen(cmd: list[str], **kwargs: Any) -> _FakeProc:
                spawned["cmd"] = cmd
                spawned["kwargs"] = kwargs
                return _FakeProc()

            monkeypatch.setattr(launcher, "_desktop_deps_available", lambda: True)
            monkeypatch.setattr(launcher.subprocess, "Popen", _fake_popen)
            # Skip waiting for fake child's lock file so the test finishes immediately
            orig_open = launcher.open_or_launch_chat_window

            def _fast_open(*args: Any, **kwargs: Any):
                kwargs["wait_ready_s"] = 0.0
                return orig_open(*args, **kwargs)

            monkeypatch.setattr("triage_tree_server.endpoints.open_or_launch_chat_window", _fast_open)

            # Untrusted loopback Origin header is NOT forwarded as --frontend-url
            r_launch = client.post(
                "/api/t3/threads/thr-789/open-chat",
                headers={"Origin": "http://localhost:9999"},
            )
            assert r_launch.status_code == 200
            body = r_launch.json()
            assert body["action"] == "launched"
            assert body["thread_id"] == "thr-789"
            assert body["pid"] == 42424

            cmd = spawned["cmd"]
            assert "-P" in cmd
            assert "-m" in cmd and "triage_tree_server.chat_window" in cmd
            assert "--thread-id" in cmd and "thr-789" in cmd
            assert "--frontend-url" not in cmd
            assert "--data-dir" in cmd and str(tmp_path) in cmd
            assert spawned["kwargs"]["cwd"] == str(tmp_path)
            assert spawned["kwargs"]["start_new_session"] is True

            # Trusted TRIAGE_TREE_FRONTEND_URL env config IS forwarded
            monkeypatch.setenv("TRIAGE_TREE_FRONTEND_URL", "http://127.0.0.1:5174")
            r_env = client.post("/api/t3/threads/thr-790/open-chat")
            assert r_env.status_code == 200
            assert "--frontend-url" in spawned["cmd"]
            assert "http://127.0.0.1:5174" in spawned["cmd"]
    finally:
        server.stop()
        release_lock_file(lock_path)


def test_qt_chat_window_view_state_and_actions() -> None:
    pytest.importorskip("PySide6")
    from triage_tree_server.chat_window.actions import open_thread
    from triage_tree_server.chat_window.qml_backend import QmlChatBackend
    from triage_tree_server.chat_window.view_state import (
        DEFAULT_WINDOW_TITLE,
        ChatWindowViewState,
    )

    state = ChatWindowViewState()
    backend = QmlChatBackend(
        state,
        server_url="http://127.0.0.1:4180",
        frontend_url="http://localhost:5174",
    )

    switched: list[str] = []
    raises: list[bool] = []
    state.switchThreadRequested.connect(switched.append)
    state.raiseRequested.connect(lambda: raises.append(True))

    # Opening a thread mutates reactive state via @action and emits shell signals
    open_thread(state, "http://localhost:5174", "thr/abc 1", raise_window=True)
    assert state.threadId == "thr/abc 1"
    assert state.pageUrl == "http://localhost:5174/chat/thr%2Fabc%201"
    assert switched == ["thr/abc 1"]
    assert raises == [True]

    # QML backend delegates title & devtools mutations to @action functions
    backend.updateTitle("Vasilena — TriageTree Chat")
    assert state.windowTitle == "Vasilena — TriageTree Chat"
    backend.updateTitle("   ")
    assert state.windowTitle == DEFAULT_WINDOW_TITLE

    assert state.devToolsVisible is False
    backend.toggleDevTools()
    assert state.devToolsVisible is True

    # Injection script and strict internal-origin classification
    assert 'window.TRIAGE_TREE_SERVER_URL = "http://127.0.0.1:4180";' == backend.injectionScript
    assert backend.isInternalUrl("http://localhost:5174/chat/abc") is True
    assert backend.isInternalUrl("http://127.0.0.1:4180/api/tree") is True
    assert backend.isInternalUrl("http://localhost:9999/other-app") is False
    assert backend.isInternalUrl("https://github.com/example") is False
    assert backend.isInternalUrl("javascript:alert(1)") is False

    # Packaged desktop window icon exists and is valid SVG
    from triage_tree_server.chat_window.main import APP_ICON_PATH

    assert APP_ICON_PATH.is_file()
    assert APP_ICON_PATH.read_text(encoding="utf-8").lstrip().startswith("<svg")
