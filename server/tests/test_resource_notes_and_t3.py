"""Workflow tests for ResourceNote attachments, T3 URI normalization, and live T3 bridge."""

from __future__ import annotations

import concurrent.futures
import json
import socket
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

import pytest
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.testclient import TestClient

from assistant.agents.t3_connection import T3ServerEndpoint, T3TokenProvider
from assistant.model.trajectory import Message, Run
from triage_tree_server.bulgarian_names import BULGARIAN_NAMES, pick_bulgarian_name
from triage_tree_server.server import create_app
from triage_tree_server.t3_bridge import (
    T3BridgeService,
    derive_t3_thread_state,
    entities_to_chat_messages,
)
from triage_tree_server.t3_uri import normalize_resource_uri, parse_t3_thread_uri


def _recv_json_timeout(ws: Any, timeout: float = 5.0) -> Any:
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(ws.receive_json).result(timeout=timeout)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def test_resource_note_lifecycle_t3_uri_normalization_and_persistence(tmp_path: Path) -> None:
    # 1. Seed a nested Pamet > Funding > Find investors hierarchy
    t3_home = tmp_path / "t3home"
    (t3_home / "userdata").mkdir(parents=True)
    (t3_home / "userdata" / "environment-id").write_text("env-local-1\n", encoding="utf-8")

    bridge = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app = create_app(data_dir=tmp_path / "db", t3_bridge=bridge)
    with TestClient(app) as client:
        p = client.post("/api/items", json={"title": "Pamet"}).json()
        f = client.post("/api/items", json={"title": "Funding", "parent_id": p["id"]}).json()
        leaf = client.post(
            "/api/items", json={"title": "Find investors", "parent_id": f["id"]}
        ).json()

        # 2. Attach shorthand T3 URI -> normalized to canonical t3-thread://v2/<env>/<tid>
        created = client.post(
            "/api/notes",
            json={
                "parent_id": leaf["id"],
                "uri": "t3://thread/th-abc-123",
                "title": "Investor outreach brainstorm",
                "notes": "Follow up next week",
            },
        )
        assert created.status_code == 200
        note = created.json()
        assert note["type_name"] == "Note"
        assert note["content"]["url"] == "t3-thread://v2/env-local-1/th-abc-123"
        assert note["content"]["text"] == "Investor outreach brainstorm"
        assert note["chain"] == ["Pamet", "Funding", "Find investors"]

        # 3. Also accept web T3 URL and plain non-T3 URL; reject attaching to a note or missing parent
        web_note = client.post(
            "/api/notes",
            json={
                "parent_id": leaf["id"],
                "uri": "https://app.t3.codes/threads/env-remote/th-xyz",
            },
        )
        assert web_note.status_code == 200
        assert web_note.json()["content"]["url"] == "t3-thread://v2/env-remote/th-xyz"

        ext_note = client.post(
            "/api/notes",
            json={"parent_id": f["id"], "uri": "https://example.com/spec", "title": "Spec"},
        )
        assert ext_note.status_code == 200
        assert ext_note.json()["content"]["url"] == "https://example.com/spec"

        assert (
            client.post("/api/notes", json={"parent_id": "missing", "uri": "t3://thread/x"}).status_code
            == 404
        )
        # Non-TreeNode (e.g. an Agent) cannot parent a Note
        agent_move = client.post(
            "/api/agents/th-not-tree/move", json={"parent_id": "__buffer_root__"}
        )
        assert agent_move.status_code == 200
        assert (
            client.post("/api/notes", json={"parent_id": "th-not-tree", "uri": "https://example.com"}).status_code
            == 400
        )

        # 4. Verify filtering, tree summary children, PATCH reparenting, and MCP tools
        by_uri = client.get("/api/notes", params={"uri": "t3://thread/th-abc-123"}).json()
        assert [n["id"] for n in by_uri] == [note["id"]]

        tree_summary = client.get("/api/tree").json()
        leaf_node = tree_summary["nodes"][0]["children"][0]["children"][0]
        assert len(leaf_node["children"]) == 2
        assert leaf_node["children"][0]["type_name"] == "Note"
        assert leaf_node["children"][0]["url"] == "t3-thread://v2/env-local-1/th-abc-123"

        patched = client.patch(
            f"/api/notes/{note['id']}",
            json={"parent_id": f["id"], "title": "Renamed chat"},
        )
        assert patched.status_code == 200
        assert patched.json()["chain"] == ["Pamet", "Funding"]
        assert patched.json()["content"]["text"] == "Renamed chat"

        mcp_res = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "triage_attach_note",
                    "arguments": {"parent_id": p["id"], "uri": "t3-thread://th-mcp-1", "title": "MCP thread"},
                },
            },
        )
        assert mcp_res.status_code == 200
        assert mcp_res.json()["result"]["isError"] is False
        assert "th-mcp-1" in mcp_res.json()["result"]["content"][0]["text"]

        # 5. Delete one note, test malformed percent-escape URI safety, and verify replace-import cleans orphaned notes
        assert client.delete(f"/api/notes/{ext_note.json()['id']}").status_code == 200
        assert parse_t3_thread_uri("t3://thread/%ZZbad") is None
        assert normalize_resource_uri("t3://thread/%ZZbad") == "t3://thread/%ZZbad"

        # Replace tree keeping `f["id"]` (where `note` lives) while dropping `leaf["id"]` (where `web_note` lives)
        rep = client.post(
            "/api/import-prototype",
            json={
                "replace": True,
                "nodes": [{"id": f["id"], "title": "Funding (kept)"}],
                "buffer": [],
            },
        )
        assert rep.status_code == 200

    app2 = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False)
    with TestClient(app2) as client2:
        reloaded = {n["id"]: n for n in client2.get("/api/notes").json()}
        assert note["id"] in reloaded
        assert reloaded[note["id"]]["content"]["text"] == "Renamed chat"
        assert reloaded[note["id"]]["parent_id"] == f["id"]
        assert web_note.json()["id"] not in reloaded
        assert ext_note.json()["id"] not in reloaded
        # ResourceNote never appears in /api/items (TaskItem-only)
        task_ids = {it["id"] for it in client2.get("/api/items").json()}
        assert note["id"] not in task_ids


class _FakeT3Server:
    """Minimal Effect RPC fake T3 v0.1.12 server for end-to-end T3BridgeService tests."""

    def __init__(self) -> None:
        self.commands: list[dict[str, Any]] = []
        self.shell_sockets: list[tuple[WebSocket, str]] = []
        self.thread_sockets: dict[str, list[tuple[WebSocket, str]]] = {}
        self.thread_state: dict[str, Any] = {
            "id": "th-live-1",
            "projectId": "proj-1",
            "title": "Build T3 attachments",
            "status": "completed",
            "activeRunId": None,
            "latestRunId": "run-1",
            "latestRunCompletedAt": "2026-11-29T04:00:00.000Z",
            "lastVisitedAt": "2026-11-29T03:00:00.000Z",
            "settledAt": None,
            "archivedAt": None,
            "deletedAt": None,
            "pendingRuntimeRequest": None,
            "updatedAt": "2026-11-29T04:00:00.000Z",
        }
        self.projection: dict[str, Any] = {
            "thread": dict(self.thread_state),
            "runs": [
                {
                    "id": "run-1",
                    "status": "completed",
                    "requestedAt": "2026-11-29T03:59:00.000Z",
                    "startedAt": "2026-11-29T03:59:01.000Z",
                }
            ],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "local",
                    "sourceItemId": "ti-1",
                    "item": {
                        "id": "ti-1",
                        "runId": "run-1",
                        "type": "user_message",
                        "text": "Wire up attachments",
                        "status": "completed",
                        "startedAt": "2026-11-29T03:59:01.000Z",
                    },
                },
                {
                    "position": 1,
                    "visibility": "local",
                    "sourceItemId": "ti-2",
                    "item": {
                        "id": "ti-2",
                        "runId": "run-1",
                        "type": "command_execution",
                        "toolName": "run_command",
                        "input": "pytest -q",
                        "output": "2 passed",
                        "exitCode": 0,
                        "status": "completed",
                        "startedAt": "2026-11-29T03:59:05.000Z",
                    },
                },
                {
                    "position": 2,
                    "visibility": "local",
                    "sourceItemId": "ti-3",
                    "item": {
                        "id": "ti-3",
                        "runId": "run-1",
                        "type": "assistant_message",
                        "text": "All wired up.",
                        "status": "completed",
                        "startedAt": "2026-11-29T03:59:10.000Z",
                    },
                },
            ],
            "turnItems": [],
            "messages": [],
            "runtimeRequests": [],
        }

    def build_app(self) -> FastAPI:
        app = FastAPI()

        @app.post("/api/auth/websocket-ticket")
        async def ws_ticket() -> dict[str, str]:
            return {"ticket": "fake-ticket"}

        @app.websocket("/ws")
        async def ws_rpc(ws: WebSocket) -> None:
            await ws.accept()
            try:
                while True:
                    msg = json.loads(await ws.receive_text())
                    tag = msg.get("_tag")
                    if tag != "Request":
                        continue
                    req_id = msg["id"]
                    rpc_tag = msg["tag"]
                    payload = msg.get("payload") or {}

                    if rpc_tag == "orchestration.subscribeShell":
                        self.shell_sockets.append((ws, req_id))
                        await ws.send_text(
                            json.dumps(
                                {
                                    "_tag": "Chunk",
                                    "requestId": req_id,
                                    "values": [
                                        {
                                            "kind": "snapshot",
                                            "snapshot": {
                                                "projects": [
                                                    {
                                                        "id": "proj-1",
                                                        "title": "misli",
                                                        "workspaceRoot": "/sync/projects/misli",
                                                        "defaultModelSelection": {
                                                            "instanceId": "antigravity",
                                                            "model": "gemini-4-neon",
                                                        },
                                                    }
                                                ],
                                                "threads": [
                                                    dict(self.thread_state),
                                                    {
                                                        "id": "thread:delegated-task:sub-1",
                                                        "projectId": "proj-1",
                                                        "title": "Hidden subagent",
                                                        "status": "completed",
                                                        "lineage": {"relationshipToParent": "subagent"},
                                                    },
                                                ],
                                                "archivedThreads": [],
                                            },
                                        }
                                    ],
                                }
                            )
                        )
                    elif rpc_tag == "server.getConfig":
                        await ws.send_text(
                            json.dumps(
                                {
                                    "_tag": "Exit",
                                    "requestId": req_id,
                                    "exit": {
                                        "_tag": "Success",
                                        "value": {
                                            "providers": [
                                                {
                                                    "instanceId": "antigravity",
                                                    "displayName": "Antigravity",
                                                    "driver": "antigravity",
                                                    "enabled": True,
                                                    "status": "ready",
                                                    "models": [
                                                        {
                                                            "slug": "gemini-4-neon",
                                                            "name": "Gemini 4 Neon",
                                                            "capabilities": {
                                                                "optionDescriptors": [
                                                                    {
                                                                        "id": "effort",
                                                                        "label": "Effort",
                                                                        "options": [
                                                                            {"id": "low", "label": "Low"},
                                                                            {"id": "high", "label": "High", "isDefault": True},
                                                                        ],
                                                                    }
                                                                ]
                                                            },
                                                        }
                                                    ],
                                                }
                                            ]
                                        },
                                    },
                                }
                            )
                        )
                    elif rpc_tag == "orchestration.subscribeThread":
                        tid = str(payload["threadId"])
                        self.thread_sockets.setdefault(tid, []).append((ws, req_id))
                        await ws.send_text(
                            json.dumps(
                                {
                                    "_tag": "Chunk",
                                    "requestId": req_id,
                                    "values": [
                                        {"kind": "snapshot", "projection": self.projection}
                                    ],
                                }
                            )
                        )
                    elif rpc_tag == "orchestration.dispatchCommand":
                        self.commands.append(payload)
                        await self._handle_command(payload)
                        await ws.send_text(
                            json.dumps(
                                {
                                    "_tag": "Exit",
                                    "requestId": req_id,
                                    "exit": {"_tag": "Success", "value": {"ok": True}},
                                }
                            )
                        )
            except WebSocketDisconnect:
                pass

        return app

    async def _broadcast_shell_thread(self) -> None:
        for ws, req_id in list(self.shell_sockets):
            try:
                await ws.send_text(
                    json.dumps(
                        {
                            "_tag": "Chunk",
                            "requestId": req_id,
                            "values": [
                                {"kind": "thread.updated", "thread": dict(self.thread_state)}
                            ],
                        }
                    )
                )
            except Exception:
                pass

    async def _handle_command(self, cmd: dict[str, Any]) -> None:
        ctype = cmd.get("type")
        if ctype == "thread.visit":
            assert isinstance(cmd.get("visitedAt"), str) and cmd["visitedAt"]
            self.thread_state["lastVisitedAt"] = cmd["visitedAt"]
            await self._broadcast_shell_thread()
        elif ctype == "thread.pin":
            if not self.thread_state.get("pinnedAt"):
                self.thread_state["pinnedAt"] = "2026-11-29T04:15:00.000Z"
            await self._broadcast_shell_thread()
        elif ctype == "thread.unpin":
            self.thread_state["pinnedAt"] = None
            await self._broadcast_shell_thread()
        elif ctype == "thread.settle":
            self.thread_state["settledAt"] = "2026-11-29T04:10:00.000Z"
            await self._broadcast_shell_thread()
        elif ctype == "thread.unsettle":
            assert cmd.get("reason") == "user"
            self.thread_state["settledAt"] = None
            await self._broadcast_shell_thread()
        elif ctype == "thread.snooze":
            assert isinstance(cmd.get("snoozedUntil"), str) and cmd["snoozedUntil"]
            self.thread_state["snoozedUntil"] = cmd["snoozedUntil"]
            await self._broadcast_shell_thread()
        elif ctype == "thread.unsnooze":
            assert cmd.get("reason") == "user"
            self.thread_state["snoozedUntil"] = None
            await self._broadcast_shell_thread()
        elif ctype == "thread.mark-unread":
            self.thread_state["lastVisitedAt"] = None
            await self._broadcast_shell_thread()
        elif ctype == "thread.metadata.update":
            if isinstance(cmd.get("title"), str) and cmd["title"].strip():
                self.thread_state["title"] = cmd["title"].strip()
            await self._broadcast_shell_thread()
        elif ctype == "thread.fork":
            fork_id = str(cmd["targetThreadId"])
            fork_title = (
                str(cmd["title"]).strip()
                if isinstance(cmd.get("title"), str) and cmd["title"].strip()
                else f"{self.thread_state['title']} fork"
            )
            fork_thread = {
                **self.thread_state,
                "id": fork_id,
                "title": fork_title,
                "status": "idle",
                "activeRunId": None,
                "latestRunId": None,
                "latestRunCompletedAt": None,
                "lastVisitedAt": None,
                "settledAt": None,
                "pendingRuntimeRequest": None,
            }
            for ws, req_id in list(self.shell_sockets):
                try:
                    await ws.send_text(
                        json.dumps(
                            {
                                "_tag": "Chunk",
                                "requestId": req_id,
                                "values": [
                                    {"kind": "thread.updated", "thread": fork_thread}
                                ],
                            }
                        )
                    )
                except Exception:
                    pass
        elif ctype == "runtime-request.respond":
            self.thread_state["pendingRuntimeRequest"] = None
            self.thread_state["status"] = "running"
            await self._broadcast_shell_thread()
        elif ctype == "message.dispatch":
            if cmd.get("threadId") != "th-live-1":
                return
            self.thread_state["status"] = "waiting"
            self.thread_state["activeRunId"] = "run-2"
            self.thread_state["pendingRuntimeRequest"] = {
                "id": "perm-1",
                "status": "pending",
                "title": "Run shell command",
            }
            await self._broadcast_shell_thread()
            for ws, req_id in list(self.thread_sockets.get("th-live-1", [])):
                await ws.send_text(
                    json.dumps(
                        {
                            "_tag": "Chunk",
                            "requestId": req_id,
                            "values": [
                                {
                                    "kind": "event",
                                    "type": "turn-item.updated",
                                    "payload": {
                                        "id": "ti-4",
                                        "runId": "run-1",
                                        "type": "assistant_message",
                                        "text": "Follow-up streamed.",
                                        "status": "completed",
                                        "startedAt": "2026-11-29T04:15:00.000Z",
                                    },
                                }
                            ],
                        }
                    )
                )


def test_t3_bridge_state_controls_and_live_chat_stream(tmp_path: Path) -> None:
    # Verify failed-but-unread prioritizes "error" while keeping unread=True
    failed_state = derive_t3_thread_state(
        {
            "id": "th-err",
            "status": "failed",
            "latestRunCompletedAt": "2026-11-29T02:00:00.000Z",
            "lastVisitedAt": "2026-11-29T01:00:00.000Z",
        }
    )
    assert failed_state["display_state"] == "error"
    assert failed_state["unread"] is True

    fake = _FakeT3Server()
    port = _free_port()
    config = uvicorn.Config(fake.build_app(), host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    deadline = time.monotonic() + 5.0
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started

    try:
        endpoint = T3ServerEndpoint(
            origin=f"http://127.0.0.1:{port}",
            ws_origin=f"ws://127.0.0.1:{port}",
            pid=1,
            server_version="0.1.12",
        )
        bridge = T3BridgeService(
            token_provider=T3TokenProvider(token="test-token"),
            endpoint_finder=lambda: endpoint,
            retry_delay=0.1,
        )
        app = create_app(data_dir=tmp_path / "db", t3_bridge=bridge)

        with TestClient(app) as client:
            # 1. Wait for bridge to hydrate initial T3 shell snapshot into SivKit store
            wait_until = time.monotonic() + 5.0
            snap = client.get("/api/t3/status").json()
            agents = {a["id"]: a for a in client.get("/api/agents").json()}
            while (not snap["connected"] or "th-live-1" not in agents) and time.monotonic() < wait_until:
                time.sleep(0.05)
                snap = client.get("/api/t3/status").json()
                agents = {a["id"]: a for a in client.get("/api/agents").json()}
            assert snap["connected"] is True
            assert "threads" not in snap
            # Completed but lastVisitedAt < latestRunCompletedAt -> "done" (unread), auto-added to Buffer
            assert agents["th-live-1"]["parent_id"] == "__buffer_root__"
            assert agents["th-live-1"]["display_state"] == "done"
            assert agents["th-live-1"]["t3_project_id"] == "proj-1"
            # Subagent thread is filtered out of store / Buffer
            assert "thread:delegated-task:sub-1" not in agents

            # 1.5 Verify untrusted origins & hosts are rejected on T3 REST endpoints and /ws/t3/state is removed
            assert (
                client.get("/api/t3/status", headers={"Origin": "https://evil.example"}).status_code
                == 403
            )
            assert (
                client.post(
                    "/api/t3/threads/th-live-1/cancel",
                    headers={"Origin": "https://evil.example"},
                ).status_code
                == 403
            )
            with pytest.raises(Exception):
                with client.websocket_connect("/ws/t3/state"):
                    pass

            # th-live-1 is already auto-placed in Buffer
            buf_ids = {a["id"] for a in client.get("/api/tree").json()["buffer_agents"]}
            assert "th-live-1" in buf_ids

            def _wait_store_delta(ws: Any, entity_id: str) -> dict[str, Any]:
                for _ in range(12):
                    msg = _recv_json_timeout(ws)
                    if msg.get("type") == "delta" and entity_id in (msg.get("delta") or {}):
                        return msg["delta"][entity_id][2]
                raise AssertionError(f"Did not receive SivKit delta for {entity_id!r}")

            # 2. Verify live SivKit /store/ws receives T3Thread snapshot and state transitions
            #    while preserving TriageTree-owned parent_id (__buffer_root__)
            with client.websocket_connect("/store/ws") as sync_ws:
                init_msg = _recv_json_timeout(sync_ws)
                assert init_msg["type"] == "full_state"
                live_ent = next(e for e in init_msg["entities"] if e["id"] == "th-live-1")
                assert live_ent["type_name"] == "T3Thread"
                assert live_ent["parent_id"] == "__buffer_root__"
                assert live_ent["display_state"] == "done"

                # Mark Read via T3 `thread.pin` (`pinnedAt` hijacked as manualReadAt)
                assert (
                    client.post("/api/t3/threads/th-live-1/state", json={"action": "visit"}).status_code
                    == 200
                )
                fwd_read = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd_read["display_state"] == "regular"
                assert fwd_read["unread"] is False

                assert (
                    client.post("/api/t3/threads/th-live-1/state", json={"action": "settle"}).status_code
                    == 200
                )
                fwd = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd["display_state"] == "settled"
                assert fwd["settled"] is True
                assert "parent_id" not in fwd  # placement untouched by T3 sync

                assert (
                    client.post("/api/t3/threads/th-live-1/state", json={"action": "unsettle"}).status_code
                    == 200
                )
                fwd = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd["display_state"] == "regular"

                assert (
                    client.post(
                        "/api/t3/threads/th-live-1/state",
                        json={"action": "snooze"},
                    ).status_code
                    == 200
                )
                fwd = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd["display_state"] == "frozen"
                assert isinstance(fwd["snoozed_until"], str)
                assert int(fwd["snoozed_until"][:4]) >= 2035

                assert (
                    client.post("/api/t3/threads/th-live-1/state", json={"action": "unsnooze"}).status_code
                    == 200
                )
                fwd = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd["display_state"] == "regular"
                assert fwd["snoozed_until"] is None

                assert (
                    client.post("/api/t3/threads/th-live-1/state", json={"action": "mark_unread"}).status_code
                    == 200
                )
                fwd_unread = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd_unread["display_state"] == "done"
                assert fwd_unread["unread"] is True

                # 3. Verify live /ws/t3/chat/{thread_id} projects @misli/chat-ui messages + live deltas + approval clearing + cancel
                with client.websocket_connect("/ws/t3/chat/th-live-1") as chat_ws:
                    chat_snap = _recv_json_timeout(chat_ws)
                    assert chat_snap["type"] == "snapshot"
                    assert len(chat_snap["messages"]) == 2
                    assert chat_snap["messages"][0]["role"] == "user"
                    assert chat_snap["messages"][0]["parts"][0]["text"] == "Wire up attachments"
                    asst_parts = chat_snap["messages"][1]["parts"]
                    assert asst_parts[0]["type"] == "tool-call"
                    assert asst_parts[0]["toolName"] == "run_command"
                    assert asst_parts[0]["result"] == "2 passed"
                    assert asst_parts[1] == {"type": "text", "text": "All wired up."}

                    assert (
                        client.post("/api/t3/threads/th-live-1/prompt", json={"text": "Nice!"}).status_code
                        == 200
                    )
                    fwd_wait = _wait_store_delta(sync_ws, "th-live-1")
                    assert fwd_wait["display_state"] == "waiting"
                    assert fwd_wait["pending_request"]["request_id"] == "perm-1"

                    chat_upd = _recv_json_timeout(chat_ws)
                    assert chat_upd["type"] == "update"
                    assert any(
                        p.get("text") == "Follow-up streamed."
                        for m in chat_upd["messages"]
                        for p in m["parts"]
                    )

                    assert (
                        client.post(
                            "/api/t3/threads/th-live-1/permission",
                            json={"request_id": "perm-1", "approved": True},
                        ).status_code
                        == 200
                    )
                    fwd_cleared = _wait_store_delta(sync_ws, "th-live-1")
                    assert fwd_cleared["pending_request"] is None
                    assert fwd_cleared["display_state"] == "running"

                    assert client.post("/api/t3/threads/th-live-1/cancel").status_code == 200

                # 4. Verify catalog + one-click assign-new-agent picks a Bulgarian name and creates thread without pushing a message
                cat = client.get("/api/t3/catalog").json()
                assert cat["default_project_id"] == "proj-1"
                assert cat["default_model_selection"]["model"] == "gemini-4-neon"
                assert cat["providers"][0]["id"] == "antigravity"

                issue = client.post(
                    "/api/items", json={"title": "Spawned issue", "description": "Do the thing"}
                ).json()
                spawn = client.post(f"/api/items/{issue['id']}/assign-new-agent", json={})
                assert spawn.status_code == 200
                spawn_data = spawn.json()
                assert len(set(BULGARIAN_NAMES)) == 100
                assert spawn_data["title"] in BULGARIAN_NAMES
                assert pick_bulgarian_name(BULGARIAN_NAMES[:-1]) == BULGARIAN_NAMES[-1]
                assert spawn_data["agent"]["id"] == spawn_data["thread_id"]
                assert spawn_data["agent"]["parent_id"] == issue["id"]
                assert spawn_data["agent"]["name"] == spawn_data["title"]
                assert spawn_data["agent"]["t3_project_id"] == "proj-1"
                assert spawn_data["model_selection"]["model"] == "gemini-4-neon"

                # 5. Verify thread rename (explicit title + random Bulgarian name) updates T3 and T3Thread.name in store
                ren = client.post(
                    "/api/t3/threads/th-live-1/rename",
                    json={"title": "Страхил"},
                )
                assert ren.status_code == 200
                assert ren.json()["title"] == "Страхил"
                fwd_renamed = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd_renamed["name"] == "Страхил"

                ren_rand = client.post(
                    "/api/t3/threads/th-live-1/rename",
                    json={"random_name": True},
                )
                assert ren_rand.status_code == 200
                assert ren_rand.json()["title"] in BULGARIAN_NAMES
                fwd_rand = _wait_store_delta(sync_ws, "th-live-1")
                assert fwd_rand["name"] == ren_rand.json()["title"]

                # 6. Verify Ctrl+drag fork: assign fork to a target issue (keeps source assigned, marks pending,
                #    displaces previous target agent to Buffer), fork directly to Buffer, and reject missing target early
                src_issue = client.post("/api/items", json={"title": "Source issue"}).json()
                client.post(
                    f"/api/items/{src_issue['id']}/assign",
                    json={"assignee": "t3-thread://th-live-1"},
                )
                assert (
                    client.post(
                        "/api/t3/threads/th-live-1/fork",
                        json={"target_item_id": "missing-item"},
                    ).status_code
                    == 404
                )

                fork_to_issue = client.post(
                    "/api/t3/threads/th-live-1/fork",
                    json={"target_item_id": issue["id"]},
                )
                assert fork_to_issue.status_code == 200
                fork_data = fork_to_issue.json()
                assert fork_data["source_thread_id"] == "th-live-1"
                assert fork_data["thread_id"] != "th-live-1"
                assert fork_data["title"] == f"{ren_rand.json()['title']} fork"
                assert fork_data["agent"]["parent_id"] == issue["id"]
                assert fork_data["agent"]["pending_dispatch"] is True
                _wait_store_delta(sync_ws, fork_data["thread_id"])

                agents_after_fork = {a["id"]: a for a in client.get("/api/agents").json()}
                # Original agent stays assigned to src_issue; displaced spawn agent moved to Buffer
                assert agents_after_fork["th-live-1"]["parent_id"] == src_issue["id"]
                assert agents_after_fork[spawn_data["thread_id"]]["parent_id"] == "__buffer_root__"

                fork_to_buf = client.post(
                    "/api/t3/threads/th-live-1/fork",
                    json={"add_to_buffer": True},
                )
                assert fork_to_buf.status_code == 200
                fork_buf_data = fork_to_buf.json()
                assert fork_buf_data["agent"]["parent_id"] == "__buffer_root__"
                buf_agent_ids = {a["id"] for a in client.get("/api/tree").json()["buffer_agents"]}
                assert fork_buf_data["thread_id"] in buf_agent_ids
                _wait_store_delta(sync_ws, fork_buf_data["thread_id"])

            cmd_types = [c["type"] for c in fake.commands]
            assert cmd_types == [
                "thread.pin",
                "thread.settle",
                "thread.unsettle",
                "thread.snooze",
                "thread.unsnooze",
                "thread.unpin",
                "message.dispatch",
                "runtime-request.respond",
                "run.interrupt",
                "thread.create",
                "thread.metadata.update",
                "thread.metadata.update",
                "thread.fork",
                "thread.fork",
            ]
            fork_cmds = [c for c in fake.commands if c["type"] == "thread.fork"]
            assert len(fork_cmds) == 2
            assert fork_cmds[0]["sourceThreadId"] == "th-live-1"
            assert fork_cmds[0]["targetThreadId"] == fork_data["thread_id"]
            assert fork_cmds[0]["sourcePoint"] == {"type": "latest_stable"}
            create_cmd = [c for c in fake.commands if c["type"] == "thread.create"][0]
            assert create_cmd["title"] == spawn_data["title"]
            assert create_cmd["projectId"] == "proj-1"
            assert not any(
                c["type"] == "message.dispatch" and c["threadId"] == spawn_data["thread_id"]
                for c in fake.commands
            )
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


def test_entities_to_chat_messages_orders_imported_and_inherited_history_before_local_runs() -> None:
    entities = [
        Run(id="run-local-1", agent="copilot", status="done", created_at="2026-12-20T12:12:35Z"),
        Message(
            id="imp-1",
            run_id="",
            seq=0,
            role="user",
            kind="text",
            text="Imported user",
            created_at="2026-12-11T12:00:00Z",
        ),
        Message(
            id="imp-2",
            run_id="",
            seq=1,
            role="assistant",
            kind="text",
            text="Imported assistant",
            created_at="2026-12-11T12:00:05Z",
        ),
        Message(
            id="parent-1",
            run_id="run-parent-1",
            seq=2,
            role="user",
            kind="text",
            text="Inherited user",
            created_at="2026-12-15T09:00:00Z",
        ),
        Message(
            id="local-1",
            run_id="run-local-1",
            seq=3,
            role="user",
            kind="text",
            text="New user",
            created_at="2026-12-20T12:12:32Z",
        ),
        Message(
            id="local-2",
            run_id="run-local-1",
            seq=4,
            role="assistant",
            kind="text",
            text="New assistant",
            created_at="2026-12-20T12:14:00Z",
        ),
    ]
    projected = entities_to_chat_messages(entities)
    assert [m["parts"][0]["text"] for m in projected] == [
        "Imported user",
        "Imported assistant",
        "Inherited user",
        "New user",
        "New assistant",
    ]



def test_single_assignee_move_displace_and_mcp(tmp_path: Path, monkeypatch: Any) -> None:
    # 1. Seed a Project > Issue A, root Issue B, and a buffered agent
    t3_home = tmp_path / "t3home"
    (t3_home / "userdata").mkdir(parents=True)
    (t3_home / "userdata" / "environment-id").write_text("env-local-1\n", encoding="utf-8")

    bridge = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app = create_app(data_dir=tmp_path / "db", t3_bridge=bridge)
    with TestClient(app) as client:
        proj = client.post("/api/folders", json={"title": "Folder Alpha"}).json()
        a = client.post(
            "/api/items", json={"title": "Issue A", "description": "First issue", "parent_id": proj["id"]}
        ).json()
        b = client.post("/api/items", json={"title": "Issue B"}).json()
        client.post(
            "/api/agents/agent-1/move",
            json={"parent_id": "__buffer_root__", "name": "Agent One"},
        )

        # 2. Assigning Agent One to Issue A moves the T3Thread out of Buffer onto Issue A
        r1 = client.post(
            f"/api/items/{a['id']}/assign",
            json={"assignee": "t3://thread/agent-1", "assignee_title": "Agent One"},
        )
        assert r1.status_code == 200
        assert r1.json()["agent"]["id"] == "agent-1"
        assert r1.json()["agent"]["parent_id"] == a["id"]
        assert r1.json()["agent"]["uri"] == "t3-thread://v2/env-local-1/agent-1"
        assert client.get("/api/tree").json()["buffer_agents"] == []

        # 3. Assigning Agent Two to Issue A displaces Agent One to enclosing Project Alpha's lobby!
        r2 = client.post(
            f"/api/items/{a['id']}/assign",
            json={"assignee": "t3://thread/agent-2", "assignee_title": "Agent Two"},
        )
        assert r2.status_code == 200
        assert r2.json()["agent"]["id"] == "agent-2"
        agents_after_displace = {ag["id"]: ag for ag in client.get("/api/agents").json()}
        assert agents_after_displace["agent-1"]["parent_id"] == proj["id"]
        assert agents_after_displace["agent-2"]["parent_id"] == a["id"]

        # 4. Moving Agent Two to Issue B via MCP clears Issue A automatically (single parent_id)
        mcp_res = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "triage_assign_issue",
                    "arguments": {
                        "item_id": b["id"],
                        "assignee": "t3-thread://v2/env-local-1/agent-2",
                        "assignee_title": "Agent Two",
                    },
                },
            },
        )
        assert mcp_res.status_code == 200
        assert mcp_res.json()["result"]["isError"] is False
        agents_after_mcp = {ag["id"]: ag for ag in client.get("/api/agents").json()}
        assert agents_after_mcp["agent-2"]["parent_id"] == b["id"]
        assert client.get("/api/agents", params={"parent_id": a["id"]}).json() == []

        # 5. Unassigning Issue B with return_to_buffer=True moves Agent Two to Buffer;
        #    parking a second agent in Project Alpha's lobby keeps both agents there (0..N lobby)
        r3 = client.post(
            f"/api/items/{b['id']}/assign",
            json={"assignee": "", "return_to_buffer": True},
        )
        assert r3.status_code == 200
        assert r3.json()["agent"] is None
        buf_agent_ids = {ag["id"] for ag in client.get("/api/tree").json()["buffer_agents"]}
        assert buf_agent_ids == {"agent-2"}

        client.post("/api/agents/agent-3/move", json={"parent_id": proj["id"], "name": "Agent Three"})
        lobby_ids = {ag["id"] for ag in client.get("/api/agents", params={"parent_id": proj["id"]}).json()}
        assert lobby_ids == {"agent-1", "agent-3"}

        # 6. Human assignee ("user:me") may be assigned to multiple issues and is never placed as an Agent
        client.post(f"/api/items/{a['id']}/assign", json={"assignee": "user:me", "assignee_title": "Me"})
        client.post(f"/api/items/{b['id']}/assign", json={"assignee": "user:me", "assignee_title": "Me"})
        items_human = {it["id"]: it for it in client.get("/api/items").json()}
        assert items_human[a["id"]]["human_assignee"] == "user:me"
        assert items_human[b["id"]]["human_assignee"] == "user:me"
        client.post(f"/api/items/{b['id']}/assign", json={"assignee": "", "return_to_buffer": True})
        assert {ag["id"] for ag in client.get("/api/tree").json()["buffer_agents"]} == {"agent-2"}

        # 7. Archived issues keep historical last_assignee_name while live agent is free to reassign
        c = client.post(
            "/api/items",
            json={
                "title": "Archived Issue C",
                "status": "done",
                "archived_at": "2026-11-29T00:00:00Z",
                "last_assignee_name": "Agent One",
            },
        ).json()
        r_reassign = client.post(
            f"/api/items/{a['id']}/assign",
            json={"assignee": "t3-thread://v2/env-local-1/agent-1", "assignee_title": "Agent One"},
        )
        assert r_reassign.status_code == 200
        assert r_reassign.json()["agent"]["parent_id"] == a["id"]
        assert r_reassign.json()["human_assignee"] is None
        items_after_arch = {it["id"]: it for it in client.get("/api/items").json()}
        assert items_after_arch[c["id"]]["last_assignee_name"] == "Agent One"

        # 8. Opening a T3 thread invokes the desktop deep link via CLI/scheme handler
        opened_links: list[str] = []

        def _fake_open(url: str) -> str:
            opened_links.append(url)
            return "t3code"

        import triage_tree_server.endpoints as endpoints_mod

        monkeypatch.setattr(endpoints_mod, "_open_t3_desktop_link", _fake_open)
        # Switch target to T3 and simulate connected T3 bridge so ActiveChatState tracks T3
        from triage_tree_server.model import ACTIVE_CHAT_STATE_ID, USER_SETTINGS_ID, ActiveChatState, UserSettings

        assert client.portal is not None
        client.portal.call(
            app.state.storage.config_store.update_one,
            UserSettings(id=USER_SETTINGS_ID, thread_open_target="t3"),
        )
        client.portal.call(bridge._set_connected, True)
        # Allow coordinator to mount T3 adapter
        deadline = time.monotonic() + 2.0
        while (
            client.get("/api/t3/status").json().get("active_chat", {}).get("target") != "t3"
            and time.monotonic() < deadline
        ):
            time.sleep(0.02)

        open_res = client.post("/api/t3/threads/agent-1/open", json={})
        assert open_res.status_code == 200
        assert open_res.json() == {
            "ok": True,
            "url": "t3code://threads/env-local-1/agent-1",
            "launcher": "t3code",
        }
        assert opened_links == ["t3code://threads/env-local-1/agent-1"]
        status_after_open = client.get("/api/t3/status").json()
        assert status_after_open["active_thread_id"] == "agent-1"
        assert status_after_open["active_chat"] == {
            "target": "t3",
            "thread_id": "agent-1",
            "connected": True,
        }
        active_ent = client.portal.call(
            lambda: app.state.storage.store.find_one(id=ACTIVE_CHAT_STATE_ID)
        )
        assert isinstance(active_ent, ActiveChatState)
        assert active_ent.target == "t3"
        assert active_ent.thread_id == "agent-1"
        assert active_ent.connected is True


def test_active_t3_thread_tracking_snapshot_and_live_switch(tmp_path: Path) -> None:
    from triage_tree_server.model import ACTIVE_CHAT_STATE_ID, USER_SETTINGS_ID, ActiveChatState, UserSettings

    t3_home = tmp_path / "t3home"
    (t3_home / "userdata").mkdir(parents=True)
    (t3_home / "userdata" / "environment-id").write_text("env-local-1\n", encoding="utf-8")

    db_dir = tmp_path / "db"
    db_dir.mkdir(parents=True)
    (db_dir / "settings.json").write_text(
        json.dumps({"id": USER_SETTINGS_ID, "type_name": "UserSettings", "thread_open_target": "t3"}),
        encoding="utf-8",
    )

    bridge = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app = create_app(data_dir=db_dir, t3_bridge=bridge)
    with TestClient(app) as client:
        assert client.portal is not None
        client.portal.call(bridge._set_connected, True)

        # 1. Initial shell snapshot infers the most recently opened/visited thread in ActiveChatState
        client.portal.call(
            bridge._apply_shell_snapshot,
            {
                "threads": [
                    {
                        "id": "th-older",
                        "projectId": "proj-1",
                        "title": "Older Thread",
                        "status": "completed",
                        "lastVisitedAt": "2026-11-29T01:00:00.000Z",
                        "opens": {"openedAt": 1_795_914_000_000, "score": 1, "picks": 1},
                        "updatedAt": "2026-11-29T01:00:00.000Z",
                    },
                    {
                        "id": "th-newest",
                        "projectId": "proj-1",
                        "title": "Newest Thread",
                        "status": "completed",
                        "lastVisitedAt": "2026-11-29T03:00:00.000Z",
                        "opens": {"openedAt": 1_795_921_200_000, "score": 2, "picks": 1},
                        "updatedAt": "2026-11-29T03:00:00.000Z",
                    },
                ],
                "archivedThreads": [],
            },
        )
        assert client.get("/api/t3/status").json()["active_thread_id"] == "th-newest"
        active_ent = client.portal.call(
            lambda: app.state.storage.store.find_one(id=ACTIVE_CHAT_STATE_ID)
        )
        assert isinstance(active_ent, ActiveChatState)
        assert active_ent.target == "t3"
        assert active_ent.thread_id == "th-newest"
        assert active_ent.connected is True

        # 2. Switching back to an older thread in T3 (opens.openedAt updates, even if lastVisitedAt < newest)
        #    atomically transfers ActiveChatState from th-newest to th-older
        client.portal.call(
            bridge._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-older",
                    "projectId": "proj-1",
                    "title": "Older Thread",
                    "status": "completed",
                    "lastVisitedAt": "2026-11-29T01:05:00.000Z",
                    "opens": {"openedAt": 1_795_925_000_000, "score": 2, "picks": 2},
                    "updatedAt": "2026-11-29T01:05:00.000Z",
                },
            },
        )
        assert client.get("/api/t3/status").json()["active_thread_id"] == "th-older"
        active_ent = client.portal.call(
            lambda: app.state.storage.store.find_one(id=ACTIVE_CHAT_STATE_ID)
        )
        assert isinstance(active_ent, ActiveChatState) and active_ent.thread_id == "th-older"

        # 3. A non-visit update (e.g. background completion on th-newest) does not steal ActiveChatState
        client.portal.call(
            bridge._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-newest",
                    "projectId": "proj-1",
                    "title": "Newest Thread",
                    "status": "completed",
                    "lastVisitedAt": "2026-11-29T03:00:00.000Z",
                    "opens": {"openedAt": 1_795_921_200_000, "score": 2, "picks": 1},
                    "latestRunCompletedAt": "2026-11-29T04:00:00.000Z",
                    "updatedAt": "2026-11-29T04:00:00.000Z",
                },
            },
        )
        assert client.get("/api/t3/status").json()["active_thread_id"] == "th-older"
        active_ent = client.portal.call(
            lambda: app.state.storage.store.find_one(id=ACTIVE_CHAT_STATE_ID)
        )
        assert isinstance(active_ent, ActiveChatState) and active_ent.thread_id == "th-older"

        # 4. Self-initiated visit suppression prevents stealing ActiveChatState
        bridge._ignored_visit_until["th-newest"] = time.monotonic() + 5.0
        client.portal.call(
            bridge._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-newest",
                    "projectId": "proj-1",
                    "title": "Newest Thread",
                    "status": "completed",
                    "lastVisitedAt": "2026-11-29T04:00:00.000Z",
                    "opens": {"openedAt": 1_795_921_200_000, "score": 2, "picks": 1},
                    "latestRunCompletedAt": "2026-11-29T04:00:00.000Z",
                    "updatedAt": "2026-11-29T04:00:00.000Z",
                },
            },
        )
        assert client.get("/api/t3/status").json()["active_thread_id"] == "th-older"
        active_ent = client.portal.call(
            lambda: app.state.storage.store.find_one(id=ACTIVE_CHAT_STATE_ID)
        )
        assert isinstance(active_ent, ActiveChatState) and active_ent.thread_id == "th-older"


def test_t3_context_usage_sync_and_live_updates(tmp_path: Path) -> None:
    t3_home = tmp_path / "t3home"
    userdata = t3_home / "userdata"
    userdata.mkdir(parents=True)
    (userdata / "environment-id").write_text("env-local-1\n", encoding="utf-8")

    # Seed a mock T3 statev2.sqlite matching T3's orchestration_v2 projection tables
    state_db = userdata / "statev2.sqlite"
    with sqlite3.connect(state_db) as conn:
        conn.execute(
            """
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                active_provider_thread_id TEXT,
                deleted_at TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE orchestration_v2_projection_provider_threads (
                provider_thread_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                payload_json TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL)",
            ("th-ctx-1", "pt-1"),
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL)",
            ("th-ctx-empty", "pt-empty"),
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)",
            (
                "pt-1",
                "th-ctx-1",
                json.dumps({"contextUsage": {"usedTokens": 108160, "maxTokens": 200000}}),
            ),
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)",
            ("pt-empty", "th-ctx-empty", json.dumps({"contextUsage": None})),
        )
        conn.commit()

    bridge = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app = create_app(data_dir=tmp_path / "db", t3_bridge=bridge)
    with TestClient(app) as client:
        assert client.portal is not None

        # 1. Initial shell snapshot hydrates context usage from T3 statev2.sqlite
        client.portal.call(
            bridge._apply_shell_snapshot,
            {
                "threads": [
                    {
                        "id": "th-ctx-1",
                        "projectId": "proj-1",
                        "title": "Agent With Context",
                        "status": "completed",
                        "updatedAt": "2026-12-03T01:00:00.000Z",
                    },
                    {
                        "id": "th-ctx-empty",
                        "projectId": "proj-1",
                        "title": "Fresh Agent",
                        "status": "idle",
                        "updatedAt": "2026-12-03T01:00:00.000Z",
                    },
                ],
                "archivedThreads": [],
            },
        )
        agents = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents["th-ctx-1"]["context_used_tokens"] == 108160
        assert agents["th-ctx-1"]["context_max_tokens"] == 200000
        assert agents["th-ctx-empty"]["context_used_tokens"] is None
        assert agents["th-ctx-empty"]["context_max_tokens"] is None

        # 2. Shell event refreshes context usage for the updated thread from statev2.sqlite
        with sqlite3.connect(state_db) as conn:
            conn.execute(
                "UPDATE orchestration_v2_projection_provider_threads SET payload_json = ? WHERE provider_thread_id = ?",
                (
                    json.dumps({"contextUsage": {"usedTokens": 164000, "maxTokens": 200000}}),
                    "pt-1",
                ),
            )
            conn.commit()

        client.portal.call(
            bridge._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-ctx-1",
                    "projectId": "proj-1",
                    "title": "Agent With Context",
                    "status": "running",
                    "updatedAt": "2026-12-03T01:05:00.000Z",
                },
            },
        )
        agents = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents["th-ctx-1"]["context_used_tokens"] == 164000
        assert agents["th-ctx-1"]["context_max_tokens"] == 200000

        # 3. Direct contextUsage field on a thread event is honored and preserved on subsequent syncs
        client.portal.call(
            bridge._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-ctx-empty",
                    "projectId": "proj-1",
                    "title": "Fresh Agent",
                    "status": "completed",
                    "contextUsage": {"usedTokens": 42000, "maxTokens": 100000},
                    "updatedAt": "2026-12-03T01:06:00.000Z",
                },
            },
        )
        agents = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents["th-ctx-empty"]["context_used_tokens"] == 42000
        assert agents["th-ctx-empty"]["context_max_tokens"] == 100000


def test_sqlite_schema_drift_never_clobbers_t3_thread_placement(tmp_path: Path) -> None:
    """Persisted T3Thread placements survive both additive model fields and hard deserialization failures."""
    t3_home = tmp_path / "t3home"
    (t3_home / "userdata").mkdir(parents=True)
    (t3_home / "userdata" / "environment-id").write_text("env-local-1\n", encoding="utf-8")

    db_dir = tmp_path / "db"
    db_path = db_dir / "triage_tree.db"

    # 1. Seed a real DB with two placed T3Threads on distinct tasks
    bridge1 = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app1 = create_app(data_dir=db_dir, t3_bridge=bridge1)
    with TestClient(app1) as client:
        task_a = client.post("/api/items", json={"title": "Task A"}).json()
        task_b = client.post("/api/items", json={"title": "Task B"}).json()
        client.post(
            "/api/agents/th-backfill/move",
            json={"parent_id": task_a["id"], "name": "Backfill Agent"},
        )
        client.post(
            "/api/agents/th-corrupt/move",
            json={"parent_id": task_b["id"], "name": "Protected Agent"},
        )

    # 2. Simulate schema drift directly in SQLite:
    #    - th-backfill misses newly-added defaulted fields (additive schema evolution)
    #    - th-corrupt has an unknown/un-deserializable field (hard schema failure)
    with sqlite3.connect(db_path) as conn:
        raw_a = json.loads(
            conn.execute("SELECT data_json FROM entities WHERE id = ?", ("th-backfill",)).fetchone()[0]
        )
        for key in ("context_used_tokens", "context_max_tokens"):
            raw_a.pop(key, None)
        conn.execute(
            "UPDATE entities SET data_json = ? WHERE id = ?",
            (json.dumps(raw_a), "th-backfill"),
        )

        raw_b = json.loads(
            conn.execute("SELECT data_json FROM entities WHERE id = ?", ("th-corrupt",)).fetchone()[0]
        )
        raw_b["unknown_removed_field"] = "keep-my-row"
        corrupt_json_before = json.dumps(raw_b)
        conn.execute(
            "UPDATE entities SET data_json = ? WHERE id = ?",
            (corrupt_json_before, "th-corrupt"),
        )
        conn.commit()

    # 3. Restart the app and replay a full T3 shell snapshot + live event for both threads
    bridge2 = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app2 = create_app(data_dir=db_dir, t3_bridge=bridge2)
    with TestClient(app2) as client:
        assert client.portal is not None
        assert "th-corrupt" in app2.state.storage.persistence.failed_entity_ids

        client.portal.call(
            bridge2._apply_shell_snapshot,
            {
                "threads": [
                    {
                        "id": "th-backfill",
                        "projectId": "proj-1",
                        "title": "Backfill Agent",
                        "status": "running",
                        "updatedAt": "2026-12-03T09:00:00.000Z",
                    },
                    {
                        "id": "th-corrupt",
                        "projectId": "proj-1",
                        "title": "Protected Agent",
                        "status": "running",
                        "updatedAt": "2026-12-03T09:00:00.000Z",
                    },
                ],
                "archivedThreads": [],
            },
        )
        client.portal.call(
            bridge2._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-corrupt",
                    "projectId": "proj-1",
                    "title": "Protected Agent",
                    "status": "completed",
                    "updatedAt": "2026-12-03T09:01:00.000Z",
                },
            },
        )

        # Backfilled thread kept its exact Task A assignment and updated live state;
        # failed-to-load thread was NOT recreated as an unplaced ghost.
        agents = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents["th-backfill"]["parent_id"] == task_a["id"]
        assert agents["th-backfill"]["display_state"] == "running"
        assert "th-corrupt" not in agents

        # Even an explicit store write attempt for the failed ID must not overwrite its SQLite row
        client.post(
            "/api/agents/th-corrupt/move",
            json={"parent_id": "__buffer_root__", "name": "Attempted Clobber"},
        )

    # 4. Raw SQLite row for th-corrupt is still intact on disk with its original Task B parent_id
    with sqlite3.connect(db_path) as conn:
        corrupt_json_after = conn.execute(
            "SELECT data_json FROM entities WHERE id = ?", ("th-corrupt",)
        ).fetchone()[0]
    assert corrupt_json_after == corrupt_json_before
    assert json.loads(corrupt_json_after)["parent_id"] == task_b["id"]


def test_auto_add_new_t3_threads_to_buffer_dismiss_and_legacy_migration(tmp_path: Path) -> None:
    """New active T3 threads auto-land in Buffer, dismissed threads stay hidden across
    updates/restarts until settled/archived, and legacy unplaced rows migrate to Buffer."""
    t3_home = tmp_path / "t3home"
    (t3_home / "userdata").mkdir(parents=True)
    (t3_home / "userdata" / "environment-id").write_text("env-auto-1\n", encoding="utf-8")
    db_dir = tmp_path / "db"

    bridge1 = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app1 = create_app(data_dir=db_dir, t3_bridge=bridge1)
    with TestClient(app1) as client:
        assert client.portal is not None

        # 1. Initial snapshot auto-adds active threads to Buffer (newest first) and ignores
        #    subagents, settled, and archived threads.
        client.portal.call(
            bridge1._apply_shell_snapshot,
            {
                "threads": [
                    {
                        "id": "th-old",
                        "projectId": "proj-1",
                        "title": "Older Thread",
                        "status": "idle",
                        "updatedAt": "2026-12-09T10:00:00.000Z",
                    },
                    {
                        "id": "th-new",
                        "projectId": "proj-1",
                        "title": "Newer Thread",
                        "status": "running",
                        "updatedAt": "2026-12-09T11:00:00.000Z",
                    },
                    {
                        "id": "th-settled",
                        "projectId": "proj-1",
                        "title": "Already Settled",
                        "status": "completed",
                        "settledAt": "2026-12-09T09:00:00.000Z",
                        "updatedAt": "2026-12-09T09:00:00.000Z",
                    },
                    {
                        "id": "thread:delegated-task:sub-99",
                        "projectId": "proj-1",
                        "title": "Subagent",
                        "status": "running",
                        "updatedAt": "2026-12-09T11:30:00.000Z",
                    },
                ],
                "archivedThreads": [
                    {
                        "id": "th-arch",
                        "projectId": "proj-1",
                        "title": "Archived Thread",
                        "status": "completed",
                        "archivedAt": "2026-12-09T08:00:00.000Z",
                        "updatedAt": "2026-12-09T08:00:00.000Z",
                    }
                ],
            },
        )
        buf_agents = client.get("/api/tree").json()["buffer_agents"]
        assert [a["id"] for a in buf_agents] == ["th-new", "th-old"]
        all_agent_ids = {a["id"] for a in client.get("/api/agents").json()}
        assert all_agent_ids == {"th-new", "th-old"}

        # 2. Live thread.updated for a brand-new thread prepends it to the top of Buffer
        client.portal.call(
            bridge1._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-live-fresh",
                    "projectId": "proj-1",
                    "title": "Fresh Live Chat",
                    "status": "running",
                    "updatedAt": "2026-12-09T12:00:00.000Z",
                },
            },
        )
        buf_agents = client.get("/api/tree").json()["buffer_agents"]
        assert [a["id"] for a in buf_agents] == ["th-live-fresh", "th-new", "th-old"]

        # 3. Dismissing th-old moves it to __unplaced_agents__ with dismissed_from_buffer=True
        #    and subsequent updates keep it dismissed (not re-added to Buffer)
        dismiss_res = client.post(
            "/api/agents/th-old/move", json={"parent_id": "__unplaced_agents__"}
        )
        assert dismiss_res.status_code == 200
        assert dismiss_res.json()["parent_id"] == "__unplaced_agents__"
        assert dismiss_res.json()["metadata"].get("dismissed_from_buffer") is True

        client.portal.call(
            bridge1._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-old",
                    "projectId": "proj-1",
                    "title": "Older Thread Updated",
                    "status": "completed",
                    "updatedAt": "2026-12-09T12:05:00.000Z",
                },
            },
        )
        buf_ids = [a["id"] for a in client.get("/api/tree").json()["buffer_agents"]]
        assert buf_ids == ["th-live-fresh", "th-new"]
        agents_map = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents_map["th-old"]["parent_id"] == "__unplaced_agents__"
        assert agents_map["th-old"]["name"] == "Older Thread Updated"

    # 4. Inject a legacy pre-auto-add unplaced row (no dismissed_from_buffer flag) into SQLite
    db_path = db_dir / "triage_tree.db"
    with sqlite3.connect(db_path) as conn:
        raw_existing = json.loads(
            conn.execute("SELECT data_json FROM entities WHERE id = ?", ("th-new",)).fetchone()[0]
        )
        legacy_row = {
            **raw_existing,
            "id": "th-legacy-unplaced",
            "parent_id": "__unplaced_agents__",
            "name": "Legacy Unpulled",
            "metadata": {},
            "updated_at": "2026-12-09T10:30:00.000Z",
        }
        conn.execute(
            "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
            ("th-legacy-unplaced", "T3Thread", json.dumps(legacy_row)),
        )
        conn.commit()

    # 5. Restart: legacy unplaced row is promoted to Buffer, while dismissed th-old stays hidden
    bridge2 = T3BridgeService(t3_home=t3_home, endpoint_finder=lambda: None)
    app2 = create_app(data_dir=db_dir, t3_bridge=bridge2)
    with TestClient(app2) as client:
        assert client.portal is not None
        buf_ids = {a["id"] for a in client.get("/api/tree").json()["buffer_agents"]}
        assert "th-legacy-unplaced" in buf_ids
        assert "th-old" not in buf_ids
        agents_map = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents_map["th-old"]["parent_id"] == "__unplaced_agents__"

        # Settling a dismissed thread cleans it out of the store
        client.portal.call(
            bridge2._apply_shell_event,
            {
                "kind": "thread.updated",
                "thread": {
                    "id": "th-old",
                    "projectId": "proj-1",
                    "title": "Older Thread Updated",
                    "status": "completed",
                    "settledAt": "2026-12-09T12:10:00.000Z",
                    "updatedAt": "2026-12-09T12:10:00.000Z",
                },
            },
        )
        assert "th-old" not in {a["id"] for a in client.get("/api/agents").json()}



