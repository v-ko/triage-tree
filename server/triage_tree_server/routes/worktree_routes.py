"""Project workspace, git worktree slot, locking, and dispatch queue routes."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sivkit.libs.model import dump_to_dict

from triage_tree_server.routes.common import (
    require_local_http,
    translate_store_errors,
    translate_t3_errors,
)
from triage_tree_server.routes.schemas import (
    BindIssueWorktreeRequest,
    CreateWorktreeRequest,
    DispatchIssueRequest,
    ReorderQueueRequest,
    SetProjectWorkspaceRequest,
)
from triage_tree_server.worktree_lock import WorktreeLockService
from triage_tree_server.worktree_service import WorktreeService


def build_worktree_router(
    wt_service: WorktreeService,
    wt_lock: WorktreeLockService,
) -> APIRouter:
    router = APIRouter()

    @router.put(
        "/api/projects/{project_id}/workspace",
        dependencies=[Depends(require_local_http)],
    )
    async def set_project_workspace_endpoint(
        project_id: str, req: SetProjectWorkspaceRequest
    ) -> dict[str, Any]:
        with translate_store_errors():
            res = await wt_service.set_workspace(
                project_id,
                req.repo_path,
                worktrees_base_dir=req.worktrees_base_dir,
            )
        ws = res["workspace"]
        return {
            "workspace": dump_to_dict(ws) if ws is not None else None,
            "worktrees": [dump_to_dict(s) for s in res["worktrees"]],
        }

    @router.get(
        "/api/projects/{project_id}/worktrees",
        dependencies=[Depends(require_local_http)],
    )
    async def list_project_worktrees(project_id: str) -> dict[str, Any]:
        with translate_store_errors():
            slots = await wt_service.refresh_project(project_id, prune_missing=False)
        return {"worktrees": [dump_to_dict(s) for s in slots]}

    @router.post(
        "/api/projects/{project_id}/worktrees/refresh",
        dependencies=[Depends(require_local_http)],
    )
    async def refresh_project_worktrees(project_id: str, fetch: bool = True) -> dict[str, Any]:
        with translate_store_errors():
            slots = await wt_service.refresh_project(
                project_id, prune_missing=True, fetch=fetch
            )
        return {"worktrees": [dump_to_dict(s) for s in slots]}

    @router.post(
        "/api/worktrees/{slot_id}/pull",
        dependencies=[Depends(require_local_http)],
    )
    async def pull_worktree(slot_id: str) -> dict[str, Any]:
        try:
            with translate_store_errors():
                res = await wt_service.pull_worktree(slot_id)
        except RuntimeError as err:
            raise HTTPException(status_code=400, detail=str(err))
        drained = await wt_lock.on_worktree_pulled(slot_id)
        slot = res["slot"]
        return {
            "ok": True,
            "slot": dump_to_dict(slot) if slot is not None else None,
            "output": res["output"],
            "drained": drained,
        }

    @router.post(
        "/api/worktrees/{slot_id}/push",
        dependencies=[Depends(require_local_http)],
    )
    async def push_worktree(slot_id: str) -> dict[str, Any]:
        try:
            with translate_store_errors():
                res = await wt_service.push_worktree(slot_id)
        except RuntimeError as err:
            raise HTTPException(status_code=400, detail=str(err))
        slot = res["slot"]
        return {
            "ok": True,
            "slot": dump_to_dict(slot) if slot is not None else None,
            "output": res["output"],
        }

    @router.post(
        "/api/projects/{project_id}/worktrees",
        dependencies=[Depends(require_local_http)],
    )
    async def create_project_worktree(
        project_id: str, req: CreateWorktreeRequest
    ) -> dict[str, Any]:
        try:
            with translate_store_errors():
                slot = await wt_service.create_worktree(
                    project_id,
                    req.branch,
                    base_ref=req.base_ref,
                    worktree_path=req.worktree_path,
                    bind_issue_id=req.bind_issue_id,
                )
        except RuntimeError as err:
            raise HTTPException(status_code=500, detail=str(err))
        return {"worktree": dump_to_dict(slot)}

    @router.put(
        "/api/items/{item_id}/worktree",
        dependencies=[Depends(require_local_http)],
    )
    async def bind_item_worktree(
        item_id: str, req: BindIssueWorktreeRequest
    ) -> dict[str, Any]:
        with translate_store_errors():
            binding = wt_service.bind_issue(item_id, req.slot_id)
        return {"binding": dump_to_dict(binding) if binding is not None else None}

    @router.post(
        "/api/items/{item_id}/dispatch",
        dependencies=[Depends(require_local_http)],
    )
    async def dispatch_item_action(
        item_id: str, req: DispatchIssueRequest
    ) -> dict[str, Any]:
        with translate_store_errors(), translate_t3_errors():
            return await wt_lock.dispatch_issue(item_id, req.kind, force=req.force)

    @router.post(
        "/api/worktrees/{slot_id}/release",
        dependencies=[Depends(require_local_http)],
    )
    async def release_worktree(slot_id: str) -> dict[str, Any]:
        with translate_store_errors():
            return await wt_lock.manual_release_slot(slot_id)

    @router.delete(
        "/api/worktrees/{slot_id}/queue/{entry_id}",
        dependencies=[Depends(require_local_http)],
    )
    async def cancel_worktree_queue_entry(slot_id: str, entry_id: str) -> dict[str, Any]:
        removed = wt_lock.cancel_queued_action(slot_id, entry_id)
        if not removed:
            raise HTTPException(status_code=404, detail=f"QueuedAction {entry_id!r} not found")
        return {"ok": True, "id": entry_id}

    @router.post(
        "/api/worktrees/{slot_id}/queue/{entry_id}/reorder",
        dependencies=[Depends(require_local_http)],
    )
    async def reorder_worktree_queue_entry(
        slot_id: str, entry_id: str, req: ReorderQueueRequest
    ) -> dict[str, Any]:
        with translate_store_errors():
            entries = wt_lock.reorder_queue(slot_id, entry_id, req.index)
        return {"entries": entries}

    @router.get("/api/worktrees/errors", dependencies=[Depends(require_local_http)])
    async def worktree_drain_errors() -> dict[str, Any]:
        return {"errors": wt_lock.get_drain_errors()}

    return router
