"""Tests for Triage Tree /api/update/status and /api/update/apply routes."""

from __future__ import annotations

import threading
from pathlib import Path
import subprocess

from fastapi.testclient import TestClient
from sivkit.updater import BuildInfo, UpdateClient
from sivkit.updater.dev_server import (
    DevAppConfig,
    DevServerConfig,
    DevUpdateRegistry,
    make_http_server,
)

from triage_tree_server.server import create_app


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def test_update_routes_status_and_apply(tmp_path: Path) -> None:
    bare = tmp_path / "origin.git"
    bare.mkdir()
    _git(bare, "init", "--bare", "-b", "prototype")

    local = tmp_path / "triage-tree"
    local.mkdir()
    _git(local, "init", "-b", "prototype")
    _git(local, "config", "user.email", "dev@example.com")
    _git(local, "config", "user.name", "Dev")
    _git(local, "remote", "add", "origin", str(bare))
    (local / "README.md").write_text("hi\n", encoding="utf-8")
    _git(local, "add", ".")
    _git(local, "commit", "-m", "init")
    _git(local, "push", "-u", "origin", "prototype")
    init_sha = _git(local, "rev-parse", "HEAD")

    deploy_sh = tmp_path / "deploy.sh"
    deploy_sh.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    deploy_sh.chmod(0o755)

    cfg = DevServerConfig(
        host="127.0.0.1",
        port=0,
        fetch_interval_seconds=0,
        state_dir=tmp_path / "state",
        apps={
            "triage-tree": DevAppConfig(
                name="triage-tree",
                repo_path=local,
                branch="prototype",
                deploy_cmd=["bash", str(deploy_sh)],
            )
        },
    )
    registry = DevUpdateRegistry(cfg)
    srv = make_http_server(registry, host="127.0.0.1", port=0)
    port = srv.server_address[1]
    registry.base_url = f"http://127.0.0.1:{port}"
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    try:
        running = BuildInfo(
            version="0.1.1",
            commit="0000000000000000",
            short_commit="0000000",
            branch="prototype",
            source="git",
        )
        updater = UpdateClient(
            "triage-tree",
            running,
            update_url=f"http://127.0.0.1:{port}/updates/triage-tree/latest.json",
            poll_interval_seconds=300.0,
        )
        app = create_app(
            data_dir=tmp_path / "data",
            enable_t3_bridge=False,
            worktree_poll_interval=0.0,
            update_client=updater,
        )
        with TestClient(app) as client:
            res = client.get("/api/update/status?refresh=true")
            assert res.status_code == 200
            data = res.json()
            assert data["app"] == "triage-tree"
            assert data["state"] == "restart_required"
            assert data["local_commit"] == init_sha
            assert data["can_apply"] is True

            apply_res = client.post("/api/update/apply", json={})
            assert apply_res.status_code == 200
            assert apply_res.json()["ok"] is True
    finally:
        srv.shutdown()
        srv.server_close()
