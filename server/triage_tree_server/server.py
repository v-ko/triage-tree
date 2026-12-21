"""FastAPI app factory and CLI runner for Triage Tree."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
from contextlib import asynccontextmanager, suppress
from datetime import date
from importlib import metadata as importlib_metadata
from pathlib import Path

import sivkit
import uvicorn
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sivkit.loop import AsyncioMainLoop
from sivkit.updater import UpdateClient
from starlette.middleware.base import BaseHTTPMiddleware

from triage_tree_server.chat_targets import (
    ActiveChatCoordinator,
    ChatStateAdapter,
    T3ChatStateAdapter,
    ViiChatStateAdapter,
)
from triage_tree_server.endpoints import build_router
from triage_tree_server.model.task_item import TaskItem
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService
from triage_tree_server.worktree_lock import WorktreeLockService
from triage_tree_server.worktree_service import WorktreeService

log = logging.getLogger(__name__)

DEFAULT_PORT = 4180
_WEB_APP_DIST = Path(__file__).resolve().parent / "_web_app_dist"
_CORS_ORIGINS = [
    "http://localhost:5174",
    "http://127.0.0.1:5174",
    "http://localhost:4180",
    "http://127.0.0.1:4180",
]


class NoCacheMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        if not (
            request.method == "GET"
            and request.url.path.startswith("/api/blobs/")
            and response.status_code == 200
        ):
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return response


def create_app(
    data_dir: Path | None = None,
    seed_json: Path | None = None,
    *,
    enable_t3_bridge: bool = True,
    t3_bridge: T3BridgeService | None = None,
    active_chat: ActiveChatCoordinator | None = None,
    chat_adapters: dict[str, ChatStateAdapter] | None = None,
    worktree_poll_interval: float | None = None,
    worktree_fetch_interval: float | None = None,
    enable_updater: bool = True,
    update_client: UpdateClient | None = None,
) -> FastAPI:
    resolved_dir = data_dir or Path(
        os.environ.get("TRIAGE_TREE_DATA_DIR", str(Path.home() / "triage_tree_data"))
    )
    resolved_seed = seed_json or (
        Path(os.environ["TRIAGE_TREE_SEED_JSON"])
        if os.environ.get("TRIAGE_TREE_SEED_JSON")
        else None
    )
    storage = StorageService(resolved_dir)
    bridge = (
        t3_bridge
        if t3_bridge is not None
        else (T3BridgeService(storage=storage) if enable_t3_bridge else None)
    )
    if bridge is not None:
        bridge.attach_storage(storage)
    if worktree_poll_interval is None:
        raw_poll = os.environ.get("TRIAGE_TREE_WORKTREE_POLL_SECONDS")
        try:
            resolved_poll_interval = float(raw_poll) if raw_poll is not None else 5.0
        except ValueError:
            resolved_poll_interval = 5.0
    else:
        resolved_poll_interval = float(worktree_poll_interval)
    if worktree_fetch_interval is None:
        raw_fetch = os.environ.get("TRIAGE_TREE_GIT_FETCH_SECONDS")
        if raw_fetch is not None:
            try:
                resolved_fetch_interval = float(raw_fetch)
            except ValueError:
                resolved_fetch_interval = 60.0
        else:
            resolved_fetch_interval = 60.0 if resolved_poll_interval > 0 else 0.0
    else:
        resolved_fetch_interval = float(worktree_fetch_interval)
    worktrees = WorktreeService(storage.store)
    worktree_lock = WorktreeLockService(storage, worktrees, t3_bridge=bridge)
    if bridge is not None:
        bridge.add_connected_callback(
            lambda ok: worktree_lock.schedule_reconcile() if ok else None
        )
    if active_chat is not None:
        chat_coordinator = active_chat
    else:
        adapters: dict[str, ChatStateAdapter] = (
            dict(chat_adapters)
            if chat_adapters is not None
            else {
                "t3": T3ChatStateAdapter(bridge),
                "vii": ViiChatStateAdapter(),
            }
        )
        chat_coordinator = ActiveChatCoordinator(storage, adapters)

    if update_client is not None:
        resolved_updater: UpdateClient | None = update_client
    elif enable_updater:
        repo_dir = Path(__file__).resolve().parents[2]
        try:
            app_version = importlib_metadata.version("triage-tree-server")
        except importlib_metadata.PackageNotFoundError:
            app_version = "0.0.0"
        resolved_updater = UpdateClient.from_env(
            "triage-tree",
            repo_dir=repo_dir,
            env_prefix="TRIAGE_TREE",
            version=app_version,
        )
    else:
        resolved_updater = None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        sivkit.set_main_loop(AsyncioMainLoop())
        storage.start()
        if (
            resolved_seed is not None
            and resolved_seed.is_file()
            and not any(storage.store.find(type=TaskItem))
        ):
            payload = json.loads(resolved_seed.read_text(encoding="utf-8"))
            count = storage.import_prototype_json(payload, replace=False)
            log.info("Seeded %d items from %s", count, resolved_seed)
        worktree_lock.start()
        if bridge is not None:
            bridge.start()
        await chat_coordinator.start()
        if resolved_updater is not None:
            resolved_updater.start_polling()
        refresh_task = asyncio.create_task(
            worktrees.run_auto_refresh_loop(
                interval_seconds=resolved_poll_interval,
                fetch_interval_seconds=resolved_fetch_interval,
            )
        )

        async def _periodic_spawn_loop() -> None:
            last_checked_day = date.today().isoformat()
            while True:
                await asyncio.sleep(60)
                cur_day = date.today().isoformat()
                if cur_day == last_checked_day:
                    continue
                last_checked_day = cur_day
                try:
                    spawned = storage.spawn_periodic_items(today=cur_day)
                    if spawned:
                        log.info("Spawned %d periodic occurrence issue(s)", spawned)
                except Exception:
                    log.exception("Periodic item spawn check failed")

        spawn_task = asyncio.create_task(_periodic_spawn_loop())

        try:
            yield
        finally:
            spawn_task.cancel()
            refresh_task.cancel()
            with suppress(asyncio.CancelledError):
                await spawn_task
            with suppress(asyncio.CancelledError):
                await refresh_task
            if resolved_updater is not None:
                resolved_updater.stop_polling()
            worktree_lock.stop()
            await chat_coordinator.stop()
            if bridge is not None:
                await bridge.stop()
            await storage.flush_config()
            storage.stop()

    app = FastAPI(title="Triage Tree", lifespan=lifespan)
    app.state.storage = storage
    app.state.t3_bridge = bridge
    app.state.active_chat = chat_coordinator
    app.state.worktrees = worktrees
    app.state.worktree_lock = worktree_lock
    app.state.updater = resolved_updater
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_CORS_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(NoCacheMiddleware)
    app.include_router(
        build_router(
            storage,
            t3_bridge=bridge,
            worktree_service=worktrees,
            worktree_lock=worktree_lock,
            active_chat=chat_coordinator,
            update_client=resolved_updater,
        )
    )

    if not os.environ.get("TRIAGE_TREE_FRONTEND_DEV") and (_WEB_APP_DIST / "index.html").exists():
        assets_dir = _WEB_APP_DIST / "assets"
        if assets_dir.exists():
            app.mount("/assets", StaticFiles(directory=assets_dir), name="web_app_assets")

        @app.get("/{spa_path:path}", include_in_schema=False)
        async def spa_fallback(spa_path: str):
            candidate = (_WEB_APP_DIST / spa_path).resolve()
            if spa_path and _WEB_APP_DIST in candidate.parents and candidate.is_file():
                return FileResponse(candidate)
            return FileResponse(_WEB_APP_DIST / "index.html")

    return app


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="triage-tree",
        description="Run the SivKit-backed Triage Tree server",
    )
    parser.add_argument(
        "positional_port",
        nargs="?",
        type=int,
        help=f"Port to listen on (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "-p",
        "--port",
        type=int,
        default=None,
        help=f"Port to listen on (overrides positional port; default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("TRIAGE_TREE_HOST", "127.0.0.1"),
        help="Host interface to bind (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="SQLite data directory (default: ~/triage_tree_data)",
    )
    parser.add_argument(
        "--seed",
        type=Path,
        default=None,
        help="Optional prototype JSON file to seed an empty database",
    )
    args = parser.parse_args()

    logging.basicConfig(level=os.environ.get("LOGLEVEL", "INFO"))
    port = (
        args.port
        if args.port is not None
        else args.positional_port
        if args.positional_port is not None
        else int(os.environ.get("TRIAGE_TREE_PORT", DEFAULT_PORT))
    )
    app = create_app(data_dir=args.data_dir, seed_json=args.seed)
    uvicorn.run(app, host=args.host, port=port, log_level="info")


if __name__ == "__main__":
    main()
