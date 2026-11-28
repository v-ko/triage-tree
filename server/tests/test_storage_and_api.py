"""Workflow tests for Triage Tree SivKit storage, SQLite persistence, and FastAPI endpoints."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from triage_tree_server.model.task_item import BUFFER_ROOT_ID, TREE_ROOT_ID, TaskItem
from triage_tree_server.server import create_app


def test_import_rest_push_and_sqlite_roundtrip(tmp_path: Path) -> None:
    # 1. Start app with fresh SQLite DB and import a nested prototype tree + buffer
    app = create_app(data_dir=tmp_path)
    with TestClient(app) as client:
        resp = client.post(
            "/api/import-prototype",
            json={
                "nodes": [
                    {
                        "id": "p1",
                        "title": "Pamet",
                        "children": [
                            {"id": "c1", "title": "Grant proposal", "meta": {"repo": "pamet"}}
                        ],
                    }
                ],
                "buffer": [{"id": "b1", "title": "Inbox item", "notes": "Check this"}],
            },
        )
        assert resp.status_code == 200
        assert resp.json()["imported"] == 3

        # 2. Push a new buffer item via REST API (prepending ahead of existing buffer items)
        pushed = client.post("/api/buffer", json={"title": "Urgent incoming", "notes": "From agent"})
        assert pushed.status_code == 200
        pushed_data = pushed.json()
        assert pushed_data["parent_id"] == BUFFER_ROOT_ID
        assert pushed_data["rank"] < 1.0

        # 3. Verify health and item listing
        health = client.get("/api/health").json()
        assert health == {"ok": True, "items": 4}

    # 4. Restart a brand-new server instance against the same SQLite DB and verify persistence
    app2 = create_app(data_dir=tmp_path)
    with TestClient(app2) as client2:
        items = {item["id"]: item for item in client2.get("/api/items").json()}
        assert set(items.keys()) == {"p1", "c1", "b1", pushed_data["id"]}
        assert items["p1"]["parent_id"] == TREE_ROOT_ID
        assert items["c1"]["parent_id"] == "p1"
        assert items["c1"]["metadata"] == {"repo": "pamet"}
        assert items["b1"]["parent_id"] == BUFFER_ROOT_ID
        assert items[pushed_data["id"]]["title"] == "Urgent incoming"
        assert items["p1"]["type_name"] == "TaskItem"
