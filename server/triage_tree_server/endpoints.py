"""FastAPI router for WebSocket store sync and external agent/script REST push."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException, WebSocket
from pydantic import BaseModel, Field
from sivkit.libs.model import dump_to_dict
from sivkit.storage.starlette_sync import StarletteSyncEndpoint

from triage_tree_server.model.task_item import (
    BUFFER_ROOT_ID,
    TREE_ROOT_ID,
    TaskItem,
)
from triage_tree_server.storage_service import StorageService

log = logging.getLogger(__name__)


class CreateItemRequest(BaseModel):
    title: str
    notes: str = ""
    parent_id: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = True


class ImportPrototypeRequest(BaseModel):
    nodes: list[dict[str, Any]] = Field(default_factory=list)
    buffer: list[dict[str, Any]] = Field(default_factory=list)
    replace: bool = False


def build_router(storage: StorageService) -> APIRouter:
    router = APIRouter()

    @router.get("/api/health")
    async def health() -> dict[str, Any]:
        count = sum(1 for _ in storage.store.find(type=TaskItem))
        return {"ok": True, "items": count}

    @router.get("/api/items")
    async def list_items() -> list[dict[str, Any]]:
        items = [
            dump_to_dict(e)
            for e in storage.store.find(type=TaskItem)
            if isinstance(e, TaskItem)
        ]
        return items

    @router.post("/api/buffer")
    async def push_to_buffer(req: CreateItemRequest) -> dict[str, Any]:
        item = storage.add_item(
            title=req.title,
            parent_id=BUFFER_ROOT_ID,
            notes=req.notes,
            metadata=req.metadata,
            prepend=req.prepend,
        )
        return dump_to_dict(item)

    @router.post("/api/items")
    async def push_item(req: CreateItemRequest) -> dict[str, Any]:
        parent_id = req.parent_id or TREE_ROOT_ID
        if parent_id not in (TREE_ROOT_ID, BUFFER_ROOT_ID):
            if storage.store.find_one(id=parent_id) is None:
                raise HTTPException(status_code=404, detail=f"Parent {parent_id} not found")
        item = storage.add_item(
            title=req.title,
            parent_id=parent_id,
            notes=req.notes,
            metadata=req.metadata,
            prepend=False,
        )
        return dump_to_dict(item)

    @router.post("/api/import-prototype")
    async def import_prototype(req: ImportPrototypeRequest) -> dict[str, Any]:
        imported = storage.import_prototype_json(
            {"nodes": req.nodes, "buffer": req.buffer},
            replace=req.replace,
        )
        return {"ok": True, "imported": imported}

    @router.websocket("/store/ws")
    async def store_ws(websocket: WebSocket) -> None:
        endpoint = StarletteSyncEndpoint(sync_service=storage.ws_sync_service)
        try:
            await endpoint.serve(websocket)
        finally:
            log.info("WebSocket connection closed")

    return router
