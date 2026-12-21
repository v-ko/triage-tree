"""Loopback update status and apply routes backed by sivkit.updater."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel
from sivkit.updater import UpdateClient

from triage_tree_server.routes.common import require_local_http


class ApplyUpdateRequest(BaseModel):
    allow_dirty: bool = False


def build_update_router(update_client: UpdateClient | None) -> APIRouter:
    router = APIRouter()

    @router.get("/api/update/status")
    async def get_update_status(
        request: Request,
        refresh: bool = Query(default=False),
    ) -> dict:
        require_local_http(request)
        if update_client is None:
            return {
                "app": "triage-tree",
                "state": "disabled",
                "message": "Updater disabled",
                "can_apply": False,
                "updating": False,
            }
        if refresh:
            st = await update_client.async_check_now(refresh=True)
            return st.to_dict()
        return update_client.status.to_dict()

    @router.post("/api/update/apply")
    async def apply_update(
        request: Request,
        body: ApplyUpdateRequest | None = None,
    ) -> dict:
        require_local_http(request)
        if update_client is None:
            raise HTTPException(status_code=503, detail="Updater is disabled.")
        allow_dirty = bool(body.allow_dirty) if body is not None else False
        result = await update_client.async_apply_update(allow_dirty=allow_dirty)
        if not result.get("ok"):
            status_code = int(result.get("status_code") or 409)
            if status_code < 400 or status_code >= 600:
                status_code = 409
            raise HTTPException(
                status_code=status_code,
                detail=str(result.get("error") or "Update could not be applied."),
            )
        return result

    return router
