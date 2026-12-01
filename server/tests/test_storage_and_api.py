"""Workflow tests for Triage Tree SivKit storage, Pamet-compatible Notes, delta Suggestions, SQLite migration, and MCP."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient
from sivkit.libs.model import dump_to_dict
from sivkit.storage.delta import Delta

from triage_tree_server.model import (
    BUFFER_ROOT_ID,
    KANBAN_ROOT_ID,
    SUGGESTIONS_ROOT_ID,
    TREE_ROOT_ID,
    KanbanCard,
    KanbanColumn,
    Note,
    Suggestion,
    TaskItem,
)
from triage_tree_server.server import create_app
from triage_tree_server.storage_service import StorageService


def test_import_buffer_notes_migration_and_sqlite_roundtrip(tmp_path: Path) -> None:
    # 1. Start app with fresh SQLite DB and import a nested tree + buffer notes
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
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

        # 2. Push a new buffer note via REST API (creates Pamet-compatible Note prepended in buffer)
        pushed = client.post("/api/buffer", json={"text": "Urgent incoming"})
        assert pushed.status_code == 200
        pushed_data = pushed.json()
        assert pushed_data["type_name"] == "Note"
        assert pushed_data["parent_id"] == BUFFER_ROOT_ID
        assert pushed_data["content"] == {"text": "Urgent incoming"}
        assert pushed_data["rank"] < 1.0

        health = client.get("/api/health").json()
        assert health == {"ok": True, "items": 2, "notes": 2}

    # 3. Inject legacy MarkdownDoc, ResourceNote, buffer TaskItem, and TandemSuggestion rows
    #    plus Kanban entities into SQLite and verify startup migration handles all of them cleanly
    col = KanbanColumn(parent_id=KANBAN_ROOT_ID, title="Doing", rank=1.0)
    card = KanbanCard(parent_id=col.id, title="Ship Kanban", rank=1.0)

    conn = sqlite3.connect(str(tmp_path / "triage_tree.db"))
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        ("legacy-doc", "MarkdownDoc", json.dumps({"id": "legacy-doc", "title": "Weekly Sync Notes"})),
    )
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "old-rn",
            "ResourceNote",
            json.dumps(
                {
                    "id": "old-rn",
                    "parent_id": BUFFER_ROOT_ID,
                    "uri": "t3-thread://v2/env-1/th-old",
                    "title": "Old thread",
                    "notes": "Some hint",
                    "rank": 5.0,
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "ResourceNote",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "old-buf-task",
            "TaskItem",
            json.dumps(
                {
                    "id": "old-buf-task",
                    "parent_id": BUFFER_ROOT_ID,
                    "title": "Legacy buffer task",
                    "notes": "Extra details",
                    "rank": 6.0,
                    "collapsed": False,
                    "metadata": {"source": "quick"},
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "TaskItem",
                }
            ),
        ),
    )
    # Pure-tree TandemSuggestion moving old-rn -> p1 should migrate into Suggestion
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "old-sugg-keep",
            "TandemSuggestion",
            json.dumps(
                {
                    "id": "old-sugg-keep",
                    "parent_id": SUGGESTIONS_ROOT_ID,
                    "title": "Move old thread",
                    "note": "Attach to Pamet",
                    "rank": 1.0,
                    "left_delta_json": json.dumps(
                        {
                            "kind": "entity_delta",
                            "delta": {
                                "old-rn": [
                                    "old-rn",
                                    {"parent_id": BUFFER_ROOT_ID, "rank": 5.0},
                                    {"parent_id": "p1", "rank": 1.0},
                                ]
                            },
                        }
                    ),
                    "right_delta_json": "",
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "TandemSuggestion",
                }
            ),
        ),
    )
    # External-md TandemSuggestion should be dropped
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "old-sugg-drop",
            "TandemSuggestion",
            json.dumps(
                {
                    "id": "old-sugg-drop",
                    "parent_id": SUGGESTIONS_ROOT_ID,
                    "title": "Doc edit",
                    "note": "",
                    "rank": 2.0,
                    "left_delta_json": "{}",
                    "right_delta_json": '{"kind":"gr_doc_edit","uri":"file:///tmp/x.md","edit":{}}',
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "TandemSuggestion",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (col.id, "KanbanColumn", json.dumps(dump_to_dict(col))),
    )
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (card.id, "KanbanCard", json.dumps(dump_to_dict(card))),
    )
    # Seed legacy container=true metadata on p1 to verify migration to kind=project
    p1_raw = json.loads(
        conn.execute("SELECT data_json FROM entities WHERE id = 'p1'").fetchone()[0]
    )
    p1_raw["metadata"] = {"container": "true"}
    conn.execute(
        "UPDATE entities SET data_json = ? WHERE id = 'p1'",
        (json.dumps(p1_raw),),
    )
    conn.commit()
    conn.close()

    app2 = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app2) as client2:
        items = {item["id"]: item for item in client2.get("/api/items").json()}
        assert set(items.keys()) == {"p1", "c1"}
        assert items["p1"]["parent_id"] == TREE_ROOT_ID
        assert items["p1"]["metadata"] == {"kind": "project"}
        assert items["c1"]["parent_id"] == "p1"
        assert items["c1"]["metadata"] == {"repo": "pamet"}

        notes = {n["id"]: n for n in client2.get("/api/notes").json()}
        assert {"b1", pushed_data["id"], "old-rn", "old-buf-task"} == set(notes.keys())
        assert notes["old-rn"]["content"] == {
            "text": "Old thread",
            "url": "t3-thread://v2/env-1/th-old",
        }
        assert notes["old-rn"]["metadata"] == {"notes": "Some hint"}
        assert notes["old-buf-task"]["content"] == {"text": "Legacy buffer task\n\nExtra details"}
        assert notes["old-buf-task"]["metadata"] == {"source": "quick"}

        suggs = client2.get("/api/suggestions").json()
        assert [s["id"] for s in suggs] == ["old-sugg-keep"]
        assert suggs[0]["type_name"] == "Suggestion"
        assert suggs[0]["note"] == "Attach to Pamet"
        assert "old-rn" in suggs[0]["delta"]

    storage_check = StorageService(tmp_path)
    storage_check.start()
    try:
        loaded_col = storage_check.store.find_one(id=col.id)
        loaded_card = storage_check.store.find_one(id=card.id)
        assert isinstance(loaded_col, KanbanColumn) and loaded_col.title == "Doing"
        assert isinstance(loaded_card, KanbanCard) and loaded_card.parent_id == col.id
    finally:
        storage_check.stop()

    conn = sqlite3.connect(str(tmp_path / "triage_tree.db"))
    legacy_left = conn.execute(
        "SELECT COUNT(*) FROM entities WHERE type_name IN ('MarkdownDoc', 'ResourceNote', 'TandemSuggestion')"
    ).fetchone()[0]
    conn.close()
    assert legacy_left == 0


def test_suggestions_tree_ops_promote_move_delete_and_mcp(tmp_path: Path) -> None:
    # 1. Seed a tree parent/child pair, a plain buffer Note, and a T3 thread buffer Note
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        parent = client.post("/api/items", json={"title": "Existing Project"}).json()
        child = client.post(
            "/api/items", json={"title": "Existing Child", "parent_id": parent["id"]}
        ).json()
        buf_note = client.post(
            "/api/buffer",
            json={"text": "Raw buffer thought", "metadata": {"source": "quick"}},
        ).json()
        t3_note = client.post(
            "/api/notes",
            json={
                "parent_id": BUFFER_ROOT_ID,
                "url": "t3-thread://v2/env-1/th-999",
                "text": "Chat UI thread",
            },
        ).json()

        # 2. Verify triage_get_tree surfaces both buffer notes under `buffer`
        tree = client.get("/api/tree").json()
        assert {b["id"] for b in tree["buffer"]} == {buf_note["id"], t3_note["id"]}

        # 3. Verify Streamable HTTP /mcp endpoint, tool list, and security headers
        mcp_init = client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
        )
        assert mcp_init.status_code == 200
        assert mcp_init.json()["result"]["serverInfo"]["name"] == "triage-tree"
        assert client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}).status_code == 202
        assert client.post("/mcp", headers={"Origin": "https://evil.example"}, json={}).status_code == 403
        assert client.post("/mcp", headers={"Host": "evil.example:4180"}, json={}).status_code == 403

        list_resp = client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        ).json()
        tool_names = {t["name"] for t in list_resp["result"]["tools"]}
        assert "triage_open_doc" not in tool_names
        assert {
            "triage_get_tree",
            "triage_list_suggestions",
            "triage_add_suggestions",
            "triage_edit_suggestion",
            "triage_remove_suggestions",
            "triage_attach_note",
            "triage_list_notes",
        }.issubset(tool_names)

        # 4. Create one atomic Suggestion via MCP that creates a project, promotes the plain
        #    buffer Note into a TaskItem, and moves the T3 thread Note into the project
        mcp_add = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "triage_add_suggestions",
                    "arguments": {
                        "suggestions": [
                            {
                                "note": "Create Chat UI project and place buffer items",
                                "tree_ops": [
                                    {
                                        "op": "create",
                                        "id": "cat-chat-ui",
                                        "parent_id": TREE_ROOT_ID,
                                        "title": "Chat UI",
                                        "metadata": {"kind": "project"},
                                    },
                                    {
                                        "op": "promote",
                                        "id": buf_note["id"],
                                        "new_id": "promoted-task",
                                        "parent_id": "cat-chat-ui",
                                        "title": "Clean buffer thought",
                                        "metadata": {"repo": "chat-ui"},
                                    },
                                    {
                                        "op": "move",
                                        "id": t3_note["id"],
                                        "parent_id": "cat-chat-ui",
                                    },
                                ],
                            }
                        ]
                    },
                },
            },
        )
        assert mcp_add.status_code == 200
        mcp_body = mcp_add.json()["result"]
        assert mcp_body["isError"] is False
        sugg = json.loads(mcp_body["content"][0]["text"])["added"][0]
        assert sugg["type_name"] == "Suggestion"
        delta_data = sugg["delta"]
        assert set(delta_data.keys()) == {"cat-chat-ui", buf_note["id"], "promoted-task", t3_note["id"]}

        # 5. Edit suggestion note via PATCH, reject cyclic move, and cascade-delete subtree
        patched = client.patch(
            f"/api/suggestions/{sugg['id']}",
            json={"note": "Refined rationale"},
        )
        assert patched.status_code == 200
        assert patched.json()["note"] == "Refined rationale"
        assert set(patched.json()["delta"].keys()) == set(delta_data.keys())

        bad_cycle = client.post(
            "/api/suggestions",
            json={
                "note": "Bad cycle",
                "tree_ops": [{"op": "move", "id": parent["id"], "parent_id": child["id"]}],
            },
        )
        assert bad_cycle.status_code == 400

        del_sugg = client.post(
            "/api/suggestions",
            json={
                "note": "Delete project subtree",
                "tree_ops": [{"op": "delete", "id": parent["id"]}],
            },
        )
        assert del_sugg.status_code == 200
        assert set(del_sugg.json()["delta"].keys()) == {parent["id"], child["id"]}

    # 6. Apply the persisted Suggestion delta atomically and verify full undo roundtrip
    storage = StorageService(tmp_path)
    storage.start()
    try:
        stored_sugg = storage.store.find_one(id=sugg["id"])
        assert isinstance(stored_sugg, Suggestion)
        move_delta = Delta.from_data(stored_sugg.delta)
        storage.store.apply_delta(move_delta)

        assert storage.store.find_one(id=buf_note["id"]) is None
        promoted = storage.store.find_one(id="promoted-task")
        moved_t3 = storage.store.find_one(id=t3_note["id"])
        assert isinstance(promoted, TaskItem)
        assert promoted.parent_id == "cat-chat-ui"
        assert promoted.title == "Clean buffer thought"
        assert promoted.metadata == {"source": "quick", "repo": "chat-ui"}
        assert isinstance(moved_t3, Note) and moved_t3.parent_id == "cat-chat-ui"

        # Undo restores original buffer Note, removes promoted TaskItem and container
        storage.store.apply_delta(move_delta.reversed())
        restored_buf = storage.store.find_one(id=buf_note["id"])
        restored_t3 = storage.store.find_one(id=t3_note["id"])
        assert isinstance(restored_buf, Note)
        assert restored_buf.parent_id == BUFFER_ROOT_ID
        assert restored_buf.text == "Raw buffer thought"
        assert restored_buf.metadata == {"source": "quick"}
        assert isinstance(restored_t3, Note) and restored_t3.parent_id == BUFFER_ROOT_ID
        assert storage.store.find_one(id="promoted-task") is None
        assert storage.store.find_one(id="cat-chat-ui") is None
    finally:
        storage.stop()
