"""FastAPI router assembler for WebSocket store sync, MCP, and REST APIs."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, WebSocket

from triage_tree_server.chat_targets import ActiveChatCoordinator
from triage_tree_server.file_picker import pick_local_file
from triage_tree_server.vii_client import open_thread_in_vii
from triage_tree_server.routes.common import (
    is_local_ws,
    open_t3_desktop_link as _open_t3_desktop_link,
    require_local_http as _require_local_http,
)
from triage_tree_server.routes.schemas import (
    AssignItemRequest,
    AssignNewAgentRequest,
    BindIssueWorktreeRequest,
    CreateBufferNoteRequest,
    CreateFolderRequest,
    CreateItemRequest,
    CreateNoteRequest,
    CreateSuggestionRequest,
    CreateWorktreeRequest,
    DeleteLocalDocRequest,
    DispatchIssueRequest,
    ImportPrototypeRequest,
    MoveAgentRequest,
    OpenLocalDocRequest,
    PickLocalDocRequest,
    ReorderQueueRequest,
    SetItemStatusRequest,
    SetProjectWorkspaceRequest,
    T3ForkThreadRequest,
    T3OpenThreadRequest,
    T3PermissionRequest,
    T3PromptRequest,
    T3ThreadRenameRequest,
    T3ThreadStateActionRequest,
    UpdateNoteRequest,
    UpdateSuggestionRequest,
)
from triage_tree_server.routes.t3_routes import build_t3_router
from triage_tree_server.routes.tree_routes import build_tree_router
from triage_tree_server.routes.update_routes import build_update_router
from triage_tree_server.routes.worktree_routes import build_worktree_router
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService
from triage_tree_server.worktree_lock import WorktreeLockService
from triage_tree_server.worktree_service import WorktreeService
from sivkit.updater import UpdateClient

log = logging.getLogger(__name__)

# Note: `_open_t3_desktop_link`, `open_thread_in_vii`, and `pick_local_file`
# are late-bound via lambdas in `build_router` so unit tests can monkeypatch them on
# `triage_tree_server.endpoints`. `_require_local_http` is re-exported for direct test calls.
__all__ = [
    "AssignItemRequest",
    "AssignNewAgentRequest",
    "BindIssueWorktreeRequest",
    "CreateBufferNoteRequest",
    "CreateFolderRequest",
    "CreateItemRequest",
    "CreateNoteRequest",
    "CreateSuggestionRequest",
    "CreateWorktreeRequest",
    "DeleteLocalDocRequest",
    "DispatchIssueRequest",
    "ImportPrototypeRequest",
    "MoveAgentRequest",
    "OpenLocalDocRequest",
    "PickLocalDocRequest",
    "ReorderQueueRequest",
    "SetItemStatusRequest",
    "SetProjectWorkspaceRequest",
    "T3ForkThreadRequest",
    "T3OpenThreadRequest",
    "T3PermissionRequest",
    "T3PromptRequest",
    "T3ThreadRenameRequest",
    "T3ThreadStateActionRequest",
    "UpdateNoteRequest",
    "UpdateSuggestionRequest",
    "_open_t3_desktop_link",
    "_require_local_http",
    "build_router",
    "open_thread_in_vii",
    "pick_local_file",
]


def build_router(
    storage: StorageService,
    t3_bridge: T3BridgeService | None = None,
    worktree_service: WorktreeService | None = None,
    worktree_lock: WorktreeLockService | None = None,
    active_chat: ActiveChatCoordinator | None = None,
    update_client: UpdateClient | None = None,
) -> APIRouter:
    router = APIRouter()
    wt_service = worktree_service or WorktreeService(storage.store)
    wt_lock = worktree_lock or WorktreeLockService(storage, wt_service, t3_bridge=t3_bridge)

    router.include_router(build_tree_router(storage, t3_bridge=t3_bridge))
    router.include_router(
        build_t3_router(
            storage,
            t3_bridge=t3_bridge,
            active_chat=active_chat,
            open_desktop_link_fn=lambda deep_link: _open_t3_desktop_link(deep_link),
            open_vii_chat_fn=lambda *args, **kwargs: open_thread_in_vii(
                *args, **kwargs
            ),
            pick_local_file_fn=lambda **kwargs: pick_local_file(**kwargs),
        )
    )
    router.include_router(build_worktree_router(wt_service, wt_lock))
    router.include_router(build_update_router(update_client))

    @router.websocket("/store/ws")
    async def store_ws(websocket: WebSocket) -> None:
        if not is_local_ws(websocket):
            await websocket.close(code=1008, reason="Only loopback clients are allowed.")
            return
        try:
            await storage.ws_sync_endpoint.serve(websocket)
        finally:
            log.info("WebSocket connection closed")

    @router.websocket("/config/store/ws")
    async def config_store_ws(websocket: WebSocket) -> None:
        if not is_local_ws(websocket):
            await websocket.close(code=1008, reason="Only loopback clients are allowed.")
            return
        try:
            await storage.config_ws_sync_endpoint.serve(websocket)
        finally:
            log.info("Config WebSocket connection closed")

    return router
