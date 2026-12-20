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


def test_buffer_capture_routes_only_to_a_unique_project(tmp_path: Path) -> None:
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        # A plain folder and a Buffer project with the same title are ignored.
        client.post("/api/folders", json={"title": "SivKit"}).raise_for_status()
        buffer_project = client.post(
            "/api/folders",
            json={"title": "SivKit", "is_project": True, "parent_id": BUFFER_ROOT_ID},
        ).raise_for_status().json()
        project = client.post("/api/folders", json={"title": "SivKit", "is_project": True}).json()
        capture = "sivkit: Fix sync; Keep the title intact; preserve this too."
        item = client.post("/api/buffer", json={"text": capture}).json()
        assert item["type_name"] == "TaskItem" and item["parent_id"] == project["id"]
        assert item["title"] == "Fix sync"
        assert item["description"] == "Keep the title intact; preserve this too."
        assert item["status"] == ""
        title_only = client.post("/api/buffer", json={"text": "SivKit: test"}).json()
        assert title_only["type_name"] == "TaskItem" and title_only["parent_id"] == project["id"]
        assert title_only["title"] == "test" and title_only["description"] == ""
        assert [node["id"] for node in client.get("/api/tree").json()["buffer"]] == [buffer_project["id"]]

        # Unknown, ambiguous, and malformed captures keep their original text.
        client.post("/api/folders", json={"title": "SIVKIT", "is_project": True}).raise_for_status()
        for text in ("Unknown: Fix sync; Details", capture, "SivKit: ; Missing title"):
            note = client.post("/api/buffer", json={"text": text}).json()
            assert note["type_name"] == "Note" and note["parent_id"] == BUFFER_ROOT_ID
            assert note["content"]["text"] == text


def test_buffer_capture_nested_folders_and_state_tags(tmp_path: Path) -> None:
    # Seed TriageTree project + an archived OldUI child folder so SQLite loads it into the app.
    seed_storage = StorageService(tmp_path)
    seed_storage.start()
    try:
        tt_seed = seed_storage.add_folder("TriageTree", is_project=True)
        seed_storage.add_folder(
            "OldUI", parent_id=tt_seed.id, archived_at="2026-12-01T00:00:00+00:00"
        )
    finally:
        seed_storage.stop()

    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        tt = {"id": tt_seed.id}
        ui = client.post("/api/folders", json={"title": "UI", "parent_id": tt["id"]}).json()
        modals = client.post("/api/folders", json={"title": "Modals", "parent_id": ui["id"]}).json()

        # Nested project under a plain root folder + a standalone plain root folder.
        secondary = client.post("/api/folders", json={"title": "Secondary"}).json()
        recorder = client.post(
            "/api/folders",
            json={"title": "DesktopRecorder", "is_project": True, "parent_id": secondary["id"]},
        ).json()
        audio = client.post(
            "/api/folders", json={"title": "Audio", "parent_id": recorder["id"]}
        ).json()
        vii = client.post("/api/folders", json={"title": "Vii"}).json()
        research = client.post("/api/folders", json={"title": "Research", "parent_id": vii["id"]}).json()

        # 1. Example from issue: TriageTree:UI: item [ready]
        r1 = client.post("/api/buffer", json={"text": "TriageTree:UI: item [ready]"}).json()
        assert r1["type_name"] == "TaskItem"
        assert r1["parent_id"] == ui["id"]
        assert r1["title"] == "item"
        assert r1["description"] == ""
        assert r1["status"] == "ready"
        assert r1["frozen"] is False

        # 2. Deeper nesting + case-insensitivity + spaces around colons + description + state tag
        r2 = client.post(
            "/api/buffer",
            json={"text": "triagetree : ui : modals : Close on Escape [in progress]; Respect dirty form"},
        ).json()
        assert r2["type_name"] == "TaskItem"
        assert r2["parent_id"] == modals["id"]
        assert r2["title"] == "Close on Escape"
        assert r2["description"] == "Respect dirty form"
        assert r2["status"] == "in-progress"

        # 3. Leading state tag, trailing description state tag, aliases, and combined [ready] [hot]
        r3 = client.post("/api/buffer", json={"text": "TriageTree:UI: [qa] Check contrast [hot]"}).json()
        assert r3["parent_id"] == ui["id"]
        assert r3["title"] == "Check contrast"
        assert r3["status"] == "qa-needed"
        assert r3["metadata"].get("hot") == "true"
        assert r3["frozen"] is False

        r4 = client.post(
            "/api/buffer",
            json={"text": "TriageTree:UI: Keyboard focus; Verify tab order [review]"},
        ).json()
        assert r4["parent_id"] == ui["id"]
        assert r4["title"] == "Keyboard focus"
        assert r4["description"] == "Verify tab order"
        assert r4["status"] == "review-needed"

        r5 = client.post(
            "/api/buffer",
            json={"text": "TriageTree:UI: Defer animation [frozen]"},
        ).json()
        assert r5["parent_id"] == ui["id"]
        assert r5["title"] == "Defer animation"
        assert r5["status"] == ""
        assert r5["frozen"] is True
        assert "hot" not in r5["metadata"]

        r6 = client.post(
            "/api/buffer",
            json={"text": "TriageTree:UI: Clean draft [draft]; [done]"},
        ).json()
        assert r6["parent_id"] == ui["id"]
        assert r6["title"] == "Clean draft"
        assert r6["description"] == ""
        assert r6["status"] == "done"

        # 4. Nested project reachable both directly and through its root folder; plain root folder works
        r7 = client.post(
            "/api/buffer", json={"text": "DesktopRecorder:Audio: Fix clipping [wip]"}
        ).json()
        assert r7["parent_id"] == audio["id"]
        assert r7["title"] == "Fix clipping"
        assert r7["status"] == "in-progress"

        r8 = client.post(
            "/api/buffer", json={"text": "Secondary:DesktopRecorder:Audio: Add mic gain [rejected]"}
        ).json()
        assert r8["parent_id"] == audio["id"]
        assert r8["title"] == "Add mic gain"
        assert r8["status"] == "rejected"

        r9 = client.post(
            "/api/buffer", json={"text": "Vii:Research: Read paper [ready]"}
        ).json()
        assert r9["parent_id"] == research["id"]
        assert r9["title"] == "Read paper"
        assert r9["status"] == "ready"

        # 5. Colons inside title/description, semicolon guards, and non-tag brackets are preserved
        r10 = client.post(
            "/api/buffer",
            json={"text": "TriageTree:UI: Fix error: timeout [v2] [ready]; url: https://example.com"},
        ).json()
        assert r10["parent_id"] == ui["id"]
        assert r10["title"] == "Fix error: timeout [v2]"
        assert r10["description"] == "url: https://example.com"
        assert r10["status"] == "ready"

        r11 = client.post(
            "/api/buffer",
            json={"text": "TriageTree: Allow [ready] badge in buffer; [ready] stays in description"},
        ).json()
        assert r11["parent_id"] == tt["id"]
        assert r11["title"] == "Allow [ready] badge in buffer"
        assert r11["description"] == "[ready] stays in description"
        assert r11["status"] == ""

        r12 = client.post(
            "/api/buffer",
            json={"text": "TriageTree:UI: array[done]; UI: keep colon after semicolon"},
        ).json()
        assert r12["parent_id"] == ui["id"]
        assert r12["title"] == "array[done]"
        assert r12["description"] == "UI: keep colon after semicolon"
        assert r12["status"] == ""

        # Archived subfolder is not descended into (stays as literal title under parent)
        r13 = client.post(
            "/api/buffer", json={"text": "TriageTree:OldUI: Legacy tweak"}
        ).json()
        assert r13["type_name"] == "TaskItem"
        assert r13["parent_id"] == tt["id"]
        assert r13["title"] == "OldUI: Legacy tweak"

        # 6. Non-root plain folder, tag-only titles, plain notes, and ambiguous child folders stay in Buffer
        for text in (
            "UI: stray capture",
            "TriageTree: [ready]",
            "TriageTree:UI: [ready]",
            "Vii:Research: [ready]",
            "Plain buffer note [ready]",
        ):
            note = client.post("/api/buffer", json={"text": text}).json()
            assert note["type_name"] == "Note" and note["parent_id"] == BUFFER_ROOT_ID
            assert note["content"]["text"] == text

        client.post("/api/folders", json={"title": "ui", "parent_id": tt["id"]}).raise_for_status()
        ambig = client.post(
            "/api/buffer", json={"text": "TriageTree:UI: Ambiguous child [ready]"}
        ).json()
        assert ambig["type_name"] == "Note" and ambig["parent_id"] == BUFFER_ROOT_ID
        assert ambig["content"]["text"] == "TriageTree:UI: Ambiguous child [ready]"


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
        assert act["leeway_until"] == "2027-01-01"
        assert "frozen_until" not in act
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
    # Seed settings.json with legacy "triage-tree" target + unknown field to verify migration & preservation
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
            assert settings_ent["thread_open_target"] == "vii"
            assert settings_ent["theme_preference"] == "auto"
            assert settings_ent["default_t3_project_id"] is None

            # Apply a SivKit delta over /config/store/ws updating open target, theme, and default T3 workspace
            ws.send_json(
                {
                    "type": "delta",
                    "seq": 1,
                    "base_seq": init["seq"],
                    "delta": {
                        "user-settings": [
                            "user-settings",
                            {
                                "thread_open_target": "vii",
                                "theme_preference": "auto",
                                "default_t3_project_id": None,
                            },
                            {
                                "thread_open_target": "t3",
                                "theme_preference": "dark",
                                "default_t3_project_id": "t3-proj-1",
                            },
                        ]
                    },
                }
            )
            ack = ws.receive_json()
            assert ack["type"] == "ack" and ack["seq"] == 1

    # Lifespan shutdown flushes settings.json; verify persisted content and unknown field
    persisted = json.loads(settings_path.read_text(encoding="utf-8"))
    assert persisted["thread_open_target"] == "t3"
    assert persisted["theme_preference"] == "dark"
    assert persisted["default_t3_project_id"] == "t3-proj-1"
    assert persisted["future_flag"] == 42

    # Fresh app instance reloads the persisted value into /config/store/ws
    app2 = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app2) as client2:
        with client2.websocket_connect("/config/store/ws") as ws2:
            init2 = ws2.receive_json()
            settings_ent2 = next(e for e in init2["entities"] if e["id"] == "user-settings")
            assert settings_ent2["thread_open_target"] == "t3"
            assert settings_ent2["theme_preference"] == "dark"
            assert settings_ent2["default_t3_project_id"] == "t3-proj-1"


def test_periodic_spawn_host_and_sqlite_migration(tmp_path: Path) -> None:
    import attrs
    from triage_tree_server.model.periodic import (
        compute_periodic_current_due,
        compute_periodic_schedule,
        previous_periodic_due_date,
    )

    # 1. Pure schedule math: 2d, weekly weekdays, monthly clamping, and anchor gating
    s2d = compute_periodic_schedule("2d", None, anchor="2026-12-05", today="2026-12-05")
    assert s2d is not None and s2d.current == "2026-12-05" and s2d.next == "2026-12-07"
    s2d_mid = compute_periodic_schedule("2d", None, anchor="2026-12-05", today="2026-12-06")
    assert s2d_mid is not None and s2d_mid.current == "2026-12-05" and s2d_mid.next == "2026-12-07"
    sw = compute_periodic_schedule("1w", "1,2,3,4,5", anchor="2026-12-05", today="2026-12-05")
    assert sw is not None and sw.current == "2026-12-04" and sw.next == "2026-12-07"
    sm = compute_periodic_schedule("1m", None, anchor="2026-01-31", today="2026-03-05")
    assert sm is not None and sm.current == "2026-02-28" and sm.next == "2026-03-31"
    assert previous_periodic_due_date("2w", "2026-04-20", "1,5") == "2026-04-10"
    assert (
        compute_periodic_current_due(
            is_periodic=True,
            period="1w",
            period_days=None,
            period_anchor="2026-05-02",
            today="2026-05-01",
        )
        is None
    )

    # 2. Seed SQLite with a legacy periodic TaskItem row + a legacy T3Thread row
    storage = StorageService(tmp_path)
    storage.start()
    proj = storage.add_folder(title="Ops", is_project=True)
    storage.stop()

    conn = sqlite3.connect(str(tmp_path / "triage_tree.db"))
    legacy_periodic_id = "legacy-periodic-1"
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, 'TaskItem', ?)",
        (
            legacy_periodic_id,
            json.dumps(
                {
                    "id": legacy_periodic_id,
                    "parent_id": proj.id,
                    "rank": 1.0,
                    "created_at": "2025-04-01T00:00:00+00:00",
                    "title": "Weekly review",
                    "description": "Review metrics",
                    "status": "done",
                    "importance": 6.5,
                    "tomatoes": 0,
                    "frozen": False,
                    "frozen_until": None,
                    "frozen_since": None,
                    "period": "1w",
                    "period_days": None,
                    "next_due": "2025-04-10",
                    "last_done": "2025-04-09",
                    "depends_on": [],
                    "human_assignee": None,
                    "last_assignee_name": None,
                    "private": False,
                    "archived_at": None,
                    "external_ref": None,
                    "metadata": {},
                    "type_name": "TaskItem",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, 'T3Thread', ?)",
        (
            "t3-legacy-row",
            json.dumps(
                {
                    "id": "t3-legacy-row",
                    "parent_id": proj.id,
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
    conn.execute(
        "INSERT INTO entities (id, type_name, data_json) VALUES (?, 'Suggestion', ?)",
        (
            "sugg-legacy-leeway",
            json.dumps(
                {
                    "id": "sugg-legacy-leeway",
                    "parent_id": SUGGESTIONS_ROOT_ID,
                    "delta_json": json.dumps(
                        {
                            "sugg-new-item": [
                                "sugg-new-item",
                                {},
                                {
                                    "id": "sugg-new-item",
                                    "parent_id": proj.id,
                                    "rank": 9.0,
                                    "created_at": "2026-04-01T00:00:00Z",
                                    "title": "Suggested task",
                                    "description": "",
                                    "status": "ready",
                                    "importance": 5.0,
                                    "tomatoes": 0,
                                    "frozen": False,
                                    "frozen_until": "2026-04-10",
                                    "frozen_since": "2026-04-01",
                                    "depends_on": [],
                                    "human_assignee": None,
                                    "last_assignee_name": None,
                                    "private": False,
                                    "archived_at": None,
                                    "external_ref": None,
                                    "metadata": {},
                                    "type_name": "TaskItem",
                                },
                            ],
                            "sugg-legacy-folder": [
                                "sugg-legacy-folder",
                                {},
                                {
                                    "id": "sugg-legacy-folder",
                                    "parent_id": proj.id,
                                    "rank": 10.0,
                                    "created_at": "2026-04-01T00:00:00Z",
                                    "title": "Legacy Periodic Folder",
                                    "description": "",
                                    "is_project": False,
                                    "is_periodic": True,
                                    "period": "1w",
                                    "period_days": None,
                                    "period_anchor": "2026-04-01",
                                    "period_leeway": "3d",
                                    "done": False,
                                    "importance": None,
                                    "frozen": True,
                                    "leeway_until": None,
                                    "leeway_since": None,
                                    "depends_on": [],
                                    "t3_project_id": None,
                                    "background": None,
                                    "private": False,
                                    "archived_at": None,
                                    "metadata": {},
                                    "type_name": "Folder",
                                },
                            ],
                        }
                    ),
                    "note": "Legacy suggestion with frozen_until and period_leeway",
                    "rank": 1.0,
                    "created_at": "2026-04-01T00:00:00Z",
                    "type_name": "Suggestion",
                }
            ),
        ),
    )
    conn.execute(
        "UPDATE entities SET data_json = json_set(data_json, '$.period_leeway', '3d') WHERE id = ?",
        (proj.id,),
    )
    conn.commit()
    conn.close()

    # 3. Restart storage: legacy periodic TaskItem migrates to Periodic Folder (period_anchor),
    #    legacy Suggestion deltas rewrite frozen_until/since -> leeway_until/since,
    #    and startup spawns ONLY the single current cycle occurrence (no historical backlog flood)
    storage2 = StorageService(tmp_path)
    storage2.start()
    try:
        from sivkit.storage.delta import Delta

        sugg_row = storage2.store.find_one(id="sugg-legacy-leeway")
        assert sugg_row is not None
        migrated_delta = Delta.from_data(json.loads(sugg_row.delta_json))
        storage2.store.apply_delta(migrated_delta)
        applied_item = storage2.store.find_one(id="sugg-new-item")
        assert isinstance(applied_item, TaskItem)
        assert applied_item.leeway_until == "2026-04-10"
        assert applied_item.leeway_since == "2026-04-01"
        applied_folder = storage2.store.find_one(id="sugg-legacy-folder")
        assert isinstance(applied_folder, Folder)
        assert applied_folder.is_periodic is True

        thread = storage2.store.find_one(id="t3-legacy-row")
        assert isinstance(thread, T3Thread)
        assert not hasattr(thread, "active_in_t3")
        assert thread.context_used_tokens is None
        assert thread.context_max_tokens is None

        migrated = storage2.store.find_one(id=legacy_periodic_id)
        assert isinstance(migrated, Folder)
        assert migrated.is_periodic is True
        assert migrated.period == "1w"
        assert migrated.period_anchor == "2025-04-10"
        spawned_from_legacy = [
            t
            for t in storage2.store.find(type=TaskItem, parent_id=proj.id)
            if isinstance(t, TaskItem) and t.metadata.get("periodic-host") == legacy_periodic_id
        ]
        assert len(spawned_from_legacy) == 1
        assert spawned_from_legacy[0].importance == 6.5
        assert spawned_from_legacy[0].metadata.get("periodic-occ")
        assert spawned_from_legacy[0].leeway_until is None
        assert spawned_from_legacy[0].leeway_since is None

        # 4. Purely derived template-children spawn (no auto leeway), archive suppression, delete-to-respawn, and next cycle
        # Freeze legacy host so synthetic `today` dates below only exercise `host`
        storage2.store.update_one(attrs.evolve(migrated, frozen=True))
        host = storage2.add_folder(
            title="Monthly checklist",
            parent_id=proj.id,
            is_periodic=True,
            period="1m",
            period_anchor="2026-04-01",
            importance=7.0,
        )
        tpl_folder = storage2.add_folder(title="Monthly run", parent_id=host.id)
        tpl_a = storage2.add_item(title="Export invoices", parent_id=tpl_folder.id, importance=8.0)
        tpl_b = storage2.add_item(
            title="Send summary",
            parent_id=tpl_folder.id,
            depends_on=[tpl_a.id],
            metadata={"periodic-leeway": "1 w"},
        )
        tpl_c = storage2.add_item(
            title="Optional cleanup",
            parent_id=tpl_folder.id,
        )

        # Before anchor date -> no auto-spawn
        assert storage2.spawn_periodic_items(today="2026-03-31") == 0
        # On anchor date -> spawns deep-copied Folder into proj right after host without mutating period_anchor
        assert storage2.spawn_periodic_items(today="2026-04-01") == 1
        updated_host = storage2.store.find_one(id=host.id)
        assert isinstance(updated_host, Folder) and updated_host.period_anchor == "2026-04-01"

        spawned_folders = [
            f
            for f in storage2.store.find(type=Folder, parent_id=proj.id)
            if isinstance(f, Folder) and f.metadata.get("periodic-host") == host.id
        ]
        assert len(spawned_folders) == 1
        sf = spawned_folders[0]
        assert sf.title == "Monthly run (01.04.2026)"
        assert sf.metadata.get("periodic-occ") == "2026-04-01"
        assert sf.is_periodic is False
        assert sf.rank > updated_host.rank

        spawned_kids = sorted(
            (t for t in storage2.store.find(type=TaskItem, parent_id=sf.id) if isinstance(t, TaskItem)),
            key=lambda t: t.rank,
        )
        assert [k.title for k in spawned_kids] == [
            "Export invoices",
            "Send summary",
            "Optional cleanup",
        ]
        assert spawned_kids[0].importance == 8.0
        assert spawned_kids[1].importance is None  # inherits host multiplier folded onto spawned folder sf
        assert sf.importance == 7.0
        # Spawned periodic items never get automatic leeway; only explicit leeway applies
        for kid in spawned_kids:
            assert kid.leeway_since is None
            assert kid.leeway_until is None
            assert "periodic-leeway" not in kid.metadata
            assert "leeway-override" not in kid.metadata
        assert spawned_kids[1].depends_on == [spawned_kids[0].id]  # internal dep remapped!
        assert spawned_kids[0].id != tpl_a.id and spawned_kids[1].id != tpl_b.id

        # Repeated spawn check in same cycle is a no-op, EVEN AFTER archiving the spawned Folder!
        assert storage2.spawn_periodic_items(today="2026-04-15") == 0
        storage2.store.update_one(attrs.evolve(sf, archived_at="2026-04-10T00:00:00Z"))
        assert storage2.spawn_periodic_items(today="2026-04-20") == 0

        # Hard-deleting the spawned occurrence allows late spawn on Apr 20 using occ_iso=Apr 1 (not Apr 20!)
        for n in [*spawned_kids, sf]:
            storage2.store.remove_one(n)
        assert storage2.spawn_periodic_items(today="2026-04-20") == 1
        late_sf = next(
            f
            for f in storage2.store.find(type=Folder, parent_id=proj.id)
            if isinstance(f, Folder)
            and f.metadata.get("periodic-host") == host.id
            and f.metadata.get("periodic-occ") == "2026-04-01"
        )
        late_a = next(
            t
            for t in storage2.store.find(type=TaskItem, parent_id=late_sf.id)
            if isinstance(t, TaskItem) and t.title == "Export invoices"
        )
        assert late_a.leeway_since is None
        assert late_a.leeway_until is None

        # Next cycle (May 1) spawns a fresh May occurrence cleanly
        assert storage2.spawn_periodic_items(today="2026-05-01") == 1
    finally:
        storage2.stop()


def test_set_issue_status_rest_and_mcp_workflow(tmp_path: Path) -> None:
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        # 1. Seed a frozen TaskItem and a plain tree Note
        issue = client.post(
            "/api/items",
            json={"title": "Impl status flow", "frozen": True, "leeway_until": "2026-12-30"},
        ).json()
        tree_note = client.post(
            "/api/notes",
            json={"text": "Quick note idea\nDetails here"},
        ).json()

        # 2. REST PATCH transitions frozen issue -> in-progress (clears frozen, keeps leeway_until)
        r1 = client.patch(f"/api/items/{issue['id']}/status", json={"status": "in-progress"})
        assert r1.status_code == 200
        body1 = r1.json()
        assert body1["status"] == "in-progress"
        assert body1["frozen"] is False
        assert body1["leeway_until"] == "2026-12-30"

        # 3. MCP triage_set_issue_status transitions to qa-needed, then done (clears leeway_until)
        mcp_qa = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "triage_set_issue_status",
                    "arguments": {"item_id": issue["id"], "status": "qa-needed"},
                },
            },
        )
        assert mcp_qa.status_code == 200
        assert mcp_qa.json()["result"]["isError"] is False
        assert json.loads(mcp_qa.json()["result"]["content"][0]["text"])["status"] == "qa-needed"

        r_done = client.patch(f"/api/items/{issue['id']}/status", json={"status": "done"})
        assert r_done.status_code == 200
        assert r_done.json()["status"] == "done"
        assert r_done.json()["leeway_until"] is None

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


def test_blob_upload_serve_and_project_background_persistence(tmp_path: Path) -> None:
    png_bytes = (
        b"\x89PNG\r\n\x1a\n"
        b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
        b"\x00\x00\x00\x0cIDATx\x9cc```\x00\x00\x00\x04\x00\x01\xf6\x178U"
        b"\x00\x00\x00\x00IEND\xaeB`\x82"
    )
    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        # 1. Reject empty body, unsupported format, and non-loopback Origin
        assert client.post("/api/blobs", content=b"").status_code == 400
        assert (
            client.post(
                "/api/blobs",
                content=b"<html>not an image</html>",
                headers={"Content-Type": "text/html"},
            ).status_code
            == 415
        )
        assert (
            client.post(
                "/api/blobs",
                content=png_bytes,
                headers={"Content-Type": "image/png", "Origin": "https://evil.example"},
            ).status_code
            == 403
        )

        # 2. Upload valid PNG, verify deduplication and immutable serving
        up1 = client.post("/api/blobs", content=png_bytes, headers={"Content-Type": "image/png"})
        assert up1.status_code == 200
        info = up1.json()
        blob_path = info["blob_path"]
        assert blob_path.endswith(".png")
        assert info["mime_type"] == "image/png"
        assert info["size"] == len(png_bytes)

        up2 = client.post("/api/blobs", content=png_bytes, headers={"Content-Type": "image/png"})
        assert up2.status_code == 200
        assert up2.json()["blob_path"] == blob_path

        fetched = client.get(f"/api/blobs/{blob_path}")
        assert fetched.status_code == 200
        assert fetched.content == png_bytes
        assert fetched.headers["content-type"] == "image/png"
        assert "immutable" in fetched.headers["cache-control"]
        assert fetched.headers["x-content-type-options"] == "nosniff"

        # 3. Missing or invalid blob paths fail cleanly
        assert client.get("/api/blobs/00/0000000000000000.png").status_code == 404
        assert client.get("/api/blobs/00/not-an-image.txt").status_code == 404

        # 4. Both Project folders and plain Folders persist background
        bg_payload = {
            "blob": blob_path,
            "pos_x": 50,
            "pos_y": 35,
            "zoom": 1.4,
            "dim": None,
            "tone": "auto",
            "auto_dim": 0.32,
            "auto_tone": "dark",
        }
        proj = client.post(
            "/api/folders",
            json={"title": "Banner Project", "is_project": True, "background": bg_payload},
        ).json()
        assert proj["background"] == bg_payload

        plain = client.post(
            "/api/folders",
            json={"title": "Plain Folder", "is_project": False, "background": bg_payload},
        ).json()
        assert plain["background"] == bg_payload

    # 5. Restart app against same SQLite DB and verify Project + plain Folder backgrounds & blob survive
    app2 = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app2) as client2:
        folders = {f["id"]: f for f in client2.get("/api/folders").json()}
        assert folders[proj["id"]]["background"] == bg_payload
        assert folders[plain["id"]]["background"] == bg_payload
        assert client2.get(f"/api/blobs/{blob_path}").content == png_bytes


def test_nullable_importance_defaults_and_legacy_zero_migration(tmp_path: Path):
    """Unrated items/folders default to None, and legacy SQLite importance=0 rows migrate to None."""
    storage = StorageService(tmp_path)
    storage.start()
    try:
        folder = storage.add_folder(title="Unrated Folder")
        item = storage.add_item(title="Unrated Task", parent_id=folder.id)
        rated = storage.add_item(title="Rated Task", parent_id=folder.id, importance=0.35)
        assert folder.importance is None
        assert item.importance is None
        assert rated.importance == 0.35
    finally:
        storage.stop()

    # Simulate legacy SQLite records storing importance=0.0 on both Folder and TaskItem
    conn = sqlite3.connect(str(tmp_path / "triage_tree.db"))
    try:
        for row_id in (folder.id, item.id):
            raw_json = conn.execute(
                "SELECT data_json FROM entities WHERE id = ?", (row_id,)
            ).fetchone()[0]
            payload = json.loads(raw_json)
            payload["importance"] = 0.0
            conn.execute(
                "UPDATE entities SET data_json = ? WHERE id = ?",
                (json.dumps(payload), row_id),
            )
        conn.commit()
    finally:
        conn.close()

    # Re-opening storage runs migration #10 and converts legacy 0.0 -> None without touching 0.35
    storage2 = StorageService(tmp_path)
    storage2.start()
    try:
        migrated_folder = storage2.store.find_one(id=folder.id)
        migrated_item = storage2.store.find_one(id=item.id)
        preserved_item = storage2.store.find_one(id=rated.id)
        assert isinstance(migrated_folder, Folder) and migrated_folder.importance is None
        assert isinstance(migrated_item, TaskItem) and migrated_item.importance is None
        assert isinstance(preserved_item, TaskItem) and preserved_item.importance == 0.35
    finally:
        storage2.stop()


def test_org_activity_stats_seeded_and_persisted_in_sqlite(tmp_path: Path):
    """OrgActivityStats singleton is seeded on startup, persists counts across restarts, and resets cleanly."""
    from triage_tree_server.model import ORG_STATS_ID, OrgActivityStats

    storage = StorageService(tmp_path)
    storage.start()
    try:
        stats = storage.store.find_one(id=ORG_STATS_ID)
        assert isinstance(stats, OrgActivityStats)
        assert stats.counts == {}
        assert stats.last_settled_at is None

        storage.store.update_one(
            OrgActivityStats(
                id=ORG_STATS_ID,
                counts={"buffer_placed": 2, "importance_rated": 3, "leeway_scheduled": 1},
                last_settled_at="2026-12-09T10:00:00Z",
            )
        )
    finally:
        storage.stop()

    storage2 = StorageService(tmp_path)
    storage2.start()
    try:
        reloaded = storage2.store.find_one(id=ORG_STATS_ID)
        assert isinstance(reloaded, OrgActivityStats)
        assert reloaded.counts == {"buffer_placed": 2, "importance_rated": 3, "leeway_scheduled": 1}
        assert reloaded.last_settled_at == "2026-12-09T10:00:00Z"

        storage2.store.update_one(
            OrgActivityStats(id=ORG_STATS_ID, counts={}, last_settled_at="2026-12-09T12:00:00Z")
        )
    finally:
        storage2.stop()

    storage3 = StorageService(tmp_path)
    storage3.start()
    try:
        cleared = storage3.store.find_one(id=ORG_STATS_ID)
        assert isinstance(cleared, OrgActivityStats)
        assert cleared.counts == {}
        assert cleared.last_settled_at == "2026-12-09T12:00:00Z"
    finally:
        storage3.stop()


def test_issue_comments_api_mcp_prompt_and_sqlite_persistence(tmp_path: Path):
    """Comments round-trip through REST, MCP, tree summary, dispatch prompts, and SQLite reload."""
    from triage_tree_server.model import Comment
    from triage_tree_server.worktree_lock import format_dispatch_prompt

    app = create_app(data_dir=tmp_path, enable_t3_bridge=False)
    with TestClient(app) as client:
        # 1. Create an issue and attach a Markdown comment via REST
        item = client.post(
            "/api/items",
            json={"title": "GH layout issue", "description": "Initial **spec**"},
        ).json()
        item_id = item["id"]

        created = client.post(
            "/api/comments",
            json={"parent_id": item_id, "body": "First **comment** with `code`", "author": "Valko"},
        )
        assert created.status_code == 200
        c1 = created.json()
        assert c1["parent_id"] == item_id
        assert c1["author"] == "Valko"

        # 2. Verify GET /api/comments and /api/tree summary include the comment
        listed = client.get("/api/comments", params={"parent_id": item_id}).json()
        assert [c["id"] for c in listed] == [c1["id"]]

        tree = client.get("/api/tree").json()
        node = next(n for n in tree["nodes"] if n["id"] == item_id)
        assert node["comments"][0]["body"] == "First **comment** with `code`"

        # 3. Edit first comment via PATCH (preserving leading indentation) and add a second via MCP
        indented_md = "    code_line = 1\n    code_line += 1"
        patched = client.patch(
            f"/api/comments/{c1['id']}",
            json={"body": indented_md},
        )
        assert patched.status_code == 200
        assert patched.json()["body"] == indented_md

        # 3b. Direct DELETE /api/notes/{id} cascades attached comments
        note_res = client.post("/api/notes", json={"text": "Temp note"}).json()
        note_comment = client.post(
            "/api/comments",
            json={"parent_id": note_res["id"], "body": "Comment on note"},
        ).json()
        assert client.delete(f"/api/notes/{note_res['id']}").status_code == 200
        assert client.get("/api/comments", params={"parent_id": note_res["id"]}).json() == []
        assert all(c["id"] != note_comment["id"] for c in client.get("/api/comments").json())

        mcp_resp = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {
                    "name": "triage_add_comment",
                    "arguments": {
                        "parent_id": item_id,
                        "body": "Second comment from MCP",
                        "author": "Agent",
                    },
                },
            },
        ).json()
        assert mcp_resp["result"]["isError"] is False
        c2 = json.loads(mcp_resp["result"]["content"][0]["text"])
        assert c2["parent_id"] == item_id

        # 4. Delete first comment via REST
        deleted = client.delete(f"/api/comments/{c1['id']}")
        assert deleted.status_code == 200
        remaining = client.get("/api/comments", params={"parent_id": item_id}).json()
        assert [c["id"] for c in remaining] == [c2["id"]]

    # 5. Reload from SQLite and verify the surviving comment persisted and appears in dispatch prompts
    storage2 = StorageService(tmp_path)
    storage2.start()
    try:
        reloaded = storage2.list_comments(parent_id=item_id)
        assert len(reloaded) == 1
        assert isinstance(reloaded[0], Comment)
        assert reloaded[0].body == "Second comment from MCP"
        assert reloaded[0].author == "Agent"

        task_ent = storage2.store.find_one(id=item_id)
        assert isinstance(task_ent, TaskItem)
        prompt = format_dispatch_prompt(storage2, task_ent, "implement")
        assert "Comments:" in prompt
        assert "Second comment from MCP" in prompt
    finally:
        storage2.stop()







