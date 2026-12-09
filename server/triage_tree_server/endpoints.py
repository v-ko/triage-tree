"""FastAPI router for WebSocket store sync, URI file endpoint, MCP, and REST API."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import subprocess
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from sivkit.libs.model import dump_to_dict
from sivkit.storage.blob_store import UnsafePath

from triage_tree_server.chat_window import (
    ChatWindowLaunchError,
    open_or_launch_chat_window,
)
from triage_tree_server.file_picker import pick_local_file
from triage_tree_server.mcp_server import handle_rpc
from triage_tree_server.model import (
    BUFFER_ROOT_ID,
    TREE_ROOT_ID,
    Agent,
    Folder,
    Note,
    Suggestion,
    T3Thread,
    TaskItem,
)
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService, T3RpcError
from triage_tree_server.t3_uri import (
    T3ThreadRef,
    parse_t3_thread_uri,
    read_local_t3_environment_id,
    to_canonical_file_uri,
)
from triage_tree_server.vscode_bridge import default_picker_dir, delete_local_doc, open_local_doc
from triage_tree_server.worktree_lock import (
    WorktreeLockService,
    default_dispatch_kind_for_item,
    format_dispatch_prompt,
)
from triage_tree_server.worktree_service import WorktreeService

log = logging.getLogger(__name__)
_LOCAL_HOST_RE = re.compile(r"^(?:127\.0\.0\.1|localhost|\[::1\]|testserver)(?::\d+)?$", re.IGNORECASE)
_LOCAL_ORIGIN_RE = re.compile(r"^https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$", re.IGNORECASE)
_LOOPBACK_CLIENT_HOSTS = {"127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost", "testclient"}
_MAX_IMAGE_BLOB_BYTES = 15 * 1024 * 1024
_IMAGE_EXT_MIME: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}


def _sniff_image_format(data: bytes) -> tuple[str, str] | None:
    """Return canonical (extension, mime_type) from image magic bytes, or None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return (".png", "image/png")
    if data.startswith(b"\xff\xd8\xff"):
        return (".jpg", "image/jpeg")
    if data.startswith((b"GIF87a", b"GIF89a")):
        return (".gif", "image/gif")
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return (".webp", "image/webp")
    return None


def _is_allowed_local_headers(headers: Any) -> bool:
    host = headers.get("host")
    if host is not None and not _LOCAL_HOST_RE.match(host):
        return False
    origin = headers.get("origin")
    if origin is not None and not _LOCAL_ORIGIN_RE.match(origin):
        return False
    return True


def _require_local_http(request: Request) -> None:
    client_host = request.client.host if request.client is not None else None
    if client_host is not None and client_host.lower() not in _LOOPBACK_CLIENT_HOSTS:
        raise HTTPException(
            status_code=403,
            detail="Only loopback clients are allowed.",
        )
    if not _is_allowed_local_headers(request.headers):
        raise HTTPException(
            status_code=403,
            detail="Only loopback Host and Origin headers are allowed.",
        )


class CreateFolderRequest(BaseModel):
    title: str
    description: str = ""
    parent_id: str | None = None
    is_project: bool = False
    is_periodic: bool = False
    period: str | None = None
    period_days: str | None = None
    period_anchor: str | None = None
    period_leeway: str | None = None
    next_due: str | None = None
    done: bool = False
    importance: float | None = None
    frozen: bool = False
    leeway_until: str | None = None
    leeway_since: str | None = None
    frozen_until: str | None = None
    frozen_since: str | None = None
    depends_on: list[str] = Field(default_factory=list)
    t3_project_id: str | None = None
    background: dict[str, Any] | None = None
    private: bool = False
    metadata: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = False


class CreateItemRequest(BaseModel):
    title: str
    description: str = ""
    notes: str = ""
    parent_id: str | None = None
    status: str = ""
    importance: float | None = None
    tomatoes: int = 0
    frozen: bool = False
    leeway_until: str | None = None
    leeway_since: str | None = None
    frozen_until: str | None = None
    frozen_since: str | None = None
    depends_on: list[str] = Field(default_factory=list)
    human_assignee: str | None = None
    last_assignee_name: str | None = None
    private: bool = False
    archived_at: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = True


class MoveAgentRequest(BaseModel):
    parent_id: str
    name: str | None = None
    pending_dispatch: bool | None = None
    prepend: bool = False


class AssignItemRequest(BaseModel):
    assignee: str | None = None
    assignee_title: str = ""
    destination: str | None = None
    return_to_buffer: bool = False
    notify: bool = False


class SetItemStatusRequest(BaseModel):
    status: str


class AssignNewAgentRequest(BaseModel):
    project_id: str | None = None
    title: str | None = None
    model_selection: dict[str, Any] | None = None
    worktree_path: str | None = None
    branch: str | None = None
    notify: bool = False


class CreateBufferNoteRequest(BaseModel):
    text: str = ""
    title: str = ""
    notes: str = ""
    url: str = ""
    uri: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)
    style: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = True


class CreateSuggestionRequest(BaseModel):
    id: str | None = None
    note: str = ""
    delta: dict[str, Any] | None = None
    tree_items: list[dict[str, Any]] | None = None
    tree_ops: list[dict[str, Any]] | None = None
    prepend: bool = False


class UpdateSuggestionRequest(BaseModel):
    note: str | None = None
    rank: float | None = None
    delta: dict[str, Any] | None = None
    tree_items: list[dict[str, Any]] | None = None
    tree_ops: list[dict[str, Any]] | None = None


class ImportPrototypeRequest(BaseModel):
    nodes: list[dict[str, Any]] = Field(default_factory=list)
    buffer: list[dict[str, Any]] = Field(default_factory=list)
    replace: bool = False


class CreateNoteRequest(BaseModel):
    parent_id: str | None = None
    text: str = ""
    title: str = ""
    notes: str = ""
    url: str = ""
    uri: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)
    style: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = False


class UpdateNoteRequest(BaseModel):
    parent_id: str | None = None
    text: str | None = None
    title: str | None = None
    url: str | None = None
    uri: str | None = None
    metadata: dict[str, Any] | None = None
    style: dict[str, Any] | None = None
    rank: float | None = None


class T3ThreadStateActionRequest(BaseModel):
    action: str
    snoozed_until: str | None = None


class T3ThreadRenameRequest(BaseModel):
    title: str = ""
    random_name: bool = False


class T3ForkThreadRequest(BaseModel):
    title: str | None = None
    target_item_id: str | None = None
    add_to_buffer: bool = False
    notify: bool = False


class T3PromptRequest(BaseModel):
    text: str


class T3PermissionRequest(BaseModel):
    request_id: str
    approved: bool
    note: str = ""


class T3OpenThreadRequest(BaseModel):
    environment_id: str | None = None


class OpenLocalDocRequest(BaseModel):
    uri: str
    mode: Literal["gr", "vscode"] = "gr"


class DeleteLocalDocRequest(BaseModel):
    uri: str


class PickLocalDocRequest(BaseModel):
    start_dir: str | None = None


class SetProjectWorkspaceRequest(BaseModel):
    repo_path: str | None = None
    worktrees_base_dir: str | None = None


class CreateWorktreeRequest(BaseModel):
    branch: str
    base_ref: str | None = None
    worktree_path: str | None = None
    bind_issue_id: str | None = None


class BindIssueWorktreeRequest(BaseModel):
    slot_id: str | None = None


class DispatchIssueRequest(BaseModel):
    kind: str
    force: bool = False


class ReorderQueueRequest(BaseModel):
    index: int


def _open_t3_desktop_link(deep_link: str) -> str:
    """Switch the running T3 Code desktop app to `deep_link` via CLI/scheme handler."""
    candidates: list[str] = ["t3code"]
    if sys.platform == "darwin":
        candidates.append("open")
    else:
        candidates.append("xdg-open")

    for name in candidates:
        exe = shutil.which(name)
        if exe:
            subprocess.Popen(
                [exe, deep_link],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            return os.path.basename(exe)

    raise RuntimeError("Neither 't3code' nor 'xdg-open' was found on PATH")


def _serialize_suggestion(s: Suggestion) -> dict[str, Any]:
    return s.to_api_dict()


def build_router(
    storage: StorageService,
    t3_bridge: T3BridgeService | None = None,
    worktree_service: WorktreeService | None = None,
    worktree_lock: WorktreeLockService | None = None,
) -> APIRouter:
    router = APIRouter()
    picker_lock = asyncio.Lock()
    wt_service = worktree_service or WorktreeService(storage.store)
    wt_lock = worktree_lock or WorktreeLockService(storage, wt_service, t3_bridge=t3_bridge)

    @router.get("/api/health")
    async def health() -> dict[str, Any]:
        folders = sum(1 for _ in storage.store.find(type=Folder))
        items = sum(1 for _ in storage.store.find(type=TaskItem))
        notes = sum(1 for _ in storage.store.find(type=Note))
        agents = sum(1 for _ in storage.store.find(type=Agent))
        return {"ok": True, "folders": folders, "items": items, "notes": notes, "agents": agents}

    @router.get("/api/tree")
    async def get_tree() -> dict[str, Any]:
        return storage.get_tree_summary()

    @router.get("/api/folders")
    async def list_folders() -> list[dict[str, Any]]:
        return [
            dump_to_dict(e)
            for e in storage.store.find(type=Folder)
            if isinstance(e, Folder)
        ]

    @router.post("/api/folders")
    async def create_folder(req: CreateFolderRequest) -> dict[str, Any]:
        parent_id = req.parent_id or TREE_ROOT_ID
        try:
            folder = storage.add_folder(
                title=req.title,
                parent_id=parent_id,
                description=req.description,
                is_project=req.is_project,
                is_periodic=req.is_periodic,
                period=req.period,
                period_days=req.period_days,
                period_anchor=req.period_anchor or req.next_due,
                period_leeway=req.period_leeway,
                done=req.done,
                importance=req.importance,
                frozen=req.frozen,
                leeway_until=req.leeway_until,
                leeway_since=req.leeway_since,
                frozen_until=req.frozen_until,
                frozen_since=req.frozen_since,
                depends_on=req.depends_on,
                t3_project_id=req.t3_project_id,
                background=req.background,
                private=req.private,
                metadata=req.metadata,
                prepend=req.prepend,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return dump_to_dict(folder)

    @router.get("/api/items")
    async def list_items() -> list[dict[str, Any]]:
        return [
            dump_to_dict(e)
            for e in storage.store.find(type=TaskItem)
            if isinstance(e, TaskItem)
        ]

    @router.get("/api/agents")
    async def list_agents(parent_id: str | None = Query(default=None)) -> list[dict[str, Any]]:
        return [storage.serialize_agent(a) for a in storage.list_agents(parent_id=parent_id)]

    @router.post("/api/agents/{agent_id}/move")
    async def move_agent(agent_id: str, req: MoveAgentRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        try:
            agent = storage.move_agent(
                agent_id,
                req.parent_id,
                name=req.name,
                pending_dispatch=req.pending_dispatch,
                prepend=req.prepend,
                local_environment_id=local_env,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return storage.serialize_agent(agent)

    @router.post("/api/buffer")
    async def push_to_buffer(req: CreateBufferNoteRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        raw_text = req.text or req.title
        if raw_text and req.notes:
            raw_text = f"{raw_text}\n\n{req.notes}"
        elif not raw_text and req.notes:
            raw_text = req.notes
        raw_url = req.url or req.uri
        try:
            if not raw_url.strip() and not req.style:
                item = storage.route_buffer_text(raw_text, metadata=req.metadata, prepend=req.prepend)
                if item is not None:
                    return dump_to_dict(item)
            note = storage.add_note(
                text=raw_text,
                url=raw_url,
                parent_id=BUFFER_ROOT_ID,
                metadata=req.metadata,
                style=req.style,
                prepend=req.prepend,
                local_environment_id=local_env,
            )
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return storage.serialize_note(note)

    @router.post("/api/items")
    async def push_item(req: CreateItemRequest) -> dict[str, Any]:
        parent_id = req.parent_id or TREE_ROOT_ID
        try:
            item = storage.add_item(
                title=req.title,
                parent_id=parent_id,
                description=req.description or req.notes,
                status=req.status,
                importance=req.importance,
                tomatoes=req.tomatoes,
                frozen=req.frozen,
                leeway_until=req.leeway_until,
                leeway_since=req.leeway_since,
                frozen_until=req.frozen_until,
                frozen_since=req.frozen_since,
                depends_on=req.depends_on,
                human_assignee=req.human_assignee,
                last_assignee_name=req.last_assignee_name,
                private=req.private,
                archived_at=req.archived_at,
                metadata=req.metadata,
                prepend=False,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return dump_to_dict(item)

    @router.patch(
        "/api/items/{item_id}/status",
        dependencies=[Depends(_require_local_http)],
    )
    async def set_item_status(item_id: str, req: SetItemStatusRequest) -> dict[str, Any]:
        try:
            item = storage.set_item_status(item_id, req.status)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return dump_to_dict(item)

    @router.post("/api/items/{item_id}/assign")
    async def assign_item(item_id: str, req: AssignItemRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        raw_assignee = (req.assignee or "").strip()
        title = req.assignee_title.strip()
        ref = parse_t3_thread_uri(raw_assignee) if raw_assignee else None
        if not title and ref is not None and t3_bridge is not None:
            live = t3_bridge.get_thread_state(ref.thread_id)
            if live and live.get("title"):
                title = str(live["title"])
        try:
            item = storage.assign_item(
                item_id,
                raw_assignee or None,
                assignee_title=title,
                destination=req.destination,
                return_to_buffer=req.return_to_buffer,
                local_environment_id=local_env,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))

        assigned_agents = storage.list_agents(parent_id=item.id)
        assigned_t3 = next((a for a in assigned_agents if isinstance(a, T3Thread)), None)

        if (
            req.notify
            and isinstance(item, TaskItem)
            and assigned_t3 is not None
            and t3_bridge is not None
            and t3_bridge.connected
            and (assigned_t3.environment_id is None or assigned_t3.environment_id == local_env)
        ):
            with suppress(Exception):
                await t3_bridge.send_prompt(
                    assigned_t3.id,
                    format_dispatch_prompt(
                        storage, item, default_dispatch_kind_for_item(item) or "next-step"
                    ),
                )

        out = dump_to_dict(item)
        out["agents"] = [storage.serialize_agent(a) for a in assigned_agents]
        out["agent"] = out["agents"][0] if assigned_agents else None
        return out

    @router.post(
        "/api/items/{item_id}/assign-new-agent",
        dependencies=[Depends(_require_local_http)],
    )
    async def assign_new_agent(item_id: str, req: AssignNewAgentRequest) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        existing = storage.store.find_one(id=item_id)
        if not isinstance(existing, (TaskItem, Folder, Note)):
            raise HTTPException(status_code=404, detail=f"TreeNode {item_id!r} not found")
        try:
            created = await bridge.create_thread(
                project_id=req.project_id,
                title=req.title,
                model_selection=req.model_selection,
                worktree_path=req.worktree_path,
                branch=req.branch,
            )
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

        try:
            item = storage.assign_item(
                item_id,
                created["uri"],
                assignee_title=created["title"],
                t3_project_id=created.get("project_id"),
                worktree_path=created.get("worktree_path"),
                branch=created.get("branch"),
                pending=not req.notify,
                local_environment_id=bridge.environment_id,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        agent_ent = storage.store.find_one(id=created["thread_id"])

        if req.notify and isinstance(item, TaskItem):
            with suppress(Exception):
                await bridge.send_prompt(
                    created["thread_id"],
                    format_dispatch_prompt(
                        storage, item, default_dispatch_kind_for_item(item) or "next-step"
                    ),
                )

        return {
            "item": dump_to_dict(item),
            "agent": storage.serialize_agent(agent_ent) if isinstance(agent_ent, Agent) else None,
            "thread_id": created["thread_id"],
            "uri": created["uri"],
            "title": created["title"],
            "project_id": created["project_id"],
            "model_selection": created["model_selection"],
        }

    @router.get("/api/suggestions")
    async def list_suggestions() -> list[dict[str, Any]]:
        suggs = [
            e
            for e in storage.store.find(type=Suggestion)
            if isinstance(e, Suggestion)
        ]
        suggs.sort(key=lambda s: (s.rank, s.id))
        return [_serialize_suggestion(s) for s in suggs]

    @router.post("/api/suggestions")
    async def create_suggestion(req: CreateSuggestionRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        try:
            sugg = storage.add_suggestion(
                note=req.note,
                delta=req.delta,
                tree_items=req.tree_items,
                tree_ops=req.tree_ops,
                prepend=req.prepend,
                suggestion_id=req.id,
                local_environment_id=local_env,
            )
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return _serialize_suggestion(sugg)

    @router.patch("/api/suggestions/{suggestion_id}")
    async def update_suggestion(
        suggestion_id: str, req: UpdateSuggestionRequest
    ) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        try:
            sugg = storage.update_suggestion(
                suggestion_id,
                note=req.note,
                rank=req.rank,
                delta=req.delta,
                tree_items=req.tree_items,
                tree_ops=req.tree_ops,
                local_environment_id=local_env,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return _serialize_suggestion(sugg)

    @router.delete("/api/suggestions/{suggestion_id}")
    async def delete_suggestion(suggestion_id: str) -> dict[str, Any]:
        removed = storage.remove_suggestion(suggestion_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"Suggestion {suggestion_id} not found")
        return {"ok": True, "id": suggestion_id}

    @router.post("/api/import-prototype")
    async def import_prototype(req: ImportPrototypeRequest) -> dict[str, Any]:
        imported = storage.import_prototype_json(
            {"nodes": req.nodes, "buffer": req.buffer},
            replace=req.replace,
        )
        return {"ok": True, "imported": imported}

    # --- Note (Pamet-compatible buffer notes & URI/T3 attachments) -------

    @router.get("/api/notes")
    async def list_notes(
        parent_id: str | None = Query(default=None),
        url: str | None = Query(default=None),
        uri: str | None = Query(default=None),
    ) -> list[dict[str, Any]]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        notes = storage.list_notes(
            parent_id=parent_id,
            url=url if url is not None else uri,
            local_environment_id=local_env,
        )
        return [storage.serialize_note(n) for n in notes]

    @router.post("/api/notes")
    async def create_note(req: CreateNoteRequest) -> dict[str, Any]:
        raw_url = req.url or req.uri
        raw_text = req.text or req.title
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        if not raw_text and raw_url and t3_bridge is not None:
            ref = parse_t3_thread_uri(raw_url)
            if ref is not None:
                live = t3_bridge.get_thread_state(ref.thread_id)
                if live and live.get("title"):
                    raw_text = str(live["title"])
        meta = dict(req.metadata)
        if req.notes:
            if not raw_text:
                raw_text = req.notes
            else:
                meta.setdefault("notes", req.notes)
        try:
            note = storage.add_note(
                text=raw_text,
                url=raw_url,
                parent_id=req.parent_id or TREE_ROOT_ID,
                metadata=meta,
                style=req.style,
                prepend=req.prepend,
                local_environment_id=local_env,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return storage.serialize_note(note)

    @router.patch("/api/notes/{note_id}")
    async def update_note(note_id: str, req: UpdateNoteRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        next_text = req.text if req.text is not None else req.title
        next_url = req.url if req.url is not None else req.uri
        try:
            note = storage.update_note(
                note_id,
                parent_id=req.parent_id,
                text=next_text,
                url=next_url,
                metadata=req.metadata,
                style=req.style,
                rank=req.rank,
                local_environment_id=local_env,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return storage.serialize_note(note)

    @router.delete("/api/notes/{note_id}")
    async def delete_note(note_id: str) -> dict[str, Any]:
        removed = storage.remove_note(note_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"Note {note_id} not found")
        return {"ok": True, "id": note_id}

    # --- Live T3 Code bridge endpoints -----------------------------------

    def _require_t3_bridge() -> T3BridgeService:
        if t3_bridge is None:
            raise HTTPException(status_code=503, detail="T3 bridge is disabled")
        return t3_bridge

    @router.get("/api/t3/status", dependencies=[Depends(_require_local_http)])
    async def t3_status() -> dict[str, Any]:
        if t3_bridge is None:
            return {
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
        return t3_bridge.get_snapshot()

    @router.get("/api/t3/catalog", dependencies=[Depends(_require_local_http)])
    async def t3_catalog() -> dict[str, Any]:
        bridge = _require_t3_bridge()
        return bridge.get_catalog()

    @router.post("/api/t3/threads/{thread_id}/state", dependencies=[Depends(_require_local_http)])
    async def t3_thread_state(
        thread_id: str, req: T3ThreadStateActionRequest
    ) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        try:
            return await bridge.update_thread_state(
                thread_id, req.action, snoozed_until=req.snoozed_until
            )
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

    @router.post("/api/t3/threads/{thread_id}/rename", dependencies=[Depends(_require_local_http)])
    async def t3_thread_rename(
        thread_id: str, req: T3ThreadRenameRequest
    ) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        try:
            res = await bridge.rename_thread(
                thread_id, req.title, random_name=req.random_name
            )
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

        new_title = str(res["title"])
        local_env = bridge.environment_id
        # Keep stored T3Thread name & any bookmark Note text in sync with the renamed thread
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

    @router.post("/api/t3/threads/{thread_id}/fork", dependencies=[Depends(_require_local_http)])
    async def t3_thread_fork(
        thread_id: str, req: T3ForkThreadRequest | None = None
    ) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        body = req or T3ForkThreadRequest()
        target_item_id = (body.target_item_id or "").strip() or None
        if target_item_id is not None:
            existing = storage.store.find_one(id=target_item_id)
            if not isinstance(existing, (TaskItem, Folder, Note)):
                raise HTTPException(
                    status_code=404, detail=f"TreeNode {target_item_id!r} not found"
                )
        try:
            forked = await bridge.fork_thread(thread_id, title=body.title)
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

        result: dict[str, Any] = dict(forked)
        if target_item_id is not None:
            try:
                item = storage.assign_item(
                    target_item_id,
                    forked["uri"],
                    assignee_title=forked["title"],
                    t3_project_id=forked.get("project_id"),
                    pending=not body.notify,
                    local_environment_id=bridge.environment_id,
                )
            except KeyError as err:
                raise HTTPException(status_code=404, detail=str(err))
            except ValueError as err:
                raise HTTPException(status_code=400, detail=str(err))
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

    @router.post("/api/t3/threads/{thread_id}/prompt", dependencies=[Depends(_require_local_http)])
    async def t3_thread_prompt(thread_id: str, req: T3PromptRequest) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        try:
            cmd_id = await bridge.send_prompt(thread_id, req.text)
            return {"ok": True, "command_id": cmd_id}
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

    @router.post("/api/t3/threads/{thread_id}/cancel", dependencies=[Depends(_require_local_http)])
    async def t3_thread_cancel(thread_id: str) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        try:
            await bridge.cancel_turn(thread_id)
            return {"ok": True}
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

    @router.post("/api/t3/threads/{thread_id}/permission", dependencies=[Depends(_require_local_http)])
    async def t3_thread_permission(
        thread_id: str, req: T3PermissionRequest
    ) -> dict[str, Any]:
        bridge = _require_t3_bridge()
        try:
            await bridge.resolve_permission(
                thread_id, req.request_id, req.approved, req.note
            )
            return {"ok": True}
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

    @router.post("/api/t3/threads/{thread_id}/open", dependencies=[Depends(_require_local_http)])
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
            launcher = _open_t3_desktop_link(deep_link)
        except Exception as err:
            raise HTTPException(status_code=500, detail=str(err))
        if t3_bridge is not None:
            t3_bridge.set_active_thread(tid)
        return {"ok": True, "url": deep_link, "launcher": launcher}

    @router.post("/api/t3/threads/{thread_id}/open-chat", dependencies=[Depends(_require_local_http)])
    async def t3_thread_open_chat(
        thread_id: str, request: Request
    ) -> dict[str, Any]:
        tid = (thread_id or "").strip()
        if not tid:
            raise HTTPException(status_code=400, detail="thread_id is required")

        server_url = (
            os.environ.get("TRIAGE_TREE_SERVER_URL", "").strip()
            or str(request.base_url).rstrip("/")
        )

        try:
            result = await asyncio.to_thread(
                open_or_launch_chat_window,
                tid,
                server_url=server_url,
                data_dir=storage.data_dir,
            )
        except ChatWindowLaunchError as err:
            log.error("Failed to open chat window for thread %s: %s", tid, err)
            raise HTTPException(status_code=err.status_code, detail=str(err))
        return {
            "ok": True,
            "action": result.action,
            "thread_id": result.thread_id,
            "pid": result.pid,
        }

    # --- Local plan & Guided Review document endpoints -------------------

    @router.post("/api/docs/open", dependencies=[Depends(_require_local_http)])
    async def docs_open(req: OpenLocalDocRequest) -> dict[str, Any]:
        try:
            return await open_local_doc(req.uri, mode=req.mode)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except FileNotFoundError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except RuntimeError as err:
            raise HTTPException(status_code=500, detail=str(err))

    @router.post("/api/docs/delete", dependencies=[Depends(_require_local_http)])
    async def docs_delete(req: DeleteLocalDocRequest) -> dict[str, Any]:
        try:
            return delete_local_doc(req.uri)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except FileNotFoundError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except OSError as err:
            raise HTTPException(status_code=500, detail=str(err))

    # --- Project workspaces, git worktrees, lock & next-action queue -----

    @router.put(
        "/api/projects/{project_id}/workspace",
        dependencies=[Depends(_require_local_http)],
    )
    async def set_project_workspace_endpoint(
        project_id: str, req: SetProjectWorkspaceRequest
    ) -> dict[str, Any]:
        try:
            res = await wt_service.set_workspace(
                project_id,
                req.repo_path,
                worktrees_base_dir=req.worktrees_base_dir,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        ws = res["workspace"]
        return {
            "workspace": dump_to_dict(ws) if ws is not None else None,
            "worktrees": [dump_to_dict(s) for s in res["worktrees"]],
        }

    @router.get(
        "/api/projects/{project_id}/worktrees",
        dependencies=[Depends(_require_local_http)],
    )
    async def list_project_worktrees(project_id: str) -> dict[str, Any]:
        try:
            slots = await wt_service.refresh_project(project_id, prune_missing=False)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return {"worktrees": [dump_to_dict(s) for s in slots]}

    @router.post(
        "/api/projects/{project_id}/worktrees/refresh",
        dependencies=[Depends(_require_local_http)],
    )
    async def refresh_project_worktrees(project_id: str) -> dict[str, Any]:
        try:
            slots = await wt_service.refresh_project(project_id, prune_missing=True)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return {"worktrees": [dump_to_dict(s) for s in slots]}

    @router.post(
        "/api/projects/{project_id}/worktrees",
        dependencies=[Depends(_require_local_http)],
    )
    async def create_project_worktree(
        project_id: str, req: CreateWorktreeRequest
    ) -> dict[str, Any]:
        try:
            slot = await wt_service.create_worktree(
                project_id,
                req.branch,
                base_ref=req.base_ref,
                worktree_path=req.worktree_path,
                bind_issue_id=req.bind_issue_id,
            )
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except RuntimeError as err:
            raise HTTPException(status_code=500, detail=str(err))
        return {"worktree": dump_to_dict(slot)}

    @router.put(
        "/api/items/{item_id}/worktree",
        dependencies=[Depends(_require_local_http)],
    )
    async def bind_item_worktree(
        item_id: str, req: BindIssueWorktreeRequest
    ) -> dict[str, Any]:
        try:
            binding = wt_service.bind_issue(item_id, req.slot_id)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        return {"binding": dump_to_dict(binding) if binding is not None else None}

    @router.post(
        "/api/items/{item_id}/dispatch",
        dependencies=[Depends(_require_local_http)],
    )
    async def dispatch_item_action(
        item_id: str, req: DispatchIssueRequest
    ) -> dict[str, Any]:
        try:
            return await wt_lock.dispatch_issue(item_id, req.kind, force=req.force)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))
        except ConnectionError as err:
            raise HTTPException(status_code=503, detail=str(err))
        except T3RpcError as err:
            raise HTTPException(status_code=502, detail=str(err))

    @router.post(
        "/api/worktrees/{slot_id}/release",
        dependencies=[Depends(_require_local_http)],
    )
    async def release_worktree(slot_id: str) -> dict[str, Any]:
        try:
            return await wt_lock.manual_release_slot(slot_id)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))

    @router.delete(
        "/api/worktrees/{slot_id}/queue/{entry_id}",
        dependencies=[Depends(_require_local_http)],
    )
    async def cancel_worktree_queue_entry(slot_id: str, entry_id: str) -> dict[str, Any]:
        removed = wt_lock.cancel_queued_action(slot_id, entry_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"QueuedAction {entry_id!r} not found")
        return {"ok": True, "id": entry_id}

    @router.post(
        "/api/worktrees/{slot_id}/queue/{entry_id}/reorder",
        dependencies=[Depends(_require_local_http)],
    )
    async def reorder_worktree_queue_entry(
        slot_id: str, entry_id: str, req: ReorderQueueRequest
    ) -> dict[str, Any]:
        try:
            entries = wt_lock.reorder_queue(slot_id, entry_id, req.index)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err))
        return {"entries": entries}

    @router.get("/api/worktrees/errors", dependencies=[Depends(_require_local_http)])
    async def worktree_drain_errors() -> dict[str, Any]:
        return {"errors": wt_lock.get_drain_errors()}

    @router.post("/api/docs/pick", dependencies=[Depends(_require_local_http)])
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
            pick_task = asyncio.create_task(pick_local_file(start_dir=start_dir))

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

    @router.post("/api/blobs", dependencies=[Depends(_require_local_http)])
    async def upload_blob(request: Request) -> dict[str, Any]:
        raw_len = request.headers.get("content-length")
        if raw_len is not None:
            try:
                if int(raw_len) > _MAX_IMAGE_BLOB_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Image exceeds maximum size of {_MAX_IMAGE_BLOB_BYTES // (1024 * 1024)} MB.",
                    )
            except ValueError:
                pass

        chunks = bytearray()
        async for chunk in request.stream():
            if not chunk:
                continue
            if len(chunks) + len(chunk) > _MAX_IMAGE_BLOB_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail=f"Image exceeds maximum size of {_MAX_IMAGE_BLOB_BYTES // (1024 * 1024)} MB.",
                )
            chunks.extend(chunk)
        data = bytes(chunks)
        if not data:
            raise HTTPException(status_code=400, detail="Empty upload body.")

        detected = _sniff_image_format(data)
        if detected is None:
            raise HTTPException(
                status_code=415,
                detail="Unsupported image format. Expected PNG, JPEG, WebP, or GIF.",
            )
        ext, mime_type = detected
        rel_path = storage.blob_store.add(data, extension=ext)
        return {
            "blob_path": rel_path,
            "mime_type": mime_type,
            "size": len(data),
        }

    @router.get("/api/blobs/{prefix}/{filename}", dependencies=[Depends(_require_local_http)])
    async def get_blob(prefix: str, filename: str) -> FileResponse:
        if not prefix or not filename or "/" in prefix or "\\" in prefix or "/" in filename or "\\" in filename:
            raise HTTPException(status_code=400, detail="Invalid blob path.")
        ext = Path(filename).suffix.lower()
        media_type = _IMAGE_EXT_MIME.get(ext)
        if media_type is None:
            raise HTTPException(status_code=404, detail="Blob not found.")
        try:
            abs_path = storage.blob_store.get_path(f"{prefix}/{filename}")
        except UnsafePath:
            raise HTTPException(status_code=400, detail="Invalid blob path.")
        if abs_path is None:
            raise HTTPException(status_code=404, detail="Blob not found.")
        return FileResponse(
            abs_path,
            media_type=media_type,
            headers={
                "Cache-Control": "public, max-age=31536000, immutable",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @router.websocket("/ws/t3/chat/{thread_id}")
    async def t3_chat_ws(websocket: WebSocket, thread_id: str) -> None:
        if not _is_allowed_local_headers(websocket.headers):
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

    @router.api_route("/mcp", methods=["POST", "GET", "DELETE"])
    @router.api_route("/mcp/", methods=["POST", "GET", "DELETE"])
    async def mcp_endpoint(request: Request) -> Response:
        # Reject browser origins and non-loopback Host headers (matches Guided Review MCP security)
        if "origin" in request.headers:
            return Response("Browser origins are not allowed.", status_code=403, media_type="text/plain")
        host = request.headers.get("host")
        if host is not None and not _LOCAL_HOST_RE.match(host):
            return Response("Only loopback Host headers are allowed.", status_code=403, media_type="text/plain")

        if request.method == "GET":
            return Response(status_code=405, headers={"Allow": "POST, DELETE"})
        if request.method == "DELETE":
            return Response(status_code=200)

        try:
            body = await request.json()
        except Exception:
            return JSONResponse(
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Invalid JSON."}},
                status_code=400,
            )
        if not isinstance(body, dict) or body.get("jsonrpc") != "2.0" or not isinstance(body.get("method"), str):
            req_id = body.get("id") if isinstance(body, dict) and isinstance(body.get("id"), (str, int)) else None
            return JSONResponse(
                {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32600, "message": "Invalid JSON-RPC request."}},
                status_code=400,
            )

        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        resp = handle_rpc(body, storage=storage, local_environment_id=local_env)
        if resp is None:
            return Response(status_code=202)
        return JSONResponse(resp, status_code=200, headers={"Cache-Control": "no-store"})

    def _is_local_ws(websocket: WebSocket) -> bool:
        client_host = websocket.client.host if websocket.client is not None else None
        if client_host is not None and client_host.lower() not in _LOOPBACK_CLIENT_HOSTS:
            return False
        return _is_allowed_local_headers(websocket.headers)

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
