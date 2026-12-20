"""Isolated Fake T3 server and TriageTree server launcher for scripts/smoke.mjs.

Runs completely inside disposable temp directories on ephemeral ports, never
touching ~/triage_tree_data, ~/.t3, ~/.config, or desktop applications.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect

from assistant.agents.t3_connection import T3ServerEndpoint, T3TokenProvider
from triage_tree_server import endpoints as tt_endpoints
from triage_tree_server.server import create_app
from triage_tree_server.t3_bridge import T3BridgeService


def _init_fake_t3_home(t3_home: Path) -> Path:
    userdata = t3_home / "userdata"
    userdata.mkdir(parents=True, exist_ok=True)
    (userdata / "environment-id").write_text("env-smoke-1\n", encoding="utf-8")
    db_path = userdata / "statev2.sqlite"
    if not db_path.exists():
        with sqlite3.connect(db_path) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (
                    thread_id TEXT PRIMARY KEY,
                    active_provider_thread_id TEXT,
                    deleted_at TEXT
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (
                    provider_thread_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL
                )
                """
            )
            conn.commit()
    return db_path


def _set_context_usage(db_path: Path, thread_id: str, used: int | None, max_tokens: int | None) -> None:
    pt_id = f"pt-{thread_id}"
    payload = (
        {"contextUsage": {"usedTokens": used, "maxTokens": max_tokens}}
        if used is not None and max_tokens is not None
        else {"contextUsage": None}
    )
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            """
            INSERT INTO orchestration_v2_projection_threads (thread_id, active_provider_thread_id, deleted_at)
            VALUES (?, ?, NULL)
            ON CONFLICT(thread_id) DO UPDATE SET active_provider_thread_id=excluded.active_provider_thread_id, deleted_at=NULL
            """,
            (thread_id, pt_id),
        )
        conn.execute(
            """
            INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, payload_json)
            VALUES (?, ?, ?)
            ON CONFLICT(provider_thread_id) DO UPDATE SET payload_json=excluded.payload_json
            """,
            (pt_id, thread_id, json.dumps(payload)),
        )
        conn.commit()


class FakeT3SmokeServer:
    """Effect-RPC fake T3 v0.1.12 server for full-stack TriageTree smoke tests."""

    def __init__(self, t3_home: Path) -> None:
        self.t3_home = t3_home
        self.state_db = _init_fake_t3_home(t3_home)
        self.commands: list[dict[str, Any]] = []
        self.shell_sockets: list[tuple[WebSocket, str]] = []
        self.thread_sockets: dict[str, list[tuple[WebSocket, str]]] = {}

        self.threads: dict[str, dict[str, Any]] = {
            "th-smoke-1": {
                "id": "th-smoke-1",
                "projectId": "proj-smoke-1",
                "title": "Alpha Agent",
                "status": "completed",
                "activeRunId": None,
                "latestRunId": "run-1",
                "latestRunCompletedAt": "2026-12-03T10:00:00.000Z",
                "lastVisitedAt": "2026-12-03T09:00:00.000Z",
                "opens": {"openedAt": 1_796_000_000_000, "score": 1, "picks": 1},
                "settledAt": None,
                "archivedAt": None,
                "deletedAt": None,
                "pendingRuntimeRequest": None,
                "updatedAt": "2026-12-03T10:00:00.000Z",
            },
            "th-smoke-2": {
                "id": "th-smoke-2",
                "projectId": "proj-smoke-1",
                "title": "Beta Agent",
                "status": "running",
                "activeRunId": "run-beta-1",
                "latestRunId": "run-beta-1",
                "latestRunCompletedAt": None,
                "lastVisitedAt": None,
                "opens": {"openedAt": 1_795_900_000_000, "score": 1, "picks": 1},
                "settledAt": None,
                "archivedAt": None,
                "deletedAt": None,
                "pendingRuntimeRequest": None,
                "updatedAt": "2026-12-03T10:05:00.000Z",
            },
        }
        self.hidden_subagent: dict[str, Any] = {
            "id": "thread:delegated-task:sub-smoke-1",
            "projectId": "proj-smoke-1",
            "title": "Hidden Subagent",
            "status": "completed",
            "lineage": {"relationshipToParent": "subagent"},
        }
        self.projections: dict[str, dict[str, Any]] = {
            "th-smoke-1": {
                "thread": dict(self.threads["th-smoke-1"]),
                "runs": [
                    {
                        "id": "run-1",
                        "status": "completed",
                        "requestedAt": "2026-12-03T09:59:00.000Z",
                        "startedAt": "2026-12-03T09:59:01.000Z",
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
                            "text": "Investigate smoke fixture",
                            "status": "completed",
                            "startedAt": "2026-12-03T09:59:01.000Z",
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
                            "output": "15 passed",
                            "exitCode": 0,
                            "status": "completed",
                            "startedAt": "2026-12-03T09:59:05.000Z",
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
                            "text": "Smoke fixture looks healthy.",
                            "status": "completed",
                            "startedAt": "2026-12-03T09:59:10.000Z",
                        },
                    },
                ],
                "turnItems": [],
                "messages": [],
                "runtimeRequests": [],
            }
        }
        _set_context_usage(self.state_db, "th-smoke-1", 40_000, 200_000)

    def _projection_for(self, tid: str) -> dict[str, Any]:
        if tid in self.projections:
            proj = self.projections[tid]
            if tid in self.threads:
                proj["thread"] = dict(self.threads[tid])
            return proj
        th = self.threads.get(tid) or {"id": tid, "title": "Thread", "status": "idle"}
        proj = {
            "thread": dict(th),
            "runs": [],
            "visibleTurnItems": [],
            "turnItems": [],
            "messages": [],
            "runtimeRequests": [],
        }
        self.projections[tid] = proj
        return proj

    async def _broadcast_shell_thread(self, thread: dict[str, Any]) -> None:
        payload = json.dumps(
            {
                "_tag": "Chunk",
                "requestId": "",
                "values": [{"kind": "thread.updated", "thread": dict(thread)}],
            }
        )
        dead: list[tuple[WebSocket, str]] = []
        for ws, req_id in list(self.shell_sockets):
            try:
                msg = json.loads(payload)
                msg["requestId"] = req_id
                await ws.send_text(json.dumps(msg))
            except Exception:
                dead.append((ws, req_id))
        for item in dead:
            if item in self.shell_sockets:
                self.shell_sockets.remove(item)

    async def _broadcast_thread_projection(self, tid: str) -> None:
        proj = self._projection_for(tid)
        for ws, req_id in list(self.thread_sockets.get(tid, [])):
            try:
                await ws.send_text(
                    json.dumps(
                        {
                            "_tag": "Chunk",
                            "requestId": req_id,
                            "values": [{"kind": "snapshot", "projection": proj}],
                        }
                    )
                )
            except Exception:
                pass

    async def _handle_command(self, cmd: dict[str, Any]) -> None:
        ctype = cmd.get("type")
        tid = str(cmd.get("threadId") or "")
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())

        if ctype == "thread.create":
            new_tid = str(cmd["threadId"])
            th = {
                "id": new_tid,
                "projectId": cmd.get("projectId") or "proj-smoke-1",
                "title": str(cmd.get("title") or "New Agent"),
                "status": "idle",
                "activeRunId": None,
                "latestRunId": None,
                "latestRunCompletedAt": None,
                "lastVisitedAt": None,
                "settledAt": None,
                "archivedAt": None,
                "deletedAt": None,
                "pendingRuntimeRequest": None,
                "updatedAt": now_iso,
            }
            self.threads[new_tid] = th
            await self._broadcast_shell_thread(th)
            return

        if ctype == "thread.fork":
            src = self.threads.get(str(cmd.get("sourceThreadId") or ""), {})
            target_id = str(cmd["targetThreadId"])
            th = {
                **src,
                "id": target_id,
                "title": str(cmd.get("title") or f"{src.get('title', 'Agent')} fork"),
                "status": "idle",
                "activeRunId": None,
                "latestRunId": None,
                "latestRunCompletedAt": None,
                "lastVisitedAt": None,
                "settledAt": None,
                "archivedAt": None,
                "deletedAt": None,
                "pendingRuntimeRequest": None,
                "updatedAt": now_iso,
            }
            self.threads[target_id] = th
            await self._broadcast_shell_thread(th)
            return

        th = self.threads.get(tid)
        if th is None:
            return

        if ctype == "thread.visit":
            th["lastVisitedAt"] = cmd.get("visitedAt") or now_iso
        elif ctype == "thread.pin":
            if not th.get("pinnedAt"):
                th["pinnedAt"] = now_iso
        elif ctype == "thread.unpin":
            th["pinnedAt"] = None
        elif ctype == "thread.settle":
            th["settledAt"] = now_iso
        elif ctype == "thread.unsettle":
            th["settledAt"] = None
        elif ctype == "thread.snooze":
            th["snoozedUntil"] = cmd.get("snoozedUntil")
        elif ctype == "thread.unsnooze":
            th["snoozedUntil"] = None
        elif ctype == "thread.mark-unread":
            th["lastVisitedAt"] = None
        elif ctype == "thread.archive":
            th["archivedAt"] = now_iso
        elif ctype == "thread.unarchive":
            th["archivedAt"] = None
        elif ctype == "thread.metadata.update":
            if isinstance(cmd.get("title"), str) and cmd["title"].strip():
                th["title"] = cmd["title"].strip()
        elif ctype == "message.dispatch":
            text = str(cmd.get("text") or "")
            run_id = f"run-{len(self.commands)}"
            th["status"] = "completed"
            th["activeRunId"] = None
            th["latestRunId"] = run_id
            th["latestRunCompletedAt"] = now_iso
            th["updatedAt"] = now_iso
            proj = self._projection_for(tid)
            proj["runs"].append(
                {"id": run_id, "status": "completed", "requestedAt": now_iso, "startedAt": now_iso}
            )
            pos = len(proj["visibleTurnItems"])
            proj["visibleTurnItems"].append(
                {
                    "position": pos,
                    "visibility": "local",
                    "sourceItemId": f"ti-u-{pos}",
                    "item": {
                        "id": f"ti-u-{pos}",
                        "runId": run_id,
                        "type": "user_message",
                        "text": text,
                        "status": "completed",
                        "startedAt": now_iso,
                    },
                }
            )
            proj["visibleTurnItems"].append(
                {
                    "position": pos + 1,
                    "visibility": "local",
                    "sourceItemId": f"ti-a-{pos + 1}",
                    "item": {
                        "id": f"ti-a-{pos + 1}",
                        "runId": run_id,
                        "type": "assistant_message",
                        "text": f"Ack: {text[:80]}",
                        "status": "completed",
                        "startedAt": now_iso,
                    },
                }
            )
            await self._broadcast_shell_thread(th)
            await self._broadcast_thread_projection(tid)
            return
        elif ctype == "run.interrupt":
            th["status"] = "interrupted"
            th["activeRunId"] = None

        th["updatedAt"] = now_iso
        await self._broadcast_shell_thread(th)

    def build_app(self) -> FastAPI:
        app = FastAPI()

        @app.get("/__fake_t3__/health")
        async def health() -> dict[str, Any]:
            return {"ok": True, "threads": list(self.threads.keys())}

        @app.get("/__fake_t3__/commands")
        async def list_commands() -> list[dict[str, Any]]:
            return list(self.commands)

        @app.post("/__fake_t3__/thread-update")
        async def update_thread(request: Request) -> dict[str, Any]:
            body = await request.json()
            tid = str(body["id"])
            th = self.threads.get(tid)
            if th is None:
                th = {
                    "id": tid,
                    "projectId": body.get("projectId", "proj-smoke-1"),
                    "title": body.get("title", tid),
                    "status": body.get("status", "idle"),
                    "activeRunId": None,
                    "latestRunId": None,
                    "latestRunCompletedAt": None,
                    "lastVisitedAt": None,
                    "settledAt": None,
                    "archivedAt": None,
                    "deletedAt": None,
                    "pendingRuntimeRequest": None,
                    "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
                }
                self.threads[tid] = th
            th.update(body)
            await self._broadcast_shell_thread(th)
            return dict(th)

        @app.post("/__fake_t3__/context-usage")
        async def set_ctx(request: Request) -> dict[str, Any]:
            body = await request.json()
            _set_context_usage(
                self.state_db,
                str(body["thread_id"]),
                body.get("used_tokens"),
                body.get("max_tokens"),
            )
            return {"ok": True}

        @app.post("/api/auth/websocket-ticket")
        async def ws_ticket() -> dict[str, str]:
            return {"ticket": "smoke-ticket"}

        @app.websocket("/ws")
        async def ws_rpc(ws: WebSocket) -> None:
            await ws.accept()
            try:
                while True:
                    msg = json.loads(await ws.receive_text())
                    if msg.get("_tag") != "Request":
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
                                                        "id": "proj-smoke-1",
                                                        "title": "misli",
                                                        "workspaceRoot": "/tmp/smoke-misli",
                                                        "defaultModelSelection": {
                                                            "instanceId": "antigravity",
                                                            "model": "gemini-4-neon",
                                                        },
                                                    }
                                                ],
                                                "threads": [
                                                    *(dict(t) for t in self.threads.values()),
                                                    dict(self.hidden_subagent),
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
                                        {"kind": "snapshot", "projection": self._projection_for(tid)}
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


@dataclass
class _StubViiOpenResult:
    thread_id: str
    session_id: str
    found: bool = True
    popped_out: bool = True


def run_server(
    *,
    port: int,
    data_dir: Path,
    t3_port: int,
    t3_home: Path,
    opens_log: Path | None,
) -> None:
    def _record_open(kind: str, payload: dict[str, Any]) -> None:
        if opens_log is None:
            return
        opens_log.parent.mkdir(parents=True, exist_ok=True)
        with opens_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"kind": kind, **payload}) + "\n")

    # Prevent desktop launches from touching real Qt/T3/Vii desktop apps during smoke runs.
    def _stub_open_t3(deep_link: str) -> str:
        _record_open("t3-desktop", {"url": deep_link})
        return "smoke-stub"

    def _stub_open_vii(thread_id: str) -> _StubViiOpenResult:
        session_id = thread_id if ":" in thread_id else f"t3:{thread_id}"
        _record_open("chat-window", {"thread_id": thread_id, "session_id": session_id})
        return _StubViiOpenResult(thread_id=thread_id, session_id=session_id)

    tt_endpoints._open_t3_desktop_link = _stub_open_t3  # type: ignore[assignment]
    tt_endpoints.open_thread_in_vii = _stub_open_vii  # type: ignore[assignment]

    endpoint = T3ServerEndpoint(
        origin=f"http://127.0.0.1:{t3_port}",
        ws_origin=f"ws://127.0.0.1:{t3_port}",
        pid=1,
        server_version="0.1.12",
    )
    bridge = T3BridgeService(
        t3_home=t3_home,
        token_provider=T3TokenProvider(
            token="smoke-token",
            cache_path=t3_home / "token-cache.json",
            t3_home=t3_home,
        ),
        endpoint_finder=lambda: endpoint,
        retry_delay=0.2,
        context_poll_interval=0.4,
    )
    from triage_tree_server.chat_targets import (
        ActiveChatSnapshot,
        T3ChatStateAdapter,
    )

    class _StubViiChatAdapter:
        target_id = "vii"

        def __init__(self) -> None:
            self._tid: str | None = None
            self._cb: Any | None = None

        def snapshot(self) -> ActiveChatSnapshot:
            return ActiveChatSnapshot(
                target=self.target_id, thread_id=self._tid, connected=True
            )

        async def start(self, on_change: Any) -> None:
            self._cb = on_change
            on_change(self.snapshot())

        async def stop(self) -> None:
            self._cb = None

        def notify_opened(self, thread_id: str) -> None:
            self._tid = (thread_id or "").strip() or None
            if self._cb is not None:
                self._cb(self.snapshot())

    app = create_app(
        data_dir=data_dir,
        t3_bridge=bridge,
        chat_adapters={
            "t3": T3ChatStateAdapter(bridge),
            "vii": _StubViiChatAdapter(),
        },
    )
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


def main() -> None:
    parser = argparse.ArgumentParser(description="TriageTree smoke test harness")
    parser.add_argument("--role", choices=("t3", "server"), required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--t3-home", type=Path, required=True)
    parser.add_argument("--t3-port", type=int, default=0)
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument("--opens-log", type=Path, default=None)
    args = parser.parse_args()

    if args.role == "t3":
        fake = FakeT3SmokeServer(args.t3_home)
        uvicorn.run(fake.build_app(), host="127.0.0.1", port=args.port, log_level="warning")
    else:
        assert args.data_dir is not None and args.t3_port > 0
        run_server(
            port=args.port,
            data_dir=args.data_dir,
            t3_port=args.t3_port,
            t3_home=args.t3_home,
            opens_log=args.opens_log,
        )


if __name__ == "__main__":
    main()
