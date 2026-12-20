"""Workflow tests for swappable ChatStateAdapters, ActiveChatCoordinator, and pinnedAt Read/Unread."""

from __future__ import annotations

import asyncio
import json
import socket
import sqlite3
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.testclient import TestClient

from triage_tree_server.chat_targets import (
    ActiveChatCoordinator,
    ActiveChatSnapshot,
    T3ChatStateAdapter,
    ViiChatStateAdapter,
    extract_vii_thread_id,
)
from triage_tree_server.model import (
    ACTIVE_CHAT_STATE_ID,
    USER_SETTINGS_ID,
    ActiveChatState,
    UserSettings,
)
from triage_tree_server.server import create_app
from triage_tree_server.t3_bridge import T3BridgeService, derive_t3_thread_state
from triage_tree_server.vii_client import ViiOpenResult


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _FakeViiWsServer:
    """Minimal Vii `/ws/chat-state` server enforcing `vii-token` subprotocol auth."""

    def __init__(self, token: str, initial_session_id: str | None = None) -> None:
        self.token = token
        self.selected_session_id = initial_session_id
        self.popped_out = False
        self.sockets: list[WebSocket] = []
        self.loop: asyncio.AbstractEventLoop | None = None

    def build_app(self) -> FastAPI:
        app = FastAPI()

        @app.websocket("/ws/chat-state")
        async def ws_chat_state(ws: WebSocket) -> None:
            self.loop = asyncio.get_running_loop()
            subs = ws.scope.get("subprotocols") or []
            if len(subs) < 2 or subs[0] != "vii-token" or subs[1] != self.token:
                await ws.close(code=4401, reason="Unauthorized")
                return
            await ws.accept(subprotocol="vii-token")
            self.sockets.append(ws)
            await ws.send_json(
                {
                    "event": "desktop.chat_state",
                    "params": {
                        "selected_session_id": self.selected_session_id,
                        "popped_out": self.popped_out,
                    },
                }
            )
            try:
                while True:
                    await ws.receive_text()
            except WebSocketDisconnect:
                pass
            finally:
                if ws in self.sockets:
                    self.sockets.remove(ws)

        return app

    def broadcast_selection(self, session_id: str | None) -> None:
        self.selected_session_id = session_id
        loop = self.loop
        if loop is None:
            return

        async def _send() -> None:
            payload = {
                "event": "desktop.chat_state",
                "params": {
                    "selected_session_id": self.selected_session_id,
                    "popped_out": self.popped_out,
                },
            }
            for ws in list(self.sockets):
                try:
                    await ws.send_json(payload)
                except Exception:
                    pass

        asyncio.run_coroutine_threadsafe(_send(), loop).result(timeout=3.0)


def _wait_until(pred: Callable[[], bool], timeout: float = 4.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return
        time.sleep(0.02)
    assert pred()


def test_vii_chat_state_adapter_live_sync_and_hot_swap(
    tmp_path: Path, monkeypatch: Any
) -> None:
    assert extract_vii_thread_id("t3:thr-1") == "thr-1"
    assert extract_vii_thread_id("t3:thread:delegated-task:abc") == "thread:delegated-task:abc"
    assert extract_vii_thread_id("ahp:session-1") is None
    assert extract_vii_thread_id(None) is None

    token_file = tmp_path / "vii-desktop-token"
    token_file.write_text("vii-secret-token\n", encoding="utf-8")

    fake_vii = _FakeViiWsServer(token="vii-secret-token", initial_session_id="t3:thr-alpha")
    vii_port = _free_port()
    vii_server = uvicorn.Server(
        uvicorn.Config(fake_vii.build_app(), host="127.0.0.1", port=vii_port, log_level="error")
    )
    vii_thread = threading.Thread(target=vii_server.run, daemon=True)
    vii_thread.start()
    _wait_until(lambda: vii_server.started)

    t3_home = tmp_path / "t3home"
    (t3_home / "userdata").mkdir(parents=True)
    (t3_home / "userdata" / "environment-id").write_text("env-local-1\n", encoding="utf-8")

    bridge = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    vii_adapter = ViiChatStateAdapter(
        server_url=f"http://127.0.0.1:{vii_port}",
        token_file=token_file,
        retry_delay=0.08,
        max_retry_delay=0.15,
    )
    t3_adapter = T3ChatStateAdapter(bridge)

    db_dir = tmp_path / "db"
    app = create_app(
        data_dir=db_dir,
        t3_bridge=bridge,
        chat_adapters={"vii": vii_adapter, "t3": t3_adapter},
    )

    import triage_tree_server.endpoints as endpoints_mod

    monkeypatch.setattr(endpoints_mod, "_open_t3_desktop_link", lambda _url: "stub-t3")
    monkeypatch.setattr(
        endpoints_mod,
        "open_thread_in_vii",
        lambda tid: ViiOpenResult(
            thread_id=tid, session_id=f"t3:{tid}", found=True, popped_out=True
        ),
    )

    try:
        with TestClient(app) as client:
            assert client.portal is not None
            client.portal.call(bridge._set_connected, True)

            # 1. Default target is Vii: adapter connects and projects Vii's selected session
            _wait_until(
                lambda: client.get("/api/t3/status").json().get("active_chat")
                == {"target": "vii", "thread_id": "thr-alpha", "connected": True}
            )
            active_ent = client.portal.call(
                lambda: app.state.storage.store.find_one(id=ACTIVE_CHAT_STATE_ID)
            )
            assert isinstance(active_ent, ActiveChatState)
            assert active_ent.target == "vii"
            assert active_ent.thread_id == "thr-alpha"
            assert active_ent.connected is True

            # 2. Switching sessions directly inside Vii pushes live update into ActiveChatState
            fake_vii.broadcast_selection("t3:thread:delegated-task:beta")
            _wait_until(
                lambda: client.get("/api/t3/status").json().get("active_chat")
                == {
                    "target": "vii",
                    "thread_id": "thread:delegated-task:beta",
                    "connected": True,
                }
            )

            # 3. Selecting a non-T3 session in Vii clears the active thread highlight while staying connected
            fake_vii.broadcast_selection("ahp:voice-1")
            _wait_until(
                lambda: client.get("/api/t3/status").json().get("active_chat")
                == {"target": "vii", "thread_id": None, "connected": True}
            )

            # 4. Opening a thread via /open-chat optimistically updates Vii active chat immediately
            assert client.post("/api/t3/threads/thr-gamma/open-chat").status_code == 200
            assert client.get("/api/t3/status").json()["active_chat"] == {
                "target": "vii",
                "thread_id": "thr-gamma",
                "connected": True,
            }

            # 5. Right-click "Open in T3 Code" while targeting Vii does NOT hijack Vii's highlight,
            #    but T3 remembers it for when the user switches Settings to T3 Code!
            assert client.post("/api/t3/threads/thr-in-t3/open", json={}).status_code == 200
            assert client.get("/api/t3/status").json()["active_chat"] == {
                "target": "vii",
                "thread_id": "thr-gamma",
                "connected": True,
            }

            # 6. Hot-swap target in config_store: "vii" -> "t3"
            #    Stops Vii WS cleanly and mounts T3 adapter showing thr-in-t3
            client.portal.call(
                app.state.storage.config_store.update_one,
                UserSettings(id=USER_SETTINGS_ID, thread_open_target="t3"),
            )
            _wait_until(
                lambda: client.get("/api/t3/status").json().get("active_chat")
                == {"target": "t3", "thread_id": "thr-in-t3", "connected": True}
            )
            _wait_until(lambda: len(fake_vii.sockets) == 0)

            # 7. Hot-swap back to "vii": reconnects to Vii and hydrates current Vii selection
            fake_vii.selected_session_id = "t3:thr-alpha"
            client.portal.call(
                app.state.storage.config_store.update_one,
                UserSettings(id=USER_SETTINGS_ID, thread_open_target="vii"),
            )
            _wait_until(
                lambda: client.get("/api/t3/status").json().get("active_chat")
                == {"target": "vii", "thread_id": "thr-alpha", "connected": True}
            )

            # 8. Stopping Vii clears the active highlight cleanly
            vii_server.should_exit = True
            vii_thread.join(timeout=4.0)
            _wait_until(
                lambda: client.get("/api/t3/status").json().get("active_chat")
                == {"target": "vii", "thread_id": None, "connected": False}
            )

        # 9. ActiveChatState is transient and must never be persisted to SQLite
        with sqlite3.connect(db_dir / "triage_tree.db") as conn:
            row = conn.execute(
                "SELECT id FROM entities WHERE id = ? OR type_name = 'ActiveChatState'",
                (ACTIVE_CHAT_STATE_ID,),
            ).fetchone()
            assert row is None
    finally:
        vii_server.should_exit = True
        vii_thread.join(timeout=4.0)


def test_pinned_at_hijacked_as_manual_read_state_and_repin_refresh() -> None:
    # 1. T3 auto-visit (lastVisitedAt > latestRunCompletedAt) must NOT clear Unread when pinnedAt is missing/older
    st_unpinned = derive_t3_thread_state(
        {
            "id": "t1",
            "status": "completed",
            "latestRunCompletedAt": "2026-12-20T10:05:00.000Z",
            "lastVisitedAt": "2026-12-20T10:10:00.000Z",
            "pinnedAt": None,
        }
    )
    assert st_unpinned["unread"] is True
    assert st_unpinned["display_state"] == "done"
    assert st_unpinned["pinned"] is False

    st_stale_pin = derive_t3_thread_state(
        {
            "id": "t1",
            "status": "completed",
            "latestRunCompletedAt": "2026-12-20T10:05:00.000Z",
            "lastVisitedAt": "2026-12-20T10:10:00.000Z",
            "pinnedAt": "2026-12-20T10:00:00.000Z",
        }
    )
    assert st_stale_pin["unread"] is True
    assert st_stale_pin["display_state"] == "done"

    st_read_pin = derive_t3_thread_state(
        {
            "id": "t1",
            "status": "completed",
            "latestRunCompletedAt": "2026-12-20T10:05:00.000Z",
            "lastVisitedAt": "2026-12-20T10:00:00.000Z",
            "pinnedAt": "2026-12-20T10:06:00.000Z",
        }
    )
    assert st_read_pin["unread"] is False
    assert st_read_pin["display_state"] == "regular"
    assert st_read_pin["pinned"] is False

    # 2. Marking Read on an already-pinned thread dispatches thread.unpin then thread.pin to refresh pinnedAt
    class _FakeConn:
        def __init__(self) -> None:
            self.calls: list[dict[str, Any]] = []

        async def request(self, _tag: str, payload: dict[str, Any]) -> dict[str, Any]:
            self.calls.append(payload)
            return {}

    bridge = T3BridgeService(endpoint_finder=lambda: None)
    fake_conn = _FakeConn()
    bridge._connection = fake_conn
    bridge._connected = True
    bridge._threads["t1"] = {
        "id": "t1",
        "latestRunCompletedAt": "2026-12-20T10:05:00.000Z",
        "pinnedAt": None,
    }

    async def _run() -> None:
        await bridge.update_thread_state("t1", "visit")
        bridge._threads["t1"]["pinnedAt"] = "2026-12-20T10:00:00.000Z"
        await bridge.update_thread_state("t1", "visit")
        await bridge.update_thread_state("t1", "mark_unread")

    asyncio.run(_run())
    assert [c["type"] for c in fake_conn.calls] == [
        "thread.pin",
        "thread.unpin",
        "thread.pin",
        "thread.unpin",
    ]


def test_custom_swappable_adapter_registration(tmp_path: Path) -> None:
    """Any new chat client can plug in by implementing ChatStateAdapter."""

    class _CustomAdapter:
        target_id = "custom"

        def __init__(self) -> None:
            self.started = False
            self.stopped = False
            self._tid: str | None = "thr-custom-1"
            self._cb: Callable[[ActiveChatSnapshot], None] | None = None

        def snapshot(self) -> ActiveChatSnapshot:
            return ActiveChatSnapshot(
                target=self.target_id, thread_id=self._tid, connected=self.started
            )

        async def start(self, on_change: Callable[[ActiveChatSnapshot], None]) -> None:
            self.started = True
            self._cb = on_change
            on_change(self.snapshot())

        async def stop(self) -> None:
            self.started = False
            self.stopped = True
            self._cb = None

        def notify_opened(self, thread_id: str) -> None:
            self._tid = thread_id
            if self._cb is not None:
                self._cb(self.snapshot())

    custom = _CustomAdapter()
    app = create_app(
        data_dir=tmp_path / "db",
        enable_t3_bridge=False,
        chat_adapters={"custom": custom},
    )
    with TestClient(app) as client:
        assert custom.started is True
        assert client.get("/api/t3/status").json()["active_chat"] == {
            "target": "custom",
            "thread_id": "thr-custom-1",
            "connected": True,
        }
        assert isinstance(app.state.active_chat, ActiveChatCoordinator)
        assert client.portal is not None
        client.portal.call(app.state.active_chat.notify_opened, "custom", "thr-custom-2")
        assert client.get("/api/t3/status").json()["active_chat"] == {
            "target": "custom",
            "thread_id": "thr-custom-2",
            "connected": True,
        }
    assert custom.stopped is True
