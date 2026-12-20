"""T3 Code bridge, standalone chat WebSocket, and local document routes."""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from contextlib import suppress
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from sivkit.libs.model import dump_to_dict

from triage_tree_server.chat_targets import ActiveChatCoordinator
from triage_tree_server.vii_client import ViiOpenError
from triage_tree_server.model import BUFFER_ROOT_ID, Agent, Folder, Note, TaskItem
from triage_tree_server.routes.common import (
    is_local_ws,
    require_local_http,
    require_t3_bridge,
    translate_store_errors,
    translate_t3_errors,
)
from triage_tree_server.routes.schemas import (
    DeleteLocalDocRequest,
    OpenLocalDocRequest,
    PickLocalDocRequest,
    T3ForkThreadRequest,
    T3OpenThreadRequest,
    T3PermissionRequest,
    T3PromptRequest,
    T3ThreadRenameRequest,
    T3ThreadStateActionRequest,
)
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService
from triage_tree_server.t3_uri import (
    T3ThreadRef,
    read_local_t3_environment_id,
    to_canonical_file_uri,
)
from triage_tree_server.vscode_bridge import default_picker_dir, delete_local_doc, open_local_doc
from triage_tree_server.worktree_lock import default_dispatch_kind_for_item, format_dispatch_prompt

log = logging.getLogger(__name__)


def build_t3_router(
    storage: StorageService,
    t3_bridge: T3BridgeService | None,
    *,
    active_chat: ActiveChatCoordinator | None = None,
    open_desktop_link_fn: Callable[[str], str],
    open_vii_chat_fn: Callable[..., Any],
    pick_local_file_fn: Callable[..., Awaitable[str | None]],
) -> APIRouter:
    router = APIRouter()
    picker_lock = asyncio.Lock()

    @router.get("/api/t3/status", dependencies=[Depends(require_local_http)])
    async def t3_status() -> dict[str, Any]:
        if t3_bridge is None:
            payload: dict[str, Any] = {
                "connected": False,
                "environment_id": None,
                "active_thread_id": None,
                "catalog": {
                    "projects": [],
                    "providers": [],
                    "default_project_id": None,
                    "default_model_selection": None,
                },
            }
        else:
            payload = t3_bridge.get_snapshot()
        if active_chat is not None:
            snap = active_chat.get_snapshot()
            payload["active_chat"] = {
                "target": snap.target,
                "thread_id": snap.thread_id,
                "connected": snap.connected,
            }
            payload["active_thread_id"] = snap.thread_id if snap.connected else None
        return payload

    @router.get("/api/t3/catalog", dependencies=[Depends(require_local_http)])
    async def t3_catalog() -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        return bridge.get_catalog()

    @router.post("/api/t3/threads/{thread_id}/state", dependencies=[Depends(require_local_http)])
    async def t3_thread_state(
        thread_id: str, req: T3ThreadStateActionRequest
    ) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        with translate_t3_errors():
            return await bridge.update_thread_state(
                thread_id, req.action, snoozed_until=req.snoozed_until
            )

    @router.post("/api/t3/threads/{thread_id}/rename", dependencies=[Depends(require_local_http)])
    async def t3_thread_rename(
        thread_id: str, req: T3ThreadRenameRequest
    ) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        with translate_t3_errors():
            res = await bridge.rename_thread(
                thread_id, req.title, random_name=req.random_name
            )

        new_title = str(res["title"])
        local_env = bridge.environment_id
        existing_agent = storage.store.find_one(id=thread_id)
        if isinstance(existing_agent, Agent):
            storage.move_agent(
                existing_agent.id,
                existing_agent.parent_id,
                name=new_title,
                local_environment_id=local_env,
            )
        for note in storage.list_notes(
            url=f"t3-thread://{thread_id}", local_environment_id=local_env
        ):
            storage.update_note(note.id, text=new_title, local_environment_id=local_env)

        return res

    @router.post("/api/t3/threads/{thread_id}/fork", dependencies=[Depends(require_local_http)])
    async def t3_thread_fork(
        thread_id: str, req: T3ForkThreadRequest | None = None
    ) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        body = req or T3ForkThreadRequest()
        target_item_id = (body.target_item_id or "").strip() or None
        if target_item_id is not None:
            existing = storage.store.find_one(id=target_item_id)
            if not isinstance(existing, (TaskItem, Folder, Note)):
                raise HTTPException(
                    status_code=404, detail=f"TreeNode {target_item_id!r} not found"
                )
        with translate_t3_errors():
            forked = await bridge.fork_thread(thread_id, title=body.title)

        result: dict[str, Any] = dict(forked)
        if target_item_id is not None:
            with translate_store_errors():
                item = storage.assign_item(
                    target_item_id,
                    forked["uri"],
                    assignee_title=forked["title"],
                    t3_project_id=forked.get("project_id"),
                    pending=not body.notify,
                    local_environment_id=bridge.environment_id,
                )
            if body.notify and isinstance(item, TaskItem):
                with suppress(Exception):
                    await bridge.send_prompt(
                        forked["thread_id"],
                        format_dispatch_prompt(
                            storage, item, default_dispatch_kind_for_item(item) or "next-step"
                        ),
                    )
            result["item"] = dump_to_dict(item)
            agent_ent = storage.store.find_one(id=forked["thread_id"])
            if isinstance(agent_ent, Agent):
                result["agent"] = storage.serialize_agent(agent_ent)
        elif body.add_to_buffer:
            agent = storage.move_agent(
                forked["thread_id"],
                BUFFER_ROOT_ID,
                name=forked["title"],
                t3_project_id=forked.get("project_id"),
                pending_dispatch=False,
                prepend=True,
                local_environment_id=bridge.environment_id,
            )
            result["agent"] = storage.serialize_agent(agent)

        return result

    @router.post("/api/t3/threads/{thread_id}/prompt", dependencies=[Depends(require_local_http)])
    async def t3_thread_prompt(thread_id: str, req: T3PromptRequest) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        with translate_t3_errors():
            cmd_id = await bridge.send_prompt(thread_id, req.text)
            return {"ok": True, "command_id": cmd_id}

    @router.post("/api/t3/threads/{thread_id}/cancel", dependencies=[Depends(require_local_http)])
    async def t3_thread_cancel(thread_id: str) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        with translate_t3_errors():
            await bridge.cancel_turn(thread_id)
            return {"ok": True}

    @router.post("/api/t3/threads/{thread_id}/permission", dependencies=[Depends(require_local_http)])
    async def t3_thread_permission(
        thread_id: str, req: T3PermissionRequest
    ) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        with translate_t3_errors():
            await bridge.resolve_permission(
                thread_id, req.request_id, req.approved, req.note
            )
            return {"ok": True}

    @router.post("/api/t3/threads/{thread_id}/open", dependencies=[Depends(require_local_http)])
    async def t3_thread_open(
        thread_id: str, req: T3OpenThreadRequest | None = None
    ) -> dict[str, Any]:
        tid = (thread_id or "").strip()
        if not tid:
            raise HTTPException(status_code=400, detail="thread_id is required")
        env_id = (
            ((req.environment_id or "").strip() if req is not None else "")
            or (t3_bridge.environment_id if t3_bridge is not None else None)
            or read_local_t3_environment_id()
        )
        if not env_id:
            raise HTTPException(status_code=400, detail="Unknown T3 environment ID")
        deep_link = T3ThreadRef(thread_id=tid, environment_id=env_id).desktop_url
        assert deep_link is not None
        try:
            launcher = open_desktop_link_fn(deep_link)
        except Exception as err:
            raise HTTPException(status_code=500, detail=str(err))
        if active_chat is not None:
            active_chat.notify_opened("t3", tid)
        elif t3_bridge is not None:
            t3_bridge.set_active_thread(tid)
        return {"ok": True, "url": deep_link, "launcher": launcher}

    @router.post("/api/t3/threads/{thread_id}/open-chat", dependencies=[Depends(require_local_http)])
    async def t3_thread_open_chat(thread_id: str) -> dict[str, Any]:
        tid = (thread_id or "").strip()
        if not tid:
            raise HTTPException(status_code=400, detail="thread_id is required")

        try:
            result = await asyncio.to_thread(open_vii_chat_fn, tid)
        except ViiOpenError as err:
            log.error("Failed to open thread %s in Vii: %s", tid, err)
            raise HTTPException(status_code=err.status_code, detail=str(err))
        if active_chat is not None:
            active_chat.notify_opened("vii", tid)
        return {
            "ok": True,
            "action": "opened-in-vii",
            "thread_id": result.thread_id,
            "session_id": result.session_id,
            "found": result.found,
            "popped_out": result.popped_out,
        }

    # --- Local plan & Guided Review document endpoints -------------------

    @router.post("/api/docs/open", dependencies=[Depends(require_local_http)])
    async def docs_open(req: OpenLocalDocRequest) -> dict[str, Any]:
        try:
            return await open_local_doc(req.uri, mode=req.mode)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except FileNotFoundError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except RuntimeError as err:
            raise HTTPException(status_code=500, detail=str(err))

    @router.post("/api/docs/delete", dependencies=[Depends(require_local_http)])
    async def docs_delete(req: DeleteLocalDocRequest) -> dict[str, Any]:
        try:
            return delete_local_doc(req.uri)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except FileNotFoundError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except OSError as err:
            raise HTTPException(status_code=500, detail=str(err))

    @router.post("/api/docs/pick", dependencies=[Depends(require_local_http)])
    async def docs_pick(
        request: Request, req: PickLocalDocRequest | None = None
    ) -> dict[str, Any]:
        if picker_lock.locked():
            raise HTTPException(status_code=409, detail="A file picker dialog is already open")
        start_dir = default_picker_dir()
        if req is not None and req.start_dir:
            cand = Path(req.start_dir).expanduser()
            if cand.is_dir():
                start_dir = cand
        async with picker_lock:
            pick_task = asyncio.create_task(pick_local_file_fn(start_dir=start_dir))

            async def _watch_disconnect() -> None:
                while not pick_task.done():
                    if await request.is_disconnected():
                        pick_task.cancel()
                        return
                    await asyncio.sleep(0.25)

            watcher_task = asyncio.create_task(_watch_disconnect())
            try:
                chosen = await pick_task
            except asyncio.CancelledError:
                return {"cancelled": True, "path": None, "uri": None}
            except TimeoutError as err:
                raise HTTPException(status_code=504, detail=str(err))
            except Exception as err:  # noqa: BLE001
                raise HTTPException(status_code=500, detail=str(err))
            finally:
                watcher_task.cancel()
                with suppress(asyncio.CancelledError):
                    await watcher_task
        if not chosen:
            return {"cancelled": True, "path": None, "uri": None}
        return {
            "cancelled": False,
            "path": chosen,
            "uri": to_canonical_file_uri(chosen),
        }

    # --- Live T3 chat WebSocket ------------------------------------------

    @router.websocket("/ws/t3/chat/{thread_id}")
    async def t3_chat_ws(websocket: WebSocket, thread_id: str) -> None:
        if not is_local_ws(websocket):
            await websocket.close(code=1008, reason="Forbidden origin or host")
            return
        await websocket.accept()
        if t3_bridge is None or not t3_bridge.connected:
            await websocket.send_json(
                {
                    "type": "error",
                    "thread_id": thread_id,
                    "message": "Not connected to local T3 Code server",
                }
            )
            await websocket.close(code=4453, reason="T3 bridge unavailable")
            return

        try:
            async with t3_bridge.open_chat_stream(thread_id) as queue:
                async def _sender() -> None:
                    while True:
                        frame = await queue.get()
                        await websocket.send_json(frame)
                        if frame.get("type") == "closed":
                            return

                async def _receiver() -> None:
                    with suppress(WebSocketDisconnect):
                        while True:
                            await websocket.receive_text()

                send_task = asyncio.create_task(_sender())
                recv_task = asyncio.create_task(_receiver())
                try:
                    done, pending = await asyncio.wait(
                        {send_task, recv_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for t in pending:
                        t.cancel()
                        with suppress(asyncio.CancelledError, Exception):
                            await t
                    for t in done:
                        with suppress(WebSocketDisconnect, asyncio.CancelledError, Exception):
                            t.result()
                finally:
                    for t in (send_task, recv_task):
                        if not t.done():
                            t.cancel()
        except WebSocketDisconnect:
            pass
        except Exception as err:  # noqa: BLE001
            log.debug("T3 chat WS ended for %s: %s", thread_id, err)
            with suppress(Exception):
                await websocket.send_json(
                    {"type": "error", "thread_id": thread_id, "message": str(err)}
                )
                await websocket.close(code=4500, reason="T3 chat stream failed")

    return router
