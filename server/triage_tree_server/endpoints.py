"""FastAPI router assembler for WebSocket store sync, MCP, and REST APIs."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, WebSocket

from triage_tree_server.chat_window import open_or_launch_chat_window
from triage_tree_server.file_picker import pick_local_file
from triage_tree_server.routes.common import (
    IMAGE_EXT_MIME as _IMAGE_EXT_MIME,
    LOCAL_HOST_RE as _LOCAL_HOST_RE,
    LOCAL_ORIGIN_RE as _LOCAL_ORIGIN_RE,
    LOOPBACK_CLIENT_HOSTS as _LOOPBACK_CLIENT_HOSTS,
    MAX_IMAGE_BLOB_BYTES as _MAX_IMAGE_BLOB_BYTES,
    is_allowed_local_headers as _is_allowed_local_headers,
    is_local_ws as _is_local_ws,
    open_t3_desktop_link as _open_t3_desktop_link,
    require_local_http as _require_local_http,
    serialize_suggestion as _serialize_suggestion,
    sniff_image_format as _sniff_image_format,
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
from triage_tree_server.routes.worktree_routes import build_worktree_router
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService
from triage_tree_server.worktree_lock import WorktreeLockService
from triage_tree_server.worktree_service import WorktreeService

log = logging.getLogger(__name__)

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
    "_IMAGE_EXT_MIME",
    "_LOCAL_HOST_RE",
    "_LOCAL_ORIGIN_RE",
    "_LOOPBACK_CLIENT_HOSTS",
    "_MAX_IMAGE_BLOB_BYTES",
    "_is_allowed_local_headers",
    "_is_local_ws",
    "_open_t3_desktop_link",
    "_require_local_http",
    "_serialize_suggestion",
    "_sniff_image_format",
    "build_router",
    "open_or_launch_chat_window",
    "pick_local_file",
]


def build_router(
    storage: StorageService,
    t3_bridge: T3BridgeService | None = None,
    worktree_service: WorktreeService | None = None,
    worktree_lock: WorktreeLockService | None = None,
) -> APIRouter:
    router = APIRouter()
    wt_service = worktree_service or WorktreeService(storage.store)
    wt_lock = worktree_lock or WorktreeLockService(storage, wt_service, t3_bridge=t3_bridge)

    router.include_router(build_tree_router(storage, t3_bridge=t3_bridge))
    router.include_router(
        build_t3_router(
            storage,
            t3_bridge=t3_bridge,
            open_desktop_link_fn=lambda deep_link: _open_t3_desktop_link(deep_link),
            open_chat_window_fn=lambda *args, **kwargs: open_or_launch_chat_window(
                *args, **kwargs
            ),
            pick_local_file_fn=lambda **kwargs: pick_local_file(**kwargs),
        )
    )
    router.include_router(build_worktree_router(wt_service, wt_lock))

    @router.websocket("/store/ws")
    async def store_ws(websocket: WebSocket) -> None:
        if not _is_local_ws(websocket):
            await websocket.close(code=1008, reason="Only loopback clients are allowed.")
            return
        try:
            await storage.ws_sync_endpoint.serve(websocket)
        finally:
            log.info("WebSocket connection closed")

    @router.websocket("/config/store/ws")
    async def config_store_ws(websocket: WebSocket) -> None:
        if not _is_local_ws(websocket):
            await websocket.close(code=1008, reason="Only loopback clients are allowed.")
            return
        try:
            await storage.config_ws_sync_endpoint.serve(websocket)
        finally:
            log.info("Config WebSocket connection closed")

    return router
