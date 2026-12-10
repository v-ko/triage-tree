"""Tree, buffer, notes, agents, suggestions, blobs, and MCP routes."""

from __future__ import annotations

from contextlib import suppress
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from sivkit.libs.model import dump_to_dict
from sivkit.storage.blob_store import UnsafePath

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
from triage_tree_server.routes.common import (
    IMAGE_EXT_MIME,
    LOCAL_HOST_RE,
    MAX_IMAGE_BLOB_BYTES,
    require_local_http,
    require_t3_bridge,
    serialize_suggestion,
    sniff_image_format,
    translate_store_errors,
    translate_t3_errors,
)
from triage_tree_server.routes.schemas import (
    AssignItemRequest,
    AssignNewAgentRequest,
    CreateBufferNoteRequest,
    CreateCommentRequest,
    CreateFolderRequest,
    CreateItemRequest,
    CreateNoteRequest,
    CreateSuggestionRequest,
    ImportPrototypeRequest,
    MoveAgentRequest,
    SetItemStatusRequest,
    UpdateCommentRequest,
    UpdateNoteRequest,
    UpdateSuggestionRequest,
)
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService
from triage_tree_server.t3_uri import parse_t3_thread_uri
from triage_tree_server.worktree_lock import default_dispatch_kind_for_item, format_dispatch_prompt


def build_tree_router(
    storage: StorageService,
    t3_bridge: T3BridgeService | None = None,
) -> APIRouter:
    router = APIRouter()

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
        with translate_store_errors():
            folder = storage.add_folder(
                title=req.title,
                parent_id=parent_id,
                description=req.description,
                is_project=req.is_project,
                is_periodic=req.is_periodic,
                period=req.period,
                period_days=req.period_days,
                period_anchor=req.period_anchor or req.next_due,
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
        with translate_store_errors():
            agent = storage.move_agent(
                agent_id,
                req.parent_id,
                name=req.name,
                pending_dispatch=req.pending_dispatch,
                prepend=req.prepend,
                local_environment_id=local_env,
            )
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
        with translate_store_errors():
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
        return storage.serialize_note(note)

    @router.post("/api/items")
    async def push_item(req: CreateItemRequest) -> dict[str, Any]:
        parent_id = req.parent_id or TREE_ROOT_ID
        with translate_store_errors():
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
        return dump_to_dict(item)

    @router.patch(
        "/api/items/{item_id}/status",
        dependencies=[Depends(require_local_http)],
    )
    async def set_item_status(item_id: str, req: SetItemStatusRequest) -> dict[str, Any]:
        with translate_store_errors():
            item = storage.set_item_status(item_id, req.status)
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
        with translate_store_errors():
            item = storage.assign_item(
                item_id,
                raw_assignee or None,
                assignee_title=title,
                destination=req.destination,
                return_to_buffer=req.return_to_buffer,
                local_environment_id=local_env,
            )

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
        dependencies=[Depends(require_local_http)],
    )
    async def assign_new_agent(item_id: str, req: AssignNewAgentRequest) -> dict[str, Any]:
        bridge = require_t3_bridge(t3_bridge)
        existing = storage.store.find_one(id=item_id)
        if not isinstance(existing, (TaskItem, Folder, Note)):
            raise HTTPException(status_code=404, detail=f"TreeNode {item_id!r} not found")
        with translate_t3_errors():
            created = await bridge.create_thread(
                project_id=req.project_id,
                title=req.title,
                model_selection=req.model_selection,
                worktree_path=req.worktree_path,
                branch=req.branch,
            )

        with translate_store_errors():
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
        return [serialize_suggestion(s) for s in suggs]

    @router.post("/api/suggestions")
    async def create_suggestion(req: CreateSuggestionRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        with translate_store_errors():
            sugg = storage.add_suggestion(
                note=req.note,
                delta=req.delta,
                tree_items=req.tree_items,
                tree_ops=req.tree_ops,
                prepend=req.prepend,
                suggestion_id=req.id,
                local_environment_id=local_env,
            )
        return serialize_suggestion(sugg)

    @router.patch("/api/suggestions/{suggestion_id}")
    async def update_suggestion(
        suggestion_id: str, req: UpdateSuggestionRequest
    ) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        with translate_store_errors():
            sugg = storage.update_suggestion(
                suggestion_id,
                note=req.note,
                rank=req.rank,
                delta=req.delta,
                tree_items=req.tree_items,
                tree_ops=req.tree_ops,
                local_environment_id=local_env,
            )
        return serialize_suggestion(sugg)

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
        with translate_store_errors():
            note = storage.add_note(
                text=raw_text,
                url=raw_url,
                parent_id=req.parent_id or TREE_ROOT_ID,
                metadata=meta,
                style=req.style,
                prepend=req.prepend,
                local_environment_id=local_env,
            )
        return storage.serialize_note(note)

    @router.patch("/api/notes/{note_id}")
    async def update_note(note_id: str, req: UpdateNoteRequest) -> dict[str, Any]:
        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        next_text = req.text if req.text is not None else req.title
        next_url = req.url if req.url is not None else req.uri
        with translate_store_errors():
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
        return storage.serialize_note(note)

    @router.delete("/api/notes/{note_id}")
    async def delete_note(note_id: str) -> dict[str, Any]:
        removed = storage.remove_note(note_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"Note {note_id} not found")
        return {"ok": True, "id": note_id}

    # --- Issue / node comments -------------------------------------------

    @router.get("/api/comments")
    async def list_comments(
        parent_id: str | None = Query(default=None),
    ) -> list[dict[str, Any]]:
        comments = storage.list_comments(parent_id=parent_id)
        return [storage.serialize_comment(c) for c in comments]

    @router.post("/api/comments")
    async def create_comment(req: CreateCommentRequest) -> dict[str, Any]:
        with translate_store_errors():
            comment = storage.add_comment(
                parent_id=req.parent_id,
                body=req.body,
                author=req.author,
            )
        return storage.serialize_comment(comment)

    @router.patch("/api/comments/{comment_id}")
    async def update_comment(comment_id: str, req: UpdateCommentRequest) -> dict[str, Any]:
        with translate_store_errors():
            comment = storage.update_comment(comment_id, body=req.body)
        return storage.serialize_comment(comment)

    @router.delete("/api/comments/{comment_id}")
    async def delete_comment(comment_id: str) -> dict[str, Any]:
        removed = storage.remove_comment(comment_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"Comment {comment_id} not found")
        return {"ok": True, "id": comment_id}

    # --- Content-addressed image blobs -----------------------------------

    @router.post("/api/blobs", dependencies=[Depends(require_local_http)])
    async def upload_blob(request: Request) -> dict[str, Any]:
        raw_len = request.headers.get("content-length")
        if raw_len is not None:
            try:
                if int(raw_len) > MAX_IMAGE_BLOB_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Image exceeds maximum size of {MAX_IMAGE_BLOB_BYTES // (1024 * 1024)} MB.",
                    )
            except ValueError:
                pass

        chunks = bytearray()
        async for chunk in request.stream():
            if not chunk:
                continue
            if len(chunks) + len(chunk) > MAX_IMAGE_BLOB_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail=f"Image exceeds maximum size of {MAX_IMAGE_BLOB_BYTES // (1024 * 1024)} MB.",
                )
            chunks.extend(chunk)
        data = bytes(chunks)
        if not data:
            raise HTTPException(status_code=400, detail="Empty upload body.")

        detected = sniff_image_format(data)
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

    @router.get("/api/blobs/{prefix}/{filename}", dependencies=[Depends(require_local_http)])
    async def get_blob(prefix: str, filename: str) -> FileResponse:
        if (
            not prefix
            or not filename
            or "/" in prefix
            or "\\" in prefix
            or "/" in filename
            or "\\" in filename
        ):
            raise HTTPException(status_code=400, detail="Invalid blob path.")
        ext = Path(filename).suffix.lower()
        media_type = IMAGE_EXT_MIME.get(ext)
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

    # --- MCP JSON-RPC endpoint -------------------------------------------

    @router.api_route("/mcp", methods=["POST", "GET", "DELETE"])
    @router.api_route("/mcp/", methods=["POST", "GET", "DELETE"])
    async def mcp_endpoint(request: Request) -> Response:
        if "origin" in request.headers:
            return Response(
                "Browser origins are not allowed.", status_code=403, media_type="text/plain"
            )
        host = request.headers.get("host")
        if host is not None and not LOCAL_HOST_RE.match(host):
            return Response(
                "Only loopback Host headers are allowed.",
                status_code=403,
                media_type="text/plain",
            )

        if request.method == "GET":
            return Response(status_code=405, headers={"Allow": "POST, DELETE"})
        if request.method == "DELETE":
            return Response(status_code=200)

        try:
            body = await request.json()
        except Exception:
            return JSONResponse(
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": "Invalid JSON."},
                },
                status_code=400,
            )
        if (
            not isinstance(body, dict)
            or body.get("jsonrpc") != "2.0"
            or not isinstance(body.get("method"), str)
        ):
            req_id = (
                body.get("id")
                if isinstance(body, dict) and isinstance(body.get("id"), (str, int))
                else None
            )
            return JSONResponse(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32600, "message": "Invalid JSON-RPC request."},
                },
                status_code=400,
            )

        local_env = t3_bridge.environment_id if t3_bridge is not None else None
        resp = handle_rpc(body, storage=storage, local_environment_id=local_env)
        if resp is None:
            return Response(status_code=202)
        return JSONResponse(resp, status_code=200, headers={"Cache-Control": "no-store"})

    return router
