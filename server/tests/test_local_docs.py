"""Workflow tests for local plan / Guided Review document attachments, VS Code/GR opening, and file picking."""

from __future__ import annotations

import json
import os
import socket
import stat
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from triage_tree_server import endpoints
from triage_tree_server.server import create_app
from triage_tree_server.t3_uri import normalize_resource_uri, parse_file_uri, to_canonical_file_uri


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _make_stub_code_cli(bin_dir: Path, log_file: Path, *, fail_flag_file: Path) -> Path:
    """Create a real executable `code` CLI stub that records argv and can simulate CLI errors."""
    bin_dir.mkdir(parents=True, exist_ok=True)
    script = bin_dir / "code"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, pathlib, sys\n"
        f"fail_flag = pathlib.Path({str(fail_flag_file)!r})\n"
        "if fail_flag.exists():\n"
        "    sys.stderr.write('simulated code failure\\n')\n"
        "    sys.exit(2)\n"
        f"with open({str(log_file)!r}, 'a', encoding='utf-8') as f:\n"
        "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n",
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return script


class _FakeGuidedReviewMcp:
    """Minimal local HTTP server mimicking Guided Review's Streamable HTTP MCP endpoint."""

    def __init__(self, *, reject_paths: set[str] | None = None) -> None:
        self.port = _free_port()
        self.calls: list[dict[str, Any]] = []
        self.reject_paths = reject_paths or set()
        self._server: HTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                if "origin" in {k.lower() for k in self.headers.keys()}:
                    self.send_response(403)
                    self.end_headers()
                    self.wfile.write(b"Browser origins are not allowed.")
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                parent.calls.append(body)
                params = body.get("params") or {}
                doc_path = str((params.get("arguments") or {}).get("path") or "")
                if doc_path in parent.reject_paths:
                    resp = {
                        "jsonrpc": "2.0",
                        "id": body.get("id"),
                        "result": {
                            "content": [{"type": "text", "text": "The document is outside the open workspace."}],
                            "isError": True,
                        },
                    }
                else:
                    resp = {
                        "jsonrpc": "2.0",
                        "id": body.get("id"),
                        "result": {
                            "content": [
                                {
                                    "type": "text",
                                    "text": json.dumps({"session": "plan-doc", "document": doc_path}),
                                }
                            ],
                        },
                    }
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self._server = HTTPServer(("127.0.0.1", self.port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=2.0)


def test_local_doc_attach_open_in_guided_review_and_fallback_workflow(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Seed docs (including spaces and colons in filename), workspace file, and stub `code` CLI
    docs_dir = tmp_path / "workspace"
    docs_dir.mkdir()
    plan_file = docs_dir / "my plan.md"
    plan_file.write_text("# Plan\n", encoding="utf-8")
    colon_review = tmp_path / "phase:2:test.review.md"
    colon_review.write_text("# Outside Review\n", encoding="utf-8")

    bin_dir = tmp_path / "bin"
    argv_log = tmp_path / "code_argv.jsonl"
    fail_flag = tmp_path / "code_fail"
    _make_stub_code_cli(bin_dir, argv_log, fail_flag_file=fail_flag)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ.get('PATH', '')}")
    # Verify HTTP_PROXY does not intercept localhost GR MCP calls (trust_env=False)
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.delenv("NO_PROXY", raising=False)

    def read_code_invocations() -> list[list[str]]:
        if not argv_log.exists():
            return []
        return [json.loads(line) for line in argv_log.read_text(encoding="utf-8").splitlines() if line.strip()]

    fake_gr = _FakeGuidedReviewMcp(reject_paths={str(colon_review.resolve())})
    fake_gr.start()
    try:
        ws_file = docs_dir / "misli.code-workspace"
        ws_file.write_text(
            json.dumps({"folders": [{"path": "."}], "settings": {"guidedCodeReview.mcpPort": fake_gr.port}}),
            encoding="utf-8",
        )
        monkeypatch.setenv("TRIAGE_TREE_VSCODE_WORKSPACE", str(ws_file))

        app = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False)
        with TestClient(app) as client:
            # 2. Strict URI parity: RFC 3986 encoding, strict UTF-8 decoding, tab preservation, no remote hosts
            assert to_canonical_file_uri("/tmp/a+b:@!'.md") == "file:///tmp/a%2Bb%3A%40%21%27.md"
            assert parse_file_uri("file:///tmp/%FFbad.md") is None
            assert parse_file_uri("file:///tmp/a\tb.md") == "/tmp/a\tb.md"
            assert normalize_resource_uri("file:///tmp/a\tb.md") == "file:///tmp/a%09b.md"
            assert parse_file_uri("file://evil.example/etc/passwd") is None
            assert parse_file_uri("//evil.example/foo.md") is None

            # 3. Attach via REST, MCP `triage_attach_note`, and MCP `triage_add_suggestions`
            # Custom titles/text passed for local file notes must be dropped so filename is always shown
            issue = client.post("/api/items", json={"title": "Local docs feature"}).json()
            attached = client.post(
                "/api/notes",
                json={"parent_id": issue["id"], "url": str(plan_file), "text": "Custom Plan Title"},
            )
            assert attached.status_code == 200
            plan_uri = attached.json()["content"]["url"]
            assert plan_uri == to_canonical_file_uri(str(plan_file))
            assert "text" not in attached.json()["content"]

            mcp_attach = client.post(
                "/mcp",
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "triage_attach_note",
                        "arguments": {
                            "parent_id": issue["id"],
                            "url": str(colon_review),
                            "text": "Ignored Review Title",
                        },
                    },
                },
            )
            assert mcp_attach.status_code == 200
            assert mcp_attach.json()["result"]["isError"] is False
            mcp_note = json.loads(mcp_attach.json()["result"]["content"][0]["text"])
            assert mcp_note["content"]["url"] == to_canonical_file_uri(str(colon_review))
            assert "text" not in mcp_note["content"]

            mcp_sugg = client.post(
                "/mcp",
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "triage_add_suggestions",
                        "arguments": {
                            "suggestions": [
                                {
                                    "note": "Attach review doc",
                                    "tree_ops": [
                                        {
                                            "op": "attach_note",
                                            "parent_id": issue["id"],
                                            "url": str(colon_review),
                                            "text": "Ignored Suggestion Title",
                                        }
                                    ],
                                }
                            ]
                        },
                    },
                },
            )
            assert mcp_sugg.status_code == 200
            assert mcp_sugg.json()["result"]["isError"] is False
            sugg_payload = json.loads(mcp_sugg.json()["result"]["content"][0]["text"])
            created_delta = next(iter(sugg_payload["added"][0]["delta"].values()))
            assert created_delta[2]["content"]["url"] == to_canonical_file_uri(str(colon_review))
            assert "text" not in created_delta[2]["content"]

            # Filtering /api/notes by raw POSIX path matches the canonical file:// note
            found = client.get("/api/notes", params={"url": str(plan_file)}).json()
            assert [n["id"] for n in found] == [attached.json()["id"]]

            # 4. Open plan in default GR mode -> hits GR MCP (bypassing HTTP_PROXY) and focuses workspace
            resp = client.post("/api/docs/open", json={"uri": plan_uri, "mode": "gr"})
            assert resp.status_code == 200
            data = resp.json()
            assert data["opened_via"] == "guided-review"
            assert data["session"] == "plan-doc"
            assert data["focused"] is True
            assert len(fake_gr.calls) == 1
            assert fake_gr.calls[0]["params"]["name"] == "guidedReview_openSession"
            assert fake_gr.calls[0]["params"]["arguments"]["path"] == str(plan_file.resolve())
            assert read_code_invocations() == [[str(ws_file.resolve())]]

            # 5. Outside-workspace doc with colons rejected by GR -> fallback passes plain path (no `-g`)
            argv_log.unlink()
            fb = client.post("/api/docs/open", json={"uri": str(colon_review), "mode": "gr"})
            assert fb.status_code == 200
            fb_data = fb.json()
            assert fb_data["opened_via"] == "vscode-fallback"
            assert "outside" in (fb_data["fallback_reason"] or "").lower()
            assert read_code_invocations() == [[str(ws_file.resolve()), str(colon_review.resolve())]]

            # 6. Explicit raw VS Code mode skips GR MCP and surfaces CLI failures as 500
            argv_log.unlink()
            prev_gr_calls = len(fake_gr.calls)
            raw_open = client.post("/api/docs/open", json={"uri": plan_uri, "mode": "vscode"})
            assert raw_open.status_code == 200
            assert raw_open.json()["opened_via"] == "vscode"
            assert len(fake_gr.calls) == prev_gr_calls
            assert read_code_invocations() == [[str(ws_file.resolve()), str(plan_file.resolve())]]

            fail_flag.write_text("1", encoding="utf-8")
            failed_open = client.post("/api/docs/open", json={"uri": plan_uri, "mode": "vscode"})
            assert failed_open.status_code == 500
            assert "simulated code failure" in failed_open.json()["detail"]
            fail_flag.unlink()

            # 7. Guardrails: missing file (404), non-file/remote URI (400), cross-origin Origin (403)
            assert client.post("/api/docs/open", json={"uri": str(docs_dir / "missing.md")}).status_code == 404
            assert client.post("/api/docs/open", json={"uri": "https://example.com/plan.md"}).status_code == 400
            assert client.post("/api/docs/open", json={"uri": "file://evil.example/etc/passwd"}).status_code == 400
            assert (
                client.post(
                    "/api/docs/open",
                    json={"uri": plan_uri},
                    headers={"Origin": "https://evil.example"},
                ).status_code
                == 403
            )
    finally:
        fake_gr.stop()


def test_local_doc_picker_endpoint_trailing_space_cancel_and_loopback_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Trailing space in filename must be preserved verbatim in the canonical file:// URI
    chosen_file = tmp_path / "picked plan.md "
    chosen_file.write_text("# Picked\n", encoding="utf-8")
    answers: list[str | None] = [str(chosen_file), None]

    async def fake_pick(*, start_dir: Path | None = None) -> str | None:
        return answers.pop(0)

    monkeypatch.setattr(endpoints, "pick_local_file", fake_pick)

    app = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False)
    with TestClient(app) as client:
        # 1. Selection preserves exact path (including trailing space) in canonical URI
        picked = client.post("/api/docs/pick", json={"start_dir": str(tmp_path)})
        assert picked.status_code == 200
        body = picked.json()
        assert body["cancelled"] is False
        assert body["path"] == str(chosen_file)
        assert body["uri"] == to_canonical_file_uri(str(chosen_file))
        assert body["uri"].endswith(".md%20")

        # 2. Cancelled dialog returns cancelled=True cleanly
        cancelled = client.post("/api/docs/pick")
        assert cancelled.status_code == 200
        assert cancelled.json() == {"cancelled": True, "path": None, "uri": None}

        # 3. Cross-origin Origin header and non-loopback client transport are blocked with 403
        assert (
            client.post("/api/docs/pick", headers={"Origin": "https://evil.example"}).status_code
            == 403
        )

    class _FakeClient:
        host = "192.168.1.55"

    class _FakeReq:
        client = _FakeClient()
        headers = {"host": "127.0.0.1:4180"}

    with pytest.raises(HTTPException) as exc_info:
        endpoints._require_local_http(_FakeReq())  # type: ignore[arg-type]
    assert exc_info.value.status_code == 403


def test_local_doc_delete_workflow_and_guardrails(tmp_path: Path) -> None:
    docs_dir = tmp_path / "docs"
    docs_dir.mkdir()
    plan_file = docs_dir / "phase 1: plan.md"
    plan_file.write_text("# Plan\n", encoding="utf-8")
    plan_uri = to_canonical_file_uri(str(plan_file))

    app = create_app(data_dir=tmp_path / "db", enable_t3_bridge=False)
    with TestClient(app) as client:
        # 1. Permanently delete an existing local file via canonical file:// URI
        resp = client.post("/api/docs/delete", json={"uri": plan_uri})
        assert resp.status_code == 200
        assert resp.json() == {"ok": True, "deleted": True, "path": str(plan_file)}
        assert not plan_file.exists()

        # 2. Deleting an already-missing file returns 404
        missing = client.post("/api/docs/delete", json={"uri": plan_uri})
        assert missing.status_code == 404

        # 3. Guardrails: refuse directories (400), non-file/remote URIs (400), cross-origin (403)
        assert client.post("/api/docs/delete", json={"uri": str(docs_dir)}).status_code == 400
        assert (
            client.post("/api/docs/delete", json={"uri": "https://example.com/plan.md"}).status_code
            == 400
        )
        assert (
            client.post(
                "/api/docs/delete", json={"uri": "file://evil.example/etc/passwd"}
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/docs/delete",
                json={"uri": plan_uri},
                headers={"Origin": "https://evil.example"},
            ).status_code
            == 403
        )
