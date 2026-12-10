"""MCP server (in-process Streamable HTTP + stdio CLI) for Triage Tree Suggestions & Notes."""

from __future__ import annotations

import json
import os
import sys
from typing import Any

import httpx

DEFAULT_BASE_URL = "http://127.0.0.1:4180"
SERVER_INFO = {"name": "triage-tree", "version": "0.2.0"}
SUPPORTED_PROTOCOL_VERSIONS = (
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
)

TOOLS: list[dict[str, Any]] = [
    {
        "name": "triage_get_tree",
        "description": (
            "Return the current Triage Tree hierarchy (Folders with lobby agents, TaskItems with "
            "typed fields and assigned agent, Notes) plus Buffer Notes and Buffer Agents so you "
            "can pick exact node, agent, and parent IDs."
        ),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "triage_list_suggestions",
        "description": (
            "List all pending Suggestions currently in the Buffer, including their ids, notes, "
            "ranks, and SivKit entity deltas."
        ),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "triage_add_suggestions",
        "description": (
            "Add one or more delta Suggestions to the Buffer. Each suggestion holds a SivKit "
            "entity delta (built from `tree_ops`, `tree_items`, or raw `delta`) and an optional "
            "`note` rationale."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "suggestions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "note": {"type": "string", "description": "Optional short rationale for the suggestion."},
                            "tree_items": {
                                "type": "array",
                                "description": "Shorthand tree nodes to create: [{type_name?: 'Folder'|'Project'|'Periodic'|'TaskItem'|'Note', title, parent_id?, description?, status?, done?, importance?, frozen?, leeway_until?, period?, period_days?, period_anchor?, depends_on?, metadata?, id?, children?}].",
                                "items": {"type": "object"},
                            },
                            "tree_ops": {
                                "type": "array",
                                "description": (
                                    "Atomic tree/buffer ops on Folders, TaskItems, Notes, and Agents: "
                                    "[{op: 'create', type_name?: 'Folder'|'Project'|'Periodic'|'TaskItem'|'Note', title, parent_id?, description?, status?, done?, importance?, frozen?, leeway_until?, period?, period_days?, period_anchor?, depends_on?, metadata?, id?, children?}, "
                                    "{op: 'add_note'|'attach_note', text?, url?, parent_id?, metadata?, style?, id?}, "
                                    "{op: 'promote', id, target_type?: 'TaskItem'|'Folder'|'Project'|'Periodic', parent_id?, title?, description?, metadata?, new_id?}, "
                                    "{op: 'move', id, parent_id, title?, text?, description?, url?, metadata?, merge_metadata?}, "
                                    "{op: 'update', id, parent_id?, title?, text?, description?, status?, done?, importance?, frozen?, leeway_until?, period?, period_days?, period_anchor?, depends_on?, url?, metadata?, merge_metadata?, style?}, "
                                    "{op: 'delete', id}]."
                                ),
                                "items": {"type": "object"},
                            },
                            "delta": {
                                "type": "object",
                                "description": "Raw SivKit DeltaData dict ({entityId: [id, rev, fwd]}).",
                            },
                            "prepend": {"type": "boolean"},
                        },
                    },
                },
            },
            "required": ["suggestions"],
        },
    },
    {
        "name": "triage_edit_suggestion",
        "description": (
            "Edit an existing pending Suggestion in place by id (updates note, rank, or "
            "delta via tree_ops / tree_items / raw delta)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "Suggestion id to edit."},
                "note": {"type": "string"},
                "rank": {"type": "number"},
                "tree_items": {"type": "array", "items": {"type": "object"}},
                "tree_ops": {"type": "array", "items": {"type": "object"}},
                "delta": {"type": "object"},
            },
            "required": ["id"],
        },
    },
    {
        "name": "triage_remove_suggestions",
        "description": "Remove one or more pending Suggestions from the Buffer by id.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "ids": {
                    "type": "array",
                    "items": {"type": "string"},
                },
            },
            "required": ["ids"],
        },
    },
    {
        "name": "triage_attach_note",
        "description": (
            "Create a Pamet-compatible Note (text note and/or URI such as a local plan/review "
            "Markdown file `/abs/path/to/doc.md` / `file:///...` or a T3 thread "
            "`t3-thread://v2/<env>/<id>`) under a TaskItem, Folder, tree root, or buffer root."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "parent_id": {"type": "string", "description": "Target TaskItem or Folder id (defaults to tree root)."},
                "text": {"type": "string", "description": "Optional note text or display title (ignored for local file links, which always display their filename)."},
                "url": {"type": "string", "description": "Optional resource URL / URI or local file path (e.g. /sync/projects/.../plan.md, file:///..., https://..., or T3 thread URI)."},
                "uri": {"type": "string", "description": "Alias for url."},
                "title": {"type": "string", "description": "Alias for text."},
                "metadata": {"type": "object"},
                "prepend": {"type": "boolean"},
            },
        },
    },
    {
        "name": "triage_list_notes",
        "description": "List Notes (buffer jottings and attached URI/T3 notes), optionally filtered by parent_id or url.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "parent_id": {"type": "string"},
                "url": {"type": "string"},
                "uri": {"type": "string"},
            },
        },
    },
    {
        "name": "triage_assign_issue",
        "description": (
            "Assign a single agent (e.g. T3 thread URI `t3-thread://v2/<env>/<threadId>`) to a "
            "TaskItem issue, or pass empty/null `assignee` to unassign. Enforces one assignee per "
            "issue and moves the agent from any previous issue or buffer note."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "item_id": {"type": "string", "description": "Target TaskItem issue id."},
                "assignee": {
                    "type": "string",
                    "description": "Agent URI (e.g. t3-thread://v2/<env>/<threadId>), or empty string to unassign.",
                },
                "assignee_title": {
                    "type": "string",
                    "description": "Optional display title for the assigned agent.",
                },
                "return_to_buffer": {
                    "type": "boolean",
                    "description": "When unassigning, whether to return the agent to the Buffer as a Note.",
                },
            },
            "required": ["item_id"],
        },
    },
    {
        "name": "triage_set_issue_status",
        "description": (
            "Directly update a TaskItem issue's workflow status (e.g. 'in-progress', "
            "'qa-needed', 'review-needed', 'ready', 'done', 'rejected', or '' for draft)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "item_id": {"type": "string", "description": "Target TaskItem issue id."},
                "status": {
                    "type": "string",
                    "enum": [
                        "",
                        "ready",
                        "in-progress",
                        "review-needed",
                        "qa-needed",
                        "done",
                        "rejected",
                    ],
                    "description": "New status for the issue.",
                },
            },
            "required": ["item_id", "status"],
        },
    },
    {
        "name": "triage_add_comment",
        "description": (
            "Add a Markdown comment to a TaskItem, Folder, or Note."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "parent_id": {"type": "string", "description": "Target TaskItem, Folder, or Note id."},
                "body": {"type": "string", "description": "Markdown comment body."},
                "author": {"type": "string", "description": "Optional author display name."},
            },
            "required": ["parent_id", "body"],
        },
    },
]


def _base_url() -> str:
    return os.environ.get("TRIAGE_TREE_URL", DEFAULT_BASE_URL).rstrip("/")


def call_tool(name: str, args: dict[str, Any], base_url: str | None = None) -> Any:
    url = (base_url or _base_url()).rstrip("/")
    with httpx.Client(base_url=url, timeout=15.0) as client:
        if name == "triage_get_tree":
            resp = client.get("/api/tree")
            resp.raise_for_status()
            return resp.json()

        if name == "triage_list_suggestions":
            resp = client.get("/api/suggestions")
            resp.raise_for_status()
            return resp.json()

        if name == "triage_add_suggestions":
            added: list[dict[str, Any]] = []
            for item in args.get("suggestions", []):
                resp = client.post("/api/suggestions", json=item)
                resp.raise_for_status()
                added.append(resp.json())
            return {"added": added}

        if name == "triage_edit_suggestion":
            sid = str(args["id"])
            payload = {k: v for k, v in args.items() if k != "id"}
            resp = client.patch(f"/api/suggestions/{sid}", json=payload)
            resp.raise_for_status()
            return resp.json()

        if name == "triage_remove_suggestions":
            removed: list[str] = []
            not_found: list[str] = []
            for sid in args.get("ids", []):
                resp = client.delete(f"/api/suggestions/{sid}")
                if resp.status_code == 404:
                    not_found.append(str(sid))
                else:
                    resp.raise_for_status()
                    removed.append(str(sid))
            return {"removed": removed, "not_found": not_found}

        if name == "triage_attach_note":
            resp = client.post("/api/notes", json=args)
            resp.raise_for_status()
            return resp.json()

        if name == "triage_list_notes":
            params: dict[str, str] = {}
            if args.get("parent_id") is not None:
                params["parent_id"] = str(args["parent_id"])
            url_q = args.get("url") if args.get("url") is not None else args.get("uri")
            if url_q is not None:
                params["url"] = str(url_q)
            resp = client.get("/api/notes", params=params)
            resp.raise_for_status()
            return resp.json()

        if name == "triage_assign_issue":
            item_id = str(args["item_id"])
            payload = {
                "assignee": args.get("assignee"),
                "assignee_title": str(args.get("assignee_title") or ""),
                "return_to_buffer": bool(args.get("return_to_buffer", False)),
            }
            resp = client.post(f"/api/items/{item_id}/assign", json=payload)
            resp.raise_for_status()
            return resp.json()

        if name == "triage_set_issue_status":
            item_id = str(args["item_id"])
            resp = client.patch(
                f"/api/items/{item_id}/status",
                json={"status": str(args.get("status") or "")},
            )
            resp.raise_for_status()
            return resp.json()

        if name == "triage_add_comment":
            resp = client.post(
                "/api/comments",
                json={
                    "parent_id": str(args["parent_id"]),
                    "body": str(args.get("body") or ""),
                    "author": str(args.get("author") or ""),
                },
            )
            resp.raise_for_status()
            return resp.json()

        raise ValueError(f"Unknown tool: {name}")


def call_tool_direct(
    storage: Any,
    name: str,
    args: dict[str, Any],
    *,
    local_environment_id: str | None = None,
) -> Any:
    """Invoke an MCP tool directly against an in-process StorageService."""
    from triage_tree_server.model import TREE_ROOT_ID, Suggestion

    if name == "triage_get_tree":
        return storage.get_tree_summary()

    if name == "triage_list_suggestions":
        suggs = [
            e
            for e in storage.store.find(type=Suggestion)
            if isinstance(e, Suggestion)
        ]
        suggs.sort(key=lambda s: (s.rank, s.id))
        return [s.to_api_dict() for s in suggs]

    if name == "triage_add_suggestions":
        added: list[dict[str, Any]] = []
        for item in args.get("suggestions", []):
            sugg = storage.add_suggestion(
                note=str(item.get("note") or ""),
                delta=item.get("delta"),
                tree_items=item.get("tree_items"),
                tree_ops=item.get("tree_ops"),
                prepend=bool(item.get("prepend", False)),
                suggestion_id=item.get("id"),
                local_environment_id=local_environment_id,
            )
            added.append(sugg.to_api_dict())
        return {"added": added}

    if name == "triage_edit_suggestion":
        sid = str(args["id"])
        sugg = storage.update_suggestion(
            sid,
            note=args.get("note"),
            rank=args.get("rank"),
            delta=args.get("delta"),
            tree_items=args.get("tree_items"),
            tree_ops=args.get("tree_ops"),
            local_environment_id=local_environment_id,
        )
        return sugg.to_api_dict()

    if name == "triage_remove_suggestions":
        removed: list[str] = []
        not_found: list[str] = []
        for sid in args.get("ids", []):
            if storage.remove_suggestion(str(sid)):
                removed.append(str(sid))
            else:
                not_found.append(str(sid))
        return {"removed": removed, "not_found": not_found}

    if name == "triage_attach_note":
        raw_text = str(args.get("text") or args.get("title") or "")
        raw_url = str(args.get("url") or args.get("uri") or "")
        note = storage.add_note(
            text=raw_text,
            url=raw_url,
            parent_id=args.get("parent_id") or TREE_ROOT_ID,
            metadata=args.get("metadata"),
            style=args.get("style"),
            prepend=bool(args.get("prepend", False)),
            local_environment_id=local_environment_id,
        )
        return storage.serialize_note(note)

    if name == "triage_list_notes":
        url_q = args.get("url") if args.get("url") is not None else args.get("uri")
        notes = storage.list_notes(
            parent_id=args.get("parent_id"),
            url=url_q,
            local_environment_id=local_environment_id,
        )
        return [storage.serialize_note(n) for n in notes]

    if name == "triage_assign_issue":
        from sivkit.libs.model import dump_to_dict

        item = storage.assign_item(
            str(args["item_id"]),
            args.get("assignee"),
            assignee_title=str(args.get("assignee_title") or ""),
            return_to_buffer=bool(args.get("return_to_buffer", False)),
            local_environment_id=local_environment_id,
        )
        return dump_to_dict(item)

    if name == "triage_set_issue_status":
        from sivkit.libs.model import dump_to_dict

        item = storage.set_item_status(
            str(args["item_id"]),
            str(args.get("status") or ""),
        )
        return dump_to_dict(item)

    if name == "triage_add_comment":
        comment = storage.add_comment(
            parent_id=str(args["parent_id"]),
            body=str(args.get("body") or ""),
            author=str(args.get("author") or ""),
        )
        return storage.serialize_comment(comment)

    raise ValueError(f"Unknown tool: {name}")


def _send(msg: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle_rpc(
    req: dict[str, Any],
    base_url: str | None = None,
    storage: Any | None = None,
    local_environment_id: str | None = None,
) -> dict[str, Any] | None:
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") or {}

    if "id" not in req:
        return None

    try:
        if method == "initialize":
            requested = params.get("protocolVersion") if isinstance(params, dict) else None
            protocol = (
                requested
                if isinstance(requested, str) and requested in SUPPORTED_PROTOCOL_VERSIONS
                else "2025-03-26"
            )
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": protocol,
                    "capabilities": {"tools": {}},
                    "serverInfo": SERVER_INFO,
                },
            }
        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}
        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}
        if method == "tools/call":
            if not isinstance(params, dict):
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "tools/call requires a params object."},
                }
            tool_name = str(params.get("name", ""))
            tool_args = params.get("arguments") or {}
            try:
                if storage is not None:
                    result = call_tool_direct(
                        storage,
                        tool_name,
                        tool_args,
                        local_environment_id=local_environment_id,
                    )
                else:
                    result = call_tool(tool_name, tool_args, base_url=base_url)
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [
                            {"type": "text", "text": json.dumps(result, ensure_ascii=False, indent=2)}
                        ],
                        "isError": False,
                    },
                }
            except Exception as err:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": str(err)}],
                        "isError": True,
                    },
                }
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }
    except Exception as err:
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32603, "message": str(err)},
        }


def main() -> None:
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            req = json.loads(text)
        except json.JSONDecodeError as err:
            _send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(err)}})
            continue
        resp = handle_rpc(req)
        if resp is not None:
            _send(resp)


if __name__ == "__main__":
    main()
