"""Workflow tests for local worktree discovery/creation, deterministic worktree locks, and auto-drain queue."""

from __future__ import annotations

import asyncio
import subprocess
import time
from pathlib import Path
from typing import Any

import attrs
import pytest
from fastapi.testclient import TestClient
from sivkit.libs.action import action
from starlette.websockets import WebSocketDisconnect

from triage_tree_server.model import (
    IssueWorktreeBinding,
    ProjectWorkspace,
    T3Thread,
    TaskItem,
    WorktreeSlot,
)
from triage_tree_server.server import create_app
from triage_tree_server.storage_service import StorageService
from triage_tree_server.t3_bridge import T3BridgeService


def _init_temp_git_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(
        ["git", "config", "user.email", "test@example.com"],
        cwd=repo_dir,
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "config", "user.name", "Test User"],
        cwd=repo_dir,
        check=True,
        capture_output=True,
    )
    (repo_dir / "README.md").write_text("# Demo\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(
        ["git", "commit", "-m", "Initial commit"],
        cwd=repo_dir,
        check=True,
        capture_output=True,
    )


class _FakeT3Bridge(T3BridgeService):
    """In-memory T3 bridge recording dispatched prompts and thread creations."""

    def __init__(self) -> None:
        super().__init__(context_poll_interval=0.0)
        self._connected = True
        self._environment_id = "env-test"
        self.sent_prompts: list[tuple[str, str]] = []
        self.created_threads: list[dict[str, Any]] = []

    def start(self) -> None:
        return

    async def stop(self) -> None:
        return

    async def create_thread(
        self,
        *,
        project_id: str | None = None,
        title: str | None = None,
        model_selection: dict[str, Any] | None = None,
        branch: str | None = None,
        worktree_path: str | None = None,
    ) -> dict[str, Any]:
        tid = f"th-created-{len(self.created_threads) + 1}"
        rec = {
            "thread_id": tid,
            "uri": f"t3-thread://v2/{self._environment_id}/{tid}",
            "title": title or f"Agent {tid}",
            "project_id": project_id or "t3-proj-1",
            "model_selection": model_selection or {"instanceId": "p1", "model": "m1"},
            "branch": branch,
            "worktree_path": worktree_path,
        }
        self.created_threads.append(rec)
        return rec

    async def send_prompt(self, thread_id: str, text: str) -> str:
        if not self._connected:
            raise ConnectionError("T3 offline")
        self.sent_prompts.append((thread_id, text))
        return f"cmd-{len(self.sent_prompts)}"


def test_git_worktree_discovery_creation_binding_t3_sync_and_persistence(tmp_path: Path) -> None:
    repo_dir = tmp_path / "demo-repo"
    _init_temp_git_repo(repo_dir)
    db_dir = tmp_path / "db"

    bridge = _FakeT3Bridge()
    app = create_app(data_dir=db_dir, enable_t3_bridge=False, t3_bridge=bridge)
    with TestClient(app) as client:
        # 1. Create a Project folder and two issues; verify TaskItem stays free of worktree fields
        proj = client.post(
            "/api/folders",
            json={"title": "Demo Project", "is_project": True},
        ).json()
        issue1 = client.post(
            "/api/items", json={"title": "Main task", "parent_id": proj["id"], "status": "ready"}
        ).json()
        issue2 = client.post(
            "/api/items", json={"title": "Feature task", "parent_id": proj["id"], "status": "ready"}
        ).json()
        assert "worktree_path" not in issue1
        assert "active_issue_id" not in issue1

        # 2. Bind ProjectWorkspace to the local git repo -> discovers primary slot on branch `main`
        ws_resp = client.put(
            f"/api/projects/{proj['id']}/workspace",
            json={"repo_path": str(repo_dir)},
        )
        assert ws_resp.status_code == 200
        ws_data = ws_resp.json()
        assert ws_data["workspace"]["repo_path"] == str(repo_dir)
        assert len(ws_data["worktrees"]) == 1
        primary = ws_data["worktrees"][0]
        assert primary["is_primary"] is True
        assert primary["branch"] == "main"
        assert primary["worktree_path"] == str(repo_dir)

        # 3. Create a linked worktree from TriageTree and bind issue2 to it; invalid branch rejected
        assert (
            client.post(
                f"/api/projects/{proj['id']}/worktrees",
                json={"branch": "--bad-option"},
            ).status_code
            == 400
        )
        wt_resp = client.post(
            f"/api/projects/{proj['id']}/worktrees",
            json={"branch": "feat/lock-queue", "bind_issue_id": issue2["id"]},
        )
        assert wt_resp.status_code == 200
        feat_slot = wt_resp.json()["worktree"]
        assert feat_slot["is_primary"] is False
        assert feat_slot["branch"] == "feat/lock-queue"
        assert Path(feat_slot["worktree_path"]).is_dir()

        # 4. T3 shell snapshot syncs tracked_folders + thread worktree_path/branch cleanly
        client.portal.call(
            bridge._apply_shell_snapshot,
            {
                "projects": [
                    {
                        "id": "t3-proj-1",
                        "title": "misli",
                        "workspaceRoot": str(tmp_path),
                        "trackedFolders": [
                            {"name": "demo-repo", "path": str(repo_dir)},
                        ],
                    }
                ],
                "threads": [
                    {
                        "id": "th-wt-1",
                        "title": "Raya",
                        "projectId": "t3-proj-1",
                        "status": "idle",
                        "worktreePath": feat_slot["worktree_path"],
                        "branch": "feat/lock-queue",
                    }
                ],
            },
        )
        catalog = client.get("/api/t3/catalog").json()
        assert catalog["projects"][0]["tracked_folders"] == [
            {"name": "demo-repo", "path": str(repo_dir)}
        ]
        agents = {a["id"]: a for a in client.get("/api/agents").json()}
        assert agents["th-wt-1"]["worktree_path"] == feat_slot["worktree_path"]
        assert agents["th-wt-1"]["branch"] == "feat/lock-queue"

    # 5. Reopen persistence store -> local workspace, worktree slots, and bindings survive restart
    reopened = StorageService(db_dir)
    reopened.start()
    try:
        assert isinstance(reopened.store.find_one(id=f"ws:{proj['id']}"), ProjectWorkspace)
        assert isinstance(reopened.store.find_one(id=feat_slot["id"]), WorktreeSlot)
        binding = reopened.store.find_one(id=f"iwb:{issue2['id']}")
        assert isinstance(binding, IssueWorktreeBinding)
        assert binding.parent_id == feat_slot["id"]
    finally:
        reopened.stop()


def test_worktree_lock_queue_readonly_notice_mismatch_and_auto_drain(tmp_path: Path) -> None:
    repo_dir = tmp_path / "app-repo"
    _init_temp_git_repo(repo_dir)
    plan_doc = repo_dir / "plan.md"
    plan_doc.write_text("# Plan\n", encoding="utf-8")

    bridge = _FakeT3Bridge()
    app = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False, t3_bridge=bridge)
    with TestClient(app) as client:
        proj = client.post(
            "/api/folders", json={"title": "Triage tree", "is_project": True}
        ).json()
        client.put(
            f"/api/projects/{proj['id']}/workspace", json={"repo_path": str(repo_dir)}
        )
        feat_slot = client.post(
            f"/api/projects/{proj['id']}/worktrees", json={"branch": "feat-parallel"}
        ).json()["worktree"]

        # Create 4 issues: 1 & 2 ready on primary, 3 draft on primary, 4 ready on feat-parallel
        i1 = client.post(
            "/api/items", json={"title": "Issue One", "parent_id": proj["id"], "status": "ready"}
        ).json()
        i2 = client.post(
            "/api/items", json={"title": "Issue Two", "parent_id": proj["id"], "status": "ready"}
        ).json()
        i3 = client.post(
            "/api/items", json={"title": "Issue Three Draft", "parent_id": proj["id"], "status": ""}
        ).json()
        i4 = client.post(
            "/api/items",
            json={"title": "Issue Four Parallel", "parent_id": proj["id"], "status": "ready"},
        ).json()
        client.post("/api/notes", json={"parent_id": i1["id"], "url": str(plan_doc)})
        client.put(f"/api/items/{i4['id']}/worktree", json={"slot_id": feat_slot["id"]})

        # Assign agents: ag1/ag2/ag3 on primary (worktree_path=None), ag4 created directly on feat-parallel
        client.post(f"/api/items/{i1['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag1"})
        client.post(f"/api/items/{i2['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag2"})
        client.post(f"/api/items/{i3['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag3"})
        spawn4 = client.post(
            f"/api/items/{i4['id']}/assign-new-agent",
            json={
                "worktree_path": feat_slot["worktree_path"],
                "branch": "feat-parallel",
                "notify": False,
            },
        )
        assert spawn4.status_code == 200
        assert bridge.created_threads[-1]["worktree_path"] == feat_slot["worktree_path"]
        assert bridge.created_threads[-1]["branch"] == "feat-parallel"

        def get_slots() -> dict[str, dict[str, Any]]:
            return {
                s["id"]: s
                for s in client.get(f"/api/projects/{proj['id']}/worktrees").json()["worktrees"]
            }

        def get_items() -> dict[str, dict[str, Any]]:
            return {it["id"]: it for it in client.get("/api/items").json()}

        primary_slot_id = f"wt:{proj['id']}:primary"

        # 1. Dispatch `implement` on i1 -> claims primary lock, flips ready -> in-progress, includes plan doc
        d1 = client.post(f"/api/items/{i1['id']}/dispatch", json={"kind": "implement"})
        assert d1.status_code == 200
        assert d1.json()["status"] == "dispatched"
        assert d1.json()["locked_notice"] is False
        assert str(plan_doc) in d1.json()["prompt"]
        assert "qa-needed" in d1.json()["prompt"]
        assert "commit your changes first" in d1.json()["prompt"]
        assert get_items()[i1["id"]]["status"] == "in-progress"
        assert get_slots()[primary_slot_id]["active_issue_id"] == i1["id"]

        # 2. Dispatch `implement` on i2 (same primary worktree) -> queued instead of sent!
        d2 = client.post(f"/api/items/{i2['id']}/dispatch", json={"kind": "implement"})
        assert d2.status_code == 200
        assert d2.json()["status"] == "queued"
        assert d2.json()["locked_by_issue_id"] == i1["id"]
        assert len(bridge.sent_prompts) == 1  # ag2 was NOT prompted yet

        # 3. Non-lock-respecting `assess` on i3 during lock -> runs immediately WITH read-only notice
        d3 = client.post(f"/api/items/{i3['id']}/dispatch", json={"kind": "assess"})
        assert d3.status_code == 200
        assert d3.json()["status"] == "dispatched"
        assert d3.json()["locked_notice"] is True
        assert "do not modify repository files or git state" in d3.json()["prompt"]
        assert "Issue One" in d3.json()["prompt"]

        # 4. Separate worktree i4 (`feat-parallel`) dispatches immediately in parallel
        d4 = client.post(f"/api/items/{i4['id']}/dispatch", json={"kind": "implement"})
        assert d4.status_code == 200
        assert d4.json()["status"] == "dispatched"
        assert get_slots()[feat_slot["id"]]["active_issue_id"] == i4["id"]

        # 5. Worktree mismatch guardrail blocks dispatching a primary agent onto a non-primary issue
        i_mismatch = client.post(
            "/api/items", json={"title": "Mismatch", "parent_id": proj["id"], "status": "ready"}
        ).json()
        client.put(f"/api/items/{i_mismatch['id']}/worktree", json={"slot_id": feat_slot["id"]})
        client.post(
            f"/api/items/{i_mismatch['id']}/assign",
            json={"assignee": "t3-thread://v2/env-test/ag-main"},
        )
        m_resp = client.post(f"/api/items/{i_mismatch['id']}/dispatch", json={"kind": "implement"})
        assert m_resp.status_code == 400
        assert "Worktree mismatch" in m_resp.json()["detail"]

        # 6. Moving i1 to `qa-needed` releases the primary lock and auto-drains queued i2
        client.patch(f"/api/items/{i1['id']}/status", json={"status": "qa-needed"})
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if get_slots()[primary_slot_id]["active_issue_id"] == i2["id"]:
                break
            time.sleep(0.02)
        assert get_slots()[primary_slot_id]["active_issue_id"] == i2["id"]
        assert get_items()[i2["id"]]["status"] == "in-progress"
        assert any(tid == "ag2" for tid, _ in bridge.sent_prompts)

        # 7. Non-locking `qa` dispatch runs immediately with read-only notice during i2's lock,
        #    and moving i4 to `review-needed` also releases its worktree lock
        d_qa = client.post(f"/api/items/{i1['id']}/dispatch", json={"kind": "qa"})
        assert d_qa.status_code == 200
        assert d_qa.json()["status"] == "dispatched"
        assert d_qa.json()["locked_notice"] is True
        assert "do not modify repository files or git state" in d_qa.json()["prompt"]

        client.patch(f"/api/items/{i4['id']}/status", json={"status": "review-needed"})
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if get_slots()[feat_slot["id"]]["active_issue_id"] is None:
                break
            time.sleep(0.02)
        assert get_slots()[feat_slot["id"]]["active_issue_id"] is None

        # 8. Queue cancel, reorder, and manual release on primary slot
        i5 = client.post(
            "/api/items", json={"title": "Issue Five", "parent_id": proj["id"], "status": "ready"}
        ).json()
        i6 = client.post(
            "/api/items", json={"title": "Issue Six", "parent_id": proj["id"], "status": "ready"}
        ).json()
        client.post(f"/api/items/{i5['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag5"})
        client.post(f"/api/items/{i6['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag6"})
        q5 = client.post(f"/api/items/{i5['id']}/dispatch", json={"kind": "implement"}).json()["entry"]
        q6 = client.post(f"/api/items/{i6['id']}/dispatch", json={"kind": "implement"}).json()["entry"]
        reordered = client.post(
            f"/api/worktrees/{primary_slot_id}/queue/{q6['id']}/reorder",
            json={"index": 0},
        ).json()["entries"]
        assert [e["id"] for e in reordered] == [q6["id"], q5["id"]]

        # Cancel q5, then manually release i2 -> q6 auto-dispatches; releasing i6 stays unlocked
        assert (
            client.delete(f"/api/worktrees/{primary_slot_id}/queue/{q5['id']}").status_code == 200
        )
        rel = client.post(f"/api/worktrees/{primary_slot_id}/release")
        assert rel.status_code == 200
        assert rel.json()["drained"]["issue_id"] == i6["id"]
        assert get_slots()[primary_slot_id]["active_issue_id"] == i6["id"]

        rel2 = client.post(f"/api/worktrees/{primary_slot_id}/release")
        assert rel2.status_code == 200
        assert get_slots()[primary_slot_id]["active_issue_id"] is None
        # Trigger an unrelated store mutation -> i6 (still in-progress) must NOT reclaim the slot
        client.patch(f"/api/items/{i5['id']}/status", json={"status": "ready"})
        time.sleep(0.05)
        assert get_slots()[primary_slot_id]["active_issue_id"] is None


def test_worktree_lock_guardrails_concurrency_rollback_and_cleanup(tmp_path: Path) -> None:
    repo_a = tmp_path / "repo-a"
    repo_b = tmp_path / "repo-b"
    _init_temp_git_repo(repo_a)
    _init_temp_git_repo(repo_b)

    class _ControlledBridge(_FakeT3Bridge):
        def __init__(self) -> None:
            super().__init__()
            self.fail_thread: str | None = None
            self.gate_thread: str | None = None
            self.gate_entered: asyncio.Event | None = None
            self.gate_release: asyncio.Event | None = None

        async def send_prompt(self, thread_id: str, text: str) -> str:
            if self.gate_thread == thread_id and self.gate_entered and self.gate_release:
                self.gate_entered.set()
                await self.gate_release.wait()
            if self.fail_thread == thread_id:
                raise RuntimeError("simulated T3 RPC failure")
            return await super().send_prompt(thread_id, text)

    bridge = _ControlledBridge()
    app = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False, t3_bridge=bridge)
    with TestClient(app) as client:
        proj_a = client.post("/api/folders", json={"title": "Proj A", "is_project": True}).json()
        proj_b = client.post("/api/folders", json={"title": "Proj B", "is_project": True}).json()
        client.put(f"/api/projects/{proj_a['id']}/workspace", json={"repo_path": str(repo_a)})
        client.put(f"/api/projects/{proj_b['id']}/workspace", json={"repo_path": str(repo_b)})
        feat_a = client.post(
            f"/api/projects/{proj_a['id']}/worktrees", json={"branch": "feat-a"}
        ).json()["worktree"]

        # 1. Cross-origin guard blocks untrusted Origin on status PATCH and /store/ws
        i_guard = client.post(
            "/api/items", json={"title": "Guard", "parent_id": proj_a["id"], "status": "ready"}
        ).json()
        assert (
            client.patch(
                f"/api/items/{i_guard['id']}/status",
                json={"status": "done"},
                headers={"Origin": "https://evil.example"},
            ).status_code
            == 403
        )
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(
                "/store/ws", headers={"Origin": "https://evil.example"}
            ):
                pass

        # 2. Moving an issue to another project prunes its stale IssueWorktreeBinding
        @action("test.move_item", issuer="service")
        def _move_item(store: Any, item_id: str, new_parent_id: str) -> None:
            ent = store.find_one(id=item_id)
            assert isinstance(ent, TaskItem)
            store.update_one(attrs.evolve(ent, parent_id=new_parent_id))

        def has_binding(issue_id: str) -> bool:
            return client.portal.call(
                lambda: app.state.storage.store.find_one(id=f"iwb:{issue_id}") is not None
            )

        client.put(f"/api/items/{i_guard['id']}/worktree", json={"slot_id": feat_a["id"]})
        assert has_binding(i_guard["id"])
        client.portal.call(_move_item, app.state.storage.store, i_guard["id"], proj_b["id"])
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if not has_binding(i_guard["id"]):
                break
            time.sleep(0.02)
        assert not has_binding(i_guard["id"])

        # 3. Failed auto-drain rolls back ready status + keeps queue intact; error surfaces & clears on recovery
        a1 = client.post(
            "/api/items", json={"title": "A1", "parent_id": proj_a["id"], "status": "ready"}
        ).json()
        a2 = client.post(
            "/api/items", json={"title": "A2", "parent_id": proj_a["id"], "status": "ready"}
        ).json()
        client.post(f"/api/items/{a1['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag-a1"})
        client.post(f"/api/items/{a2['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag-a2"})
        assert client.post(f"/api/items/{a1['id']}/dispatch", json={"kind": "implement"}).status_code == 200
        assert client.post(f"/api/items/{a2['id']}/dispatch", json={"kind": "implement"}).json()["status"] == "queued"

        slot_a_id = f"wt:{proj_a['id']}:primary"
        bridge.fail_thread = "ag-a2"
        client.patch(f"/api/items/{a1['id']}/status", json={"status": "done"})
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            errs = client.get("/api/worktrees/errors").json()["errors"]
            if slot_a_id in errs:
                break
            time.sleep(0.02)
        assert slot_a_id in client.get("/api/worktrees/errors").json()["errors"]
        items_map = {it["id"]: it for it in client.get("/api/items").json()}
        assert items_map[a2["id"]]["status"] == "ready"
        slots_a = {s["id"]: s for s in client.get(f"/api/projects/{proj_a['id']}/worktrees").json()["worktrees"]}
        assert slots_a[slot_a_id]["active_issue_id"] is None

        # Clear failure and reconcile -> a2 drains cleanly
        bridge.fail_thread = None
        client.portal.call(app.state.worktree_lock.reconcile_and_drain)
        slots_a = {s["id"]: s for s in client.get(f"/api/projects/{proj_a['id']}/worktrees").json()["worktrees"]}
        assert slots_a[slot_a_id]["active_issue_id"] == a2["id"]
        assert slot_a_id not in client.get("/api/worktrees/errors").json()["errors"]

        # 4. Concurrent completion on slot B while slot A's drain send is in flight must NOT be dropped
        a3 = client.post(
            "/api/items", json={"title": "A3", "parent_id": proj_a["id"], "status": "ready"}
        ).json()
        b1 = client.post(
            "/api/items", json={"title": "B1", "parent_id": proj_b["id"], "status": "ready"}
        ).json()
        b2 = client.post(
            "/api/items", json={"title": "B2", "parent_id": proj_b["id"], "status": "ready"}
        ).json()
        client.post(f"/api/items/{a3['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag-a3"})
        client.post(f"/api/items/{b1['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag-b1"})
        client.post(f"/api/items/{b2['id']}/assign", json={"assignee": "t3-thread://v2/env-test/ag-b2"})
        assert client.post(f"/api/items/{a3['id']}/dispatch", json={"kind": "implement"}).json()["status"] == "queued"
        assert client.post(f"/api/items/{b1['id']}/dispatch", json={"kind": "implement"}).json()["status"] == "dispatched"
        assert client.post(f"/api/items/{b2['id']}/dispatch", json={"kind": "implement"}).json()["status"] == "queued"

        async def _run_concurrent_drain() -> None:
            bridge.gate_thread = "ag-a3"
            bridge.gate_entered = asyncio.Event()
            bridge.gate_release = asyncio.Event()
            app.state.storage.set_item_status(a2["id"], "done")
            await asyncio.wait_for(bridge.gate_entered.wait(), timeout=2.0)
            # While ag-a3's send_prompt is blocked, complete b1 on slot B!
            app.state.storage.set_item_status(b1["id"], "done")
            bridge.gate_release.set()
            # Give the pending reconcile loop a moment to drain slot B after slot A finishes
            for _ in range(100):
                sb = app.state.storage.store.find_one(id=f"wt:{proj_b['id']}:primary")
                if isinstance(sb, WorktreeSlot) and sb.active_issue_id == b2["id"]:
                    break
                await asyncio.sleep(0.02)

        client.portal.call(_run_concurrent_drain)
        slots_b = {s["id"]: s for s in client.get(f"/api/projects/{proj_b['id']}/worktrees").json()["worktrees"]}
        assert slots_b[f"wt:{proj_b['id']}:primary"]["active_issue_id"] == b2["id"]
        assert any(tid == "ag-b2" for tid, _ in bridge.sent_prompts)


def test_guided_review_prompt_ssot_and_status_pending_dispatch_workflow(tmp_path: Path) -> None:
    """Guided Review prompt SSOT across dispatch/assign, .review.md reuse, and pending_dispatch sync."""
    bridge = _FakeT3Bridge()
    app = create_app(data_dir=tmp_path, t3_bridge=bridge)

    with TestClient(app) as client:
        def _agent_pending(agent_id: str) -> bool:
            async def _read() -> bool:
                ent = app.state.storage.store.find_one(id=agent_id)
                assert isinstance(ent, T3Thread)
                return bool(ent.pending_dispatch)

            return bool(client.portal.call(_read))

        def _set_agent_running(agent_id: str, running: bool, pending: bool) -> None:
            async def _write() -> None:
                ent = app.state.storage.store.find_one(id=agent_id)
                assert isinstance(ent, T3Thread)
                app.state.storage.store.update_one(
                    attrs.evolve(ent, is_running=running, pending_dispatch=pending)
                )

            client.portal.call(_write)

        # 1. Assign an agent to an in-progress issue with pending_dispatch=False
        issue = client.post(
            "/api/items",
            json={"title": "Refactor sync layer", "status": "in-progress"},
        ).json()
        client.post(
            f"/api/items/{issue['id']}/assign",
            json={"assignee": "t3-thread://v2/env-test/ag-gr-1", "assignee_title": "Elena"},
        )
        assert _agent_pending("ag-gr-1") is False

        # 2. Moving to review-needed via status API surfaces pending_dispatch automatically
        resp = client.patch(f"/api/items/{issue['id']}/status", json={"status": "review-needed"})
        assert resp.status_code == 200
        assert _agent_pending("ag-gr-1") is True

        # 3. Dispatching review without an attached .review.md instructs agent to create, link, and open GR
        d1 = client.post(f"/api/items/{issue['id']}/dispatch", json={"kind": "review"})
        assert d1.status_code == 200
        prompt_create = d1.json()["prompt"]
        assert "Guided Review" in prompt_create
        assert "triage_attach_note" in prompt_create
        assert f'parent_id="{issue["id"]}"' in prompt_create
        assert "guidedReview_openSession" in prompt_create
        assert "guidedReview_waitForFeedback" in prompt_create
        assert _agent_pending("ag-gr-1") is False

        # 4. Assigning a new agent with notify=True reuses the exact same single-source prompt
        spawn = client.post(
            f"/api/items/{issue['id']}/assign-new-agent",
            json={"title": "Boris", "notify": True},
        )
        assert spawn.status_code == 200
        new_tid = spawn.json()["thread_id"]
        assert bridge.sent_prompts[-1] == (new_tid, prompt_create)

        # 5. Attaching a .review.md doc switches the review prompt to continue/reuse that file
        review_path = tmp_path / "triage-p1-sync.review.md"
        review_path.write_text("# Guided Review\n", encoding="utf-8")
        attach = client.post(
            "/api/notes",
            json={"parent_id": issue["id"], "url": str(review_path), "text": "triage-p1-sync.review.md"},
        )
        assert attach.status_code == 200
        d2 = client.post(f"/api/items/{issue['id']}/dispatch", json={"kind": "review"})
        assert d2.status_code == 200
        prompt_reuse = d2.json()["prompt"]
        assert str(review_path.resolve()) in prompt_reuse
        assert "continue the Guided Review" in prompt_reuse
        assert "guidedReview_openSession" in prompt_reuse
        assert "triage_attach_note" not in prompt_reuse

        # 6. Guardrail: running agent switching to in-progress does NOT re-enable pending_dispatch,
        #    while qa-needed enables it and done clears it
        _set_agent_running(new_tid, True, False)
        client.patch(f"/api/items/{issue['id']}/status", json={"status": "in-progress"})
        assert _agent_pending(new_tid) is False

        client.patch(f"/api/items/{issue['id']}/status", json={"status": "qa-needed"})
        assert _agent_pending(new_tid) is True

        client.patch(f"/api/items/{issue['id']}/status", json={"status": "done"})
        assert _agent_pending(new_tid) is False


def test_project_workspace_sivkit_delta_triggers_worktree_refresh(tmp_path: Path) -> None:
    repo_dir = tmp_path / "delta-repo"
    _init_temp_git_repo(repo_dir)
    app = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False)

    with TestClient(app) as client:
        proj = client.post(
            "/api/folders",
            json={"title": "Delta Project", "is_project": True},
        ).json()
        pid = proj["id"]
        ws_id = f"ws:{pid}"
        slot_id = f"wt:{pid}:primary"

        # 1. Creating ProjectWorkspace via SivKit WS delta (DetailPane Save path) auto-discovers branch `main`
        with client.websocket_connect("/store/ws") as ws:
            init = ws.receive_json()
            ws.send_json(
                {
                    "type": "delta",
                    "seq": 1,
                    "base_seq": init["seq"],
                    "delta": {
                        ws_id: [
                            ws_id,
                            {},
                            {
                                "id": ws_id,
                                "parent_id": pid,
                                "type_name": "ProjectWorkspace",
                                "repo_path": str(repo_dir),
                                "worktrees_base_dir": None,
                                "created_at": "2026-12-07T00:00:00Z",
                            },
                        ]
                    },
                }
            )
            def _wait_ack(expected_seq: int) -> dict[str, Any]:
                for _ in range(10):
                    msg = ws.receive_json()
                    if msg.get("type") == "ack" and msg.get("seq") == expected_seq:
                        return msg
                raise AssertionError(f"Did not receive ack for seq={expected_seq}")

            ack = _wait_ack(1)

            def _read_primary() -> WorktreeSlot | None:
                found = client.portal.call(
                    lambda: app.state.storage.store.find_one(id=slot_id)
                )
                return found if isinstance(found, WorktreeSlot) else None

            deadline = time.monotonic() + 5.0
            slot = _read_primary()
            while time.monotonic() < deadline and not (
                slot is not None and slot.branch == "main"
            ):
                time.sleep(0.05)
                slot = _read_primary()
            assert slot is not None
            assert slot.branch == "main"
            assert slot.worktree_path == str(repo_dir)

            # 1b. T3 scratch folders under a repo-bound project are ignored (never become WorktreeSlots)
            scratch_tid = "th-scratch-ignored"
            client.post(
                f"/api/items/{pid}/assign",
                json={"assignee": f"t3-thread://v2/env-test/{scratch_tid}"},
            )
            client.portal.call(
                lambda: app.state.storage.store.update_one(
                    attrs.evolve(
                        app.state.storage.store.find_one(id=scratch_tid),
                        worktree_path="/home/test/.t3/scratch/2026-12-01-random-chat-1234",
                    )
                )
            )
            slots_after_scratch = client.get(f"/api/projects/{pid}/worktrees").json()["worktrees"]
            assert len(slots_after_scratch) == 1
            assert slots_after_scratch[0]["id"] == slot_id

            # Drain server-pushed WorktreeSlot refresh delta so we have the latest server_seq
            latest_seq = ack["server_seq"]
            ws_push = ws.receive_json()
            assert ws_push["type"] == "delta"
            latest_seq = ws_push["seq"]

            # 2. Deleting ProjectWorkspace via SivKit WS delta removes all WorktreeSlots (no virtual main)
            ws.send_json(
                {
                    "type": "delta",
                    "seq": 2,
                    "base_seq": latest_seq,
                    "delta": {
                        ws_id: [
                            ws_id,
                            {
                                "id": ws_id,
                                "parent_id": pid,
                                "type_name": "ProjectWorkspace",
                                "repo_path": str(repo_dir),
                                "worktrees_base_dir": None,
                                "created_at": "2026-12-07T00:00:00Z",
                            },
                            {},
                        ]
                    },
                }
            )
            _wait_ack(2)

        deadline = time.monotonic() + 5.0
        slot = _read_primary()
        while time.monotonic() < deadline and slot is not None:
            time.sleep(0.05)
            slot = _read_primary()
        assert slot is None


def test_dispatch_prompt_mentions_child_issues_succinctly(tmp_path: Path) -> None:
    """Assigning or dispatching an issue mentions open child issues succinctly as work to address/consider."""
    bridge = _FakeT3Bridge()
    app = create_app(data_dir=tmp_path, t3_bridge=bridge)

    with TestClient(app) as client:
        parent = client.post(
            "/api/items",
            json={"title": "Parent Epic", "status": "ready", "description": "Top-level goal."},
        ).json()

        # 1. No children -> no Child issues section
        client.post(
            f"/api/items/{parent['id']}/assign",
            json={
                "assignee": "t3-thread://v2/env-test/ag-child-1",
                "assignee_title": "Ivan",
                "notify": True,
            },
        )
        assert bridge.sent_prompts[-1][0] == "ag-child-1"
        assert "Child issues" not in bridge.sent_prompts[-1][1]

        # 2. Add mix of active, nested, done, rejected, archived, frozen, and Note children
        c_ready = client.post(
            "/api/items",
            json={
                "parent_id": parent["id"],
                "title": "Add keyboard shortcut",
                "status": "ready",
                "description": "Bind Ctrl+K in the tree view.\nSupport Escape to close.",
            },
        ).json()
        c_draft = client.post(
            "/api/items",
            json={
                "parent_id": parent["id"],
                "title": "Handle empty query edge case",
                "status": "",
            },
        ).json()
        c_grand = client.post(
            "/api/items",
            json={
                "parent_id": c_draft["id"],
                "title": "Show friendly placeholder",
                "status": "in-progress",
                "description": "x" * 200,
            },
        ).json()
        c_frozen = client.post(
            "/api/items",
            json={
                "parent_id": parent["id"],
                "title": "Optional fuzzy matching",
                "status": "",
                "frozen": True,
            },
        ).json()
        c_done = client.post(
            "/api/items",
            json={
                "parent_id": parent["id"],
                "title": "Already finished step",
                "status": "done",
            },
        ).json()
        c_rejected = client.post(
            "/api/items",
            json={
                "parent_id": parent["id"],
                "title": "Discarded approach",
                "status": "rejected",
            },
        ).json()
        c_archived = client.post(
            "/api/items",
            json={
                "parent_id": parent["id"],
                "title": "Archived subtask",
                "status": "ready",
                "archived_at": "2026-12-01T00:00:00Z",
            },
        ).json()
        # Non-issue Note child should not appear under Child issues
        client.post(
            "/api/notes",
            json={"parent_id": parent["id"], "text": "Plain scratch note"},
        )

        # Dispatch prompt
        d = client.post(f"/api/items/{parent['id']}/dispatch", json={"kind": "implement"})
        assert d.status_code == 200
        prompt = d.json()["prompt"]

        assert "Child issues (to address/consider):" in prompt
        assert (
            f"- `{c_ready['id']}` [ready] Add keyboard shortcut — Bind Ctrl+K in the tree view. Support Escape to close."
            in prompt
        )
        assert f"- `{c_draft['id']}` Handle empty query edge case" in prompt
        assert f"  - `{c_grand['id']}` [in-progress] Show friendly placeholder — {'x' * 119}…" in prompt
        assert f"- `{c_frozen['id']}` [frozen] Optional fuzzy matching" in prompt

        # Excluded: done, rejected, archived, plain notes
        assert c_done["id"] not in prompt
        assert "Already finished step" not in prompt
        assert c_rejected["id"] not in prompt
        assert "Discarded approach" not in prompt
        assert c_archived["id"] not in prompt
        assert "Archived subtask" not in prompt
        assert "Plain scratch note" not in prompt

        # Order: Description -> Child issues -> directive
        assert prompt.index("Description:") < prompt.index("Child issues (to address/consider):")
        assert prompt.index("Child issues (to address/consider):") < prompt.index(
            "Please start implementing this issue."
        )
        # Sibling rank order preserved
        assert prompt.index(c_ready["id"]) < prompt.index(c_draft["id"]) < prompt.index(c_grand["id"]) < prompt.index(c_frozen["id"])

        # 3. assign-new-agent with notify=True includes the exact same child issues section
        spawn = client.post(
            f"/api/items/{parent['id']}/assign-new-agent",
            json={"title": "Maria", "notify": True},
        )
        assert spawn.status_code == 200
        new_tid = spawn.json()["thread_id"]
        assert bridge.sent_prompts[-1] == (new_tid, prompt)


def test_dispatch_prompt_caps_large_child_issue_lists(tmp_path: Path) -> None:
    """Very large child issue lists are capped succinctly with a remaining count line."""
    bridge = _FakeT3Bridge()
    app = create_app(data_dir=tmp_path, t3_bridge=bridge)

    with TestClient(app) as client:
        parent = client.post(
            "/api/items",
            json={"title": "Mega Epic", "status": "ready"},
        ).json()
        for idx in range(27):
            client.post(
                "/api/items",
                json={"parent_id": parent["id"], "title": f"Subtask {idx + 1}", "status": "ready"},
            )
        client.post(
            f"/api/items/{parent['id']}/assign",
            json={
                "assignee": "t3-thread://v2/env-test/ag-cap-1",
                "assignee_title": "Petar",
                "notify": True,
            },
        )
        prompt = bridge.sent_prompts[-1][1]
        assert "Subtask 1" in prompt
        assert "Subtask 25" in prompt
        assert "Subtask 26" not in prompt
        assert "- …and 2 more child issues" in prompt


def test_worktree_metadata_auto_refresh_and_safe_pruning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stat-fingerprinted auto-refresh skips unchanged repos, tracks external git changes, and prunes safely."""
    from triage_tree_server import worktree_service as wt_mod

    repo_dir = tmp_path / "auto-repo"
    _init_temp_git_repo(repo_dir)
    app = create_app(
        data_dir=tmp_path / "db",
        enable_t3_bridge=False,
        worktree_poll_interval=0,
    )

    with TestClient(app) as client:
        assert client.portal is not None
        proj = client.post(
            "/api/folders", json={"title": "Pamet", "is_project": True}
        ).json()
        issue = client.post(
            "/api/items", json={"parent_id": proj["id"], "title": "Bound task"}
        ).json()
        resp = client.put(
            f"/api/projects/{proj['id']}/workspace",
            json={"repo_path": str(repo_dir)},
        )
        assert resp.status_code == 200

        wt_service = app.state.worktrees
        store = app.state.storage.store

        def _slots() -> list[WorktreeSlot]:
            def _read() -> list[WorktreeSlot]:
                slots = [
                    e
                    for e in store.find(type=WorktreeSlot, parent_id=proj["id"])
                    if isinstance(e, WorktreeSlot)
                ]
                slots.sort(key=lambda s: (0 if s.is_primary else 1, s.rank, s.id))
                return slots

            return client.portal.call(_read)

        git_calls: list[str] = []
        real_discover = wt_mod.discover_git_worktrees

        async def _counting_discover(path: str):
            git_calls.append(path)
            return await real_discover(path)

        monkeypatch.setattr(wt_mod, "discover_git_worktrees", _counting_discover)

        # 1. Unchanged repo -> poll skips git completely
        assert client.portal.call(wt_service.poll_changed_projects) == []
        assert git_calls == []

        # 2. External `git worktree add` -> poll detects change once, then goes idle
        wt_old = tmp_path / "wt-mobile"
        subprocess.run(
            ["git", "-C", str(repo_dir), "worktree", "add", "-b", "prototype/mobile-app", str(wt_old)],
            check=True,
            capture_output=True,
        )
        assert client.portal.call(wt_service.poll_changed_projects) == [proj["id"]]
        assert len(git_calls) == 1
        assert [(s.branch, s.worktree_path) for s in _slots() if not s.is_primary] == [
            ("prototype/mobile-app", str(wt_old))
        ]
        assert client.portal.call(wt_service.poll_changed_projects) == []
        assert len(git_calls) == 1

        # 3. External branch rename + `git worktree move` -> updates to `prototype` and prunes old path
        wt_new = tmp_path / "wt-prototype"
        subprocess.run(
            ["git", "-C", str(wt_old), "branch", "-m", "prototype/mobile-app", "prototype"],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "-C", str(repo_dir), "worktree", "move", str(wt_old), str(wt_new)],
            check=True,
            capture_output=True,
        )
        assert client.portal.call(wt_service.poll_changed_projects) == [proj["id"]]
        linked = [s for s in _slots() if not s.is_primary]
        assert [(s.branch, s.worktree_path) for s in linked] == [("prototype", str(wt_new))]

        # 4. Transient git failure (`None`) never prunes existing unlocked slots
        async def _failing_discover(_path: str):
            return None

        monkeypatch.setattr(wt_mod, "discover_git_worktrees", _failing_discover)
        client.portal.call(lambda: wt_service.refresh_project(proj["id"], prune_missing=True))
        assert [s.worktree_path for s in _slots() if not s.is_primary] == [str(wt_new)]

        # 5. Bound slot is preserved even if its worktree is externally removed
        monkeypatch.setattr(wt_mod, "discover_git_worktrees", _counting_discover)
        bind_resp = client.put(
            f"/api/items/{issue['id']}/worktree",
            json={"slot_id": linked[0].id},
        )
        assert bind_resp.status_code == 200
        subprocess.run(
            ["git", "-C", str(repo_dir), "worktree", "remove", "--force", str(wt_new)],
            check=True,
            capture_output=True,
        )
        assert client.portal.call(wt_service.poll_changed_projects) == [proj["id"]]
        assert [s.id for s in _slots() if not s.is_primary] == [linked[0].id]

