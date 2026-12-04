"""Workflow tests for Triage Tree SivKit storage, TreeNode/Project/TaskItem/Note/T3Thread, SQLite migration, and MCP."""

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
    Folder,
    KanbanCard,
    KanbanColumn,
    Note,
    Suggestion,
    T3Thread,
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

        # 2. Push a new buffer note via REST API (creates Note(TreeNode) prepended in buffer)
        pushed = client.post("/api/buffer", json={"text": "Urgent incoming"})
        assert pushed.status_code == 200
        pushed_data = pushed.json()
        assert pushed_data["type_name"] == "Note"
        assert pushed_data["parent_id"] == BUFFER_ROOT_ID
        assert pushed_data["content"] == {"text": "Urgent incoming"}
        assert pushed_data["rank"] < 1.0

        health = client.get("/api/health").json()
        assert health == {"ok": True, "folders": 0, "items": 2, "notes": 2, "agents": 0}

    # 3. Inject legacy MarkdownDoc, ResourceNote (T3), buffer TaskItem, TandemSuggestions,
    #    legacy container TaskItem, legacy typed-metadata TaskItem (active + archived),
    #    legacy Note (created/modified), plus Kanban entities into SQLite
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
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "legacy-plain-note",
            "Note",
            json.dumps(
                {
                    "id": "legacy-plain-note",
                    "parent_id": BUFFER_ROOT_ID,
                    "content": {"text": "Old plain note"},
                    "style": {},
                    "metadata": {},
                    "rank": 7.0,
                    "created": "2026-11-28T00:00:00Z",
                    "modified": "2026-11-28T01:00:00Z",
                    "type_name": "Note",
                }
            ),
        ),
    )
    # Legacy container TaskItem p1 -> Folder (plus an existing Project row -> Folder)
    conn.execute(
        "UPDATE entities SET data_json = ? WHERE id = 'p1'",
        (
            json.dumps(
                {
                    "id": "p1",
                    "parent_id": TREE_ROOT_ID,
                    "title": "Pamet",
                    "notes": "Folder desc",
                    "rank": 1.0,
                    "collapsed": False,
                    "metadata": {"container": "true", "t3-project-id": "t3-proj-1"},
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "TaskItem",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "p2-legacy-proj",
            "Project",
            json.dumps(
                {
                    "id": "p2-legacy-proj",
                    "parent_id": TREE_ROOT_ID,
                    "title": "Legacy Project Row",
                    "description": "From Phase 1",
                    "rank": 2.0,
                    "t3_project_id": None,
                    "private": False,
                    "archived_at": None,
                    "metadata": {},
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "Project",
                }
            ),
        ),
    )
    # Legacy active TaskItem with typed metadata & active T3 assignee -> typed TaskItem + T3Thread
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "legacy-active",
            "TaskItem",
            json.dumps(
                {
                    "id": "legacy-active",
                    "parent_id": "p1",
                    "title": "Active task",
                    "notes": "Task details",
                    "rank": 2.0,
                    "collapsed": False,
                    "metadata": {
                        "status": "ready",
                        "importance": "7.5",
                        "frozen": "true",
                        "frozen-until": "2027-01-01",
                        "depends-on": "c1, other",
                        "assignee": "t3-thread://v2/env-1/th-active",
                        "assignee-title": "Borislav",
                        "assignee-pending": "true",
                        "custom": "keepme",
                    },
                    "created_at": "2026-11-29T00:00:00Z",
                    "type_name": "TaskItem",
                }
            ),
        ),
    )
    # Legacy archived TaskItem -> preserves last_assignee_name, does NOT create live T3Thread
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "legacy-archived",
            "TaskItem",
            json.dumps(
                {
                    "id": "legacy-archived",
                    "parent_id": "p1",
                    "title": "Archived task",
                    "notes": "",
                    "rank": 3.0,
                    "collapsed": False,
                    "metadata": {
                        "status": "done",
                        "archived": "true",
                        "archived-at": "2026-11-20T00:00:00Z",
                        "assignee": "t3-thread://v2/env-1/th-dead",
                        "assignee-title": "OldAgent",
                    },
                    "created_at": "2026-11-19T00:00:00Z",
                    "type_name": "TaskItem",
                }
            ),
        ),
    )
    # Pure-tree TandemSuggestion should migrate into Suggestion; external-md should drop
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, ?, ?)",
        (
            "old-sugg-keep",
            "TandemSuggestion",
            json.dumps(
                {
                    "id": "old-sugg-keep",
                    "parent_id": SUGGESTIONS_ROOT_ID,
                    "title": "Move c1",
                    "note": "Reparent c1",
                    "rank": 1.0,
                    "left_delta_json": json.dumps(
                        {
                            "kind": "entity_delta",
                            "delta": {
                                "c1": [
                                    "c1",
                                    {"parent_id": "p1", "rank": 1.0},
                                    {"parent_id": TREE_ROOT_ID, "rank": 2.0},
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
    conn.commit()
    conn.close()

    # 4. Restart app and verify all migrations landed cleanly
    app2 = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app2) as client2:
        folders = {f["id"]: f for f in client2.get("/api/folders").json()}
        assert set(folders.keys()) == {"p1", "p2-legacy-proj"}
        assert folders["p1"]["title"] == "Pamet"
        assert folders["p1"]["description"] == "Folder desc"
        assert folders["p1"]["t3_project_id"] == "t3-proj-1"
        assert folders["p2-legacy-proj"]["type_name"] == "Folder"
        assert folders["p2-legacy-proj"]["done"] is False
        assert folders["p2-legacy-proj"]["depends_on"] == []

        items = {item["id"]: item for item in client2.get("/api/items").json()}
        assert set(items.keys()) == {"c1", "legacy-active", "legacy-archived"}
        assert items["c1"]["parent_id"] == "p1"
        assert items["c1"]["metadata"] == {"repo": "pamet"}

        act = items["legacy-active"]
        assert act["description"] == "Task details"
        assert act["status"] == "ready"
        assert act["importance"] == 7.5
        assert act["frozen"] is True
        assert act["frozen_until"] == "2027-01-01"
        assert act["depends_on"] == ["c1", "other"]
        assert act["metadata"] == {"custom": "keepme"}

        arch = items["legacy-archived"]
        assert arch["archived_at"] == "2026-11-20T00:00:00Z"
        assert arch["last_assignee_name"] == "OldAgent"

        agents = {a["id"]: a for a in client2.get("/api/agents").json()}
        assert set(agents.keys()) == {"th-active", "th-old"}
        assert agents["th-active"]["parent_id"] == "legacy-active"
        assert agents["th-active"]["name"] == "Borislav"
        assert agents["th-active"]["pending_dispatch"] is True
        assert agents["th-old"]["parent_id"] == BUFFER_ROOT_ID
        assert agents["th-old"]["name"] == "Old thread"
        assert "th-dead" not in agents

        notes = {n["id"]: n for n in client2.get("/api/notes").json()}
        assert {"b1", pushed_data["id"], "old-buf-task", "legacy-plain-note"} == set(notes.keys())
        assert notes["old-buf-task"]["content"] == {"text": "Legacy buffer task\n\nExtra details"}
        assert notes["old-buf-task"]["metadata"] == {"source": "quick"}
        assert notes["legacy-plain-note"]["created_at"] == "2026-11-28T00:00:00Z"
        assert notes["legacy-plain-note"]["modified_at"] == "2026-11-28T01:00:00Z"

        suggs = client2.get("/api/suggestions").json()
        assert [s["id"] for s in suggs] == ["old-sugg-keep"]
        assert suggs[0]["type_name"] == "Suggestion"
        assert suggs[0]["note"] == "Reparent c1"

    # 5. Reopen a third time to verify idempotency and Kanban persistence
    storage_check = StorageService(tmp_path)
    storage_check.start()
    try:
        loaded_col = storage_check.store.find_one(id=col.id)
        loaded_card = storage_check.store.find_one(id=card.id)
        assert isinstance(loaded_col, KanbanColumn) and loaded_col.title == "Doing"
        assert isinstance(loaded_card, KanbanCard) and loaded_card.parent_id == col.id
        assert isinstance(storage_check.store.find_one(id="p1"), Folder)
        assert isinstance(storage_check.store.find_one(id="p2-legacy-proj"), Folder)
        assert isinstance(storage_check.store.find_one(id="th-active"), T3Thread)
    finally:
        storage_check.stop()

    conn = sqlite3.connect(str(tmp_path / "triage_tree.db"))
    legacy_left = conn.execute(
        "SELECT COUNT(*) FROM entities WHERE type_name IN ('MarkdownDoc', 'ResourceNote', 'TandemSuggestion', 'Project')"
    ).fetchone()[0]
    conn.close()
    assert legacy_left == 0


def test_suggestions_tree_ops_same_id_promote_agent_rescue_and_mcp(tmp_path: Path) -> None:
    # 1. Seed a Project > TaskItem hierarchy, an Agent on the TaskItem, and a plain buffer Note
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        proj = client.post(
            "/api/folders",
            json={"title": "Existing Folder", "importance": 8.0, "frozen": False},
        ).json()
        child = client.post(
            "/api/items", json={"title": "Existing Child", "parent_id": proj["id"]}
        ).json()
        client.post(
            f"/api/items/{child['id']}/assign",
            json={"assignee": "t3-thread://v2/env-1/th-rescue", "assignee_title": "Rescued"},
        )
        buf_note = client.post(
            "/api/buffer",
            json={"text": "Raw buffer thought\nBody detail", "metadata": {"source": "quick"}},
        ).json()
        url_note = client.post(
            "/api/notes",
            json={
                "parent_id": BUFFER_ROOT_ID,
                "url": "https://example.com/chat-spec",
                "text": "Chat UI spec",
            },
        ).json()

        # 2. Verify triage_get_tree surfaces folders, agents, and buffer notes
        tree = client.get("/api/tree").json()
        assert tree["nodes"][0]["type_name"] == "Folder"
        assert tree["nodes"][0]["importance"] == 8.0
        assert tree["nodes"][0]["children"][0]["agent"]["id"] == "th-rescue"
        assert {b["id"] for b in tree["buffer"]} == {buf_note["id"], url_note["id"]}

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

        # 4. Create one atomic Suggestion via MCP that creates a Project, promotes the plain
        #    buffer Note IN-PLACE (same ID!) into a TaskItem, and moves the URL Note under the Project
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
                                "note": "Create Chat UI project and promote buffer note",
                                "tree_ops": [
                                    {
                                        "op": "create",
                                        "type_name": "Folder",
                                        "id": "proj-chat-ui",
                                        "parent_id": TREE_ROOT_ID,
                                        "title": "Chat UI",
                                        "depends_on": [child["id"]],
                                    },
                                    {
                                        "op": "promote",
                                        "id": buf_note["id"],
                                        "parent_id": "proj-chat-ui",
                                        "title": "Clean buffer thought",
                                        "metadata": {"repo": "chat-ui"},
                                    },
                                    {
                                        "op": "move",
                                        "id": url_note["id"],
                                        "parent_id": "proj-chat-ui",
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
        # Same-ID promotion means only 3 entities in the delta (no delete+create pair)
        assert set(delta_data.keys()) == {"proj-chat-ui", buf_note["id"], url_note["id"]}

        # 5. Edit suggestion note via PATCH, reject cyclic move, and verify delete rescues Agent to Project lobby
        patched = client.patch(
            f"/api/suggestions/{sugg['id']}",
            json={"note": "Refined rationale"},
        )
        assert patched.status_code == 200
        assert patched.json()["note"] == "Refined rationale"

        bad_cycle = client.post(
            "/api/suggestions",
            json={
                "note": "Bad cycle",
                "tree_ops": [{"op": "move", "id": proj["id"], "parent_id": child["id"]}],
            },
        )
        assert bad_cycle.status_code == 400

        del_sugg = client.post(
            "/api/suggestions",
            json={
                "note": "Delete child issue (rescues agent to project lobby)",
                "tree_ops": [{"op": "delete", "id": child["id"]}],
            },
        )
        assert del_sugg.status_code == 200
        del_delta_data = del_sugg.json()["delta"]
        assert set(del_delta_data.keys()) == {child["id"], "th-rescue"}

        # 5b. Assigning a T3 agent to a tree Note (even with a bookmark URL) auto-promotes it
        #     in-place (same ID, children intact, URL preserved in description)
        tree_note = client.post(
            "/api/notes",
            json={
                "parent_id": proj["id"],
                "text": "Light note\nMore context",
                "url": "https://example.com/spec",
            },
        ).json()
        sub_note = client.post(
            "/api/notes",
            json={"parent_id": tree_note["id"], "text": "Sub-thought"},
        ).json()
        assigned_note = client.post(
            f"/api/items/{tree_note['id']}/assign",
            json={"assignee": "t3-thread://v2/env-1/th-auto", "assignee_title": "AutoPromoter"},
        )
        assert assigned_note.status_code == 200
        promoted_body = assigned_note.json()
        assert promoted_body["id"] == tree_note["id"]
        assert promoted_body["type_name"] == "TaskItem"
        assert promoted_body["title"] == "Light note"
        assert promoted_body["description"] == "More context\n\nhttps://example.com/spec"
        assert promoted_body["agent"]["id"] == "th-auto"
        assert promoted_body["agent"]["parent_id"] == tree_note["id"]
        notes_after = {n["id"]: n for n in client.get("/api/notes").json()}
        assert tree_note["id"] not in notes_after
        assert notes_after[sub_note["id"]]["parent_id"] == tree_note["id"]

    # 6. Apply both deltas atomically and verify same-ID Note->TaskItem promotion + undo + Agent rescue
    storage = StorageService(tmp_path)
    storage.start()
    try:
        stored_sugg = storage.store.find_one(id=sugg["id"])
        assert isinstance(stored_sugg, Suggestion)
        move_delta = Delta.from_data(stored_sugg.delta)
        storage.store.apply_delta(move_delta)

        new_proj = storage.store.find_one(id="proj-chat-ui")
        promoted = storage.store.find_one(id=buf_note["id"])
        moved_url = storage.store.find_one(id=url_note["id"])
        assert isinstance(new_proj, Folder)
        assert new_proj.depends_on == [child["id"]]
        assert isinstance(promoted, TaskItem)
        assert promoted.parent_id == "proj-chat-ui"
        assert promoted.title == "Clean buffer thought"
        assert promoted.description == "Body detail"
        assert promoted.metadata == {"source": "quick", "repo": "chat-ui"}
        assert isinstance(moved_url, Note) and moved_url.parent_id == "proj-chat-ui"

        # Undo restores original buffer Note with the exact same ID!
        storage.store.apply_delta(move_delta.reversed())
        restored_buf = storage.store.find_one(id=buf_note["id"])
        restored_url = storage.store.find_one(id=url_note["id"])
        assert isinstance(restored_buf, Note)
        assert restored_buf.parent_id == BUFFER_ROOT_ID
        assert restored_buf.text == "Raw buffer thought\nBody detail"
        assert restored_buf.metadata == {"source": "quick"}
        assert isinstance(restored_url, Note) and restored_url.parent_id == BUFFER_ROOT_ID
        assert storage.store.find_one(id="proj-chat-ui") is None

        # Apply child deletion and verify agent is rescued to parent Project lobby (not deleted!)
        del_delta = Delta.from_data(del_delta_data)
        storage.store.apply_delta(del_delta)
        assert storage.store.find_one(id=child["id"]) is None
        rescued_agent = storage.store.find_one(id="th-rescue")
        assert isinstance(rescued_agent, T3Thread)
        assert rescued_agent.parent_id == proj["id"]
    finally:
        storage.stop()


def test_settings_config_store_ws_and_fs_persistence(tmp_path: Path) -> None:
    # Seed settings.json with an extra unknown field to verify round-trip preservation
    settings_path = tmp_path / "settings.json"
    settings_path.write_text(
        json.dumps({"thread_open_target": "triage-tree", "future_flag": 42}),
        encoding="utf-8",
    )

    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        with client.websocket_connect("/config/store/ws") as ws:
            init = ws.receive_json()
            assert init["type"] == "full_state"
            settings_ent = next(e for e in init["entities"] if e["id"] == "user-settings")
            assert settings_ent["type_name"] == "UserSettings"
            assert settings_ent["thread_open_target"] == "triage-tree"

            # Apply a SivKit delta over /config/store/ws switching open target to "t3"
            ws.send_json(
                {
                    "type": "delta",
                    "seq": 1,
                    "base_seq": init["seq"],
                    "delta": {
                        "user-settings": [
                            "user-settings",
                            {"thread_open_target": "triage-tree"},
                            {"thread_open_target": "t3"},
                        ]
                    },
                }
            )
            ack = ws.receive_json()
            assert ack["type"] == "ack" and ack["seq"] == 1

    # Lifespan shutdown flushes settings.json; verify persisted content and unknown field
    persisted = json.loads(settings_path.read_text(encoding="utf-8"))
    assert persisted["thread_open_target"] == "t3"
    assert persisted["future_flag"] == 42

    # Fresh app instance reloads the persisted value into /config/store/ws
    app2 = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app2) as client2:
        with client2.websocket_connect("/config/store/ws") as ws2:
            init2 = ws2.receive_json()
            settings_ent2 = next(e for e in init2["entities"] if e["id"] == "user-settings")
            assert settings_ent2["thread_open_target"] == "t3"


def test_periodic_rollover_history_and_sqlite_backfill(tmp_path: Path) -> None:
    from triage_tree_server.model.periodic import (
        compute_period_rollover,
        upcoming_periodic_due_date,
    )

    # 1. Cadence anchor preservation for early, late monthly, and biweekly weekday completions
    # Early completion waits until after current next_due's cycle ends
    assert upcoming_periodic_due_date("1w", "2026-04-25", "2026-04-20") == "2026-05-02"
    # Late monthly completion anchored on Jan 31 jumps past Mar 5 to Mar 31 (no day drift)
    assert upcoming_periodic_due_date("1m", "2026-01-31", "2026-03-05") == "2026-03-31"
    # Biweekly Mon/Fri anchored on 2026-04-06 (Mon): completing late on 2026-04-14 (off-week Tue)
    # lands on the next scheduled bucket's Monday (2026-04-20)
    assert upcoming_periodic_due_date("2w", "2026-04-06", "2026-04-14", "1,5") == "2026-04-20"
    # Before rollover date, compute_period_rollover is a no-op
    assert (
        compute_period_rollover(
            status="done",
            period="1w",
            period_days=None,
            next_due="2026-04-25",
            last_done="2026-04-20",
            period_history=[],
            today="2026-05-01",
        )
        is None
    )

    # 2. Seed SQLite with a pre-migration TaskItem row lacking `period_history`
    storage = StorageService(tmp_path)
    storage.start()
    created = storage.add_item(
        parent_id=TREE_ROOT_ID,
        title="Weekly review",
        period="1w",
        next_due="2025-04-10",
        status="done",
    )
    storage.stop()

    conn = sqlite3.connect(str(tmp_path / "triage_tree.db"))
    raw = json.loads(
        conn.execute("SELECT data_json FROM entities WHERE id = ?", (created.id,)).fetchone()[0]
    )
    raw.pop("period_history", None)
    raw["last_done"] = "2025-04-09"
    conn.execute(
        "UPDATE entities SET data_json = ? WHERE id = ?",
        (json.dumps(raw), created.id),
    )
    # Also seed a pre-migration T3Thread row missing additive defaulted fields
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, 'T3Thread', ?)",
        (
            "t3-legacy-row",
            json.dumps(
                {
                    "id": "t3-legacy-row",
                    "parent_id": created.id,
                    "name": "Daniela",
                    "display_state": "settled",
                    "pending_dispatch": True,
                    "rank": 1.0,
                    "metadata": {},
                    "created_at": "2026-12-02T21:59:22.826460+00:00",
                    "environment_id": "env-1",
                    "t3_project_id": "proj-1",
                    "raw_status": "completed",
                    "settled": True,
                    "unread": False,
                    "archived": False,
                    "pinned": False,
                    "is_subagent": False,
                    "is_running": False,
                    "snoozed_until": None,
                    "pending_request": None,
                    "updated_at": "2026-12-03T01:20:16.015Z",
                    "type_name": "T3Thread",
                }
            ),
        ),
    )
    conn.commit()
    conn.close()

    # 3. Restart storage: legacy rows backfill missing defaults, and rollover fires on startup
    storage2 = StorageService(tmp_path)
    storage2.start()
    try:
        thread = storage2.store.find_one(id="t3-legacy-row")
        assert isinstance(thread, T3Thread)
        assert thread.active_in_t3 is False
        assert thread.context_used_tokens is None
        assert thread.context_max_tokens is None

        item = storage2.store.find_one(id=created.id)
        assert isinstance(item, TaskItem)
        assert item.status == "ready"
        assert item.next_due == "2025-04-17"
        assert item.last_done == "2025-04-09"
        assert item.period_history == [{"due": "2025-04-10", "completed_at": "2025-04-09"}]

        # Repeated rollover calls while open are idempotent
        assert storage2.rollover_periodic_items(today="2025-04-20") == 0

        # Complete the new cycle on 2025-04-18 -> stays done before 2025-04-24, rolls over on 2025-04-24
        storage2.store.apply_delta(
            Delta.from_data(
                {
                    item.id: [
                        item.id,
                        {"status": item.status, "last_done": item.last_done},
                        {"status": "done", "last_done": "2025-04-18"},
                    ]
                }
            )
        )
        assert storage2.rollover_periodic_items(today="2025-04-23") == 0
        mid = storage2.store.find_one(id=created.id)
        assert isinstance(mid, TaskItem) and mid.status == "done" and mid.next_due == "2025-04-17"

        assert storage2.rollover_periodic_items(today="2025-04-24") == 1
        rolled = storage2.store.find_one(id=created.id)
        assert isinstance(rolled, TaskItem)
        assert rolled.status == "ready"
        assert rolled.next_due == "2025-04-24"
        assert rolled.last_done == "2025-04-18"
        assert rolled.period_history == [
            {"due": "2025-04-10", "completed_at": "2025-04-09"},
            {"due": "2025-04-17", "completed_at": "2025-04-18"},
        ]
    finally:
        storage2.stop()


def test_set_issue_status_rest_and_mcp_workflow(tmp_path: Path) -> None:
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        # 1. Seed a frozen TaskItem and a plain tree Note
        issue = client.post(
            "/api/items",
            json={"title": "Impl status flow", "frozen": True, "frozen_until": "2026-12-30"},
        ).json()
        tree_note = client.post(
            "/api/notes",
            json={"text": "Quick note idea\nDetails here"},
        ).json()

        # 2. REST PATCH transitions frozen issue -> in-progress (clears frozen, keeps frozen_until)
        r1 = client.patch(f"/api/items/{issue['id']}/status", json={"status": "in-progress"})
        assert r1.status_code == 200
        body1 = r1.json()
        assert body1["status"] == "in-progress"
        assert body1["frozen"] is False
        assert body1["frozen_until"] == "2026-12-30"

        # 3. MCP triage_set_issue_status transitions to testing-needed, then done (clears frozen_until)
        mcp_testing = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "triage_set_issue_status",
                    "arguments": {"item_id": issue["id"], "status": "testing-needed"},
                },
            },
        )
        assert mcp_testing.status_code == 200
        assert mcp_testing.json()["result"]["isError"] is False
        assert json.loads(mcp_testing.json()["result"]["content"][0]["text"])["status"] == "testing-needed"

        r_done = client.patch(f"/api/items/{issue['id']}/status", json={"status": "done"})
        assert r_done.status_code == 200
        assert r_done.json()["status"] == "done"
        assert r_done.json()["frozen_until"] is None

        # 4. Setting status on a Note auto-promotes it in-place (same ID) to TaskItem
        r_prom = client.patch(f"/api/items/{tree_note['id']}/status", json={"status": "in-progress"})
        assert r_prom.status_code == 200
        prom = r_prom.json()
        assert prom["id"] == tree_note["id"]
        assert prom["type_name"] == "TaskItem"
        assert prom["status"] == "in-progress"
        assert prom["title"] == "Quick note idea"

        # 5. Guardrails: invalid status (400) and missing id (404)
        assert (
            client.patch(f"/api/items/{issue['id']}/status", json={"status": "bogus"}).status_code
            == 400
        )
        assert client.patch("/api/items/nonexistent/status", json={"status": "done"}).status_code == 404



