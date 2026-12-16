"""Bridge for opening local Markdown / Guided Review docs in VS Code."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, Literal

import httpx

from triage_tree_server.t3_uri import parse_file_uri

log = logging.getLogger(__name__)

DEFAULT_VSCODE_WORKSPACE = Path("/sync/projects/misli/misli.code-workspace")
_MARKDOWN_EXTS = {".md", ".markdown"}
_TRAILING_COMMA_RE = re.compile(r",(\s*[}\]])")


class GuidedReviewError(RuntimeError):
    """Raised when the local Guided Review MCP call fails or rejects a document."""


def resolve_vscode_workspace(workspace_path: Path | None = None) -> Path:
    if workspace_path is not None:
        return workspace_path
    env_ws = (os.environ.get("TRIAGE_TREE_VSCODE_WORKSPACE") or "").strip()
    if env_ws:
        return Path(env_ws)
    return DEFAULT_VSCODE_WORKSPACE


def read_workspace_gr_port(workspace_path: Path) -> int | None:
    """Read `settings.guidedCodeReview.mcpPort` from a VS Code `.code-workspace` file."""
    try:
        raw = workspace_path.read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        try:
            data = json.loads(_TRAILING_COMMA_RE.sub(r"\1", raw))
        except json.JSONDecodeError:
            return None
    if not isinstance(data, dict):
        return None
    settings = data.get("settings")
    if not isinstance(settings, dict):
        return None
    port = settings.get("guidedCodeReview.mcpPort")
    if isinstance(port, int) and not isinstance(port, bool) and 1 <= port <= 65535:
        return port
    return None


def default_picker_dir(workspace_path: Path | None = None) -> Path:
    ws = resolve_vscode_workspace(workspace_path)
    if ws.parent.is_dir():
        return ws.parent
    return Path.home()


async def open_in_guided_review(
    file_path: Path,
    *,
    mcp_port: int,
    timeout: float = 5.0,
) -> dict[str, Any]:
    """Open or focus the 1:1 Guided Review suggestion session for `file_path` via localhost MCP."""
    url = f"http://127.0.0.1:{mcp_port}/mcp"
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "guidedReview_openSession",
            "arguments": {"path": str(file_path)},
        },
    }
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
            resp = await client.post(url, json=payload)
    except httpx.HTTPError as err:
        raise GuidedReviewError(f"Guided Review MCP unreachable on port {mcp_port}: {err}") from err

    if resp.status_code != 200:
        raise GuidedReviewError(
            f"Guided Review MCP returned HTTP {resp.status_code}: {resp.text.strip()}"
        )

    try:
        body = resp.json()
    except ValueError as err:
        raise GuidedReviewError("Guided Review MCP returned invalid JSON") from err

    if not isinstance(body, dict):
        raise GuidedReviewError("Guided Review MCP returned unexpected response")

    rpc_err = body.get("error")
    if isinstance(rpc_err, dict):
        raise GuidedReviewError(str(rpc_err.get("message") or "Guided Review MCP RPC error"))

    result = body.get("result")
    if not isinstance(result, dict):
        raise GuidedReviewError("Guided Review MCP returned no result")

    content = result.get("content")
    first_text = ""
    if isinstance(content, list) and content and isinstance(content[0], dict):
        first_text = str(content[0].get("text") or "")

    if result.get("isError"):
        raise GuidedReviewError(first_text or "Guided Review rejected the document")

    parsed: dict[str, Any] = {}
    if first_text:
        try:
            maybe = json.loads(first_text)
            if isinstance(maybe, dict):
                parsed = maybe
        except ValueError:
            pass
    return parsed


async def launch_vscode(
    workspace_path: Path,
    file_path: Path | None = None,
    *,
    wait_timeout: float = 3.0,
) -> str:
    """Open or focus the VS Code workspace window (and optionally a file inside it)."""
    exe = shutil.which("code")
    if not exe:
        raise RuntimeError("VS Code CLI ('code') was not found on PATH")

    cmd: list[str] = [exe]
    if workspace_path.is_file():
        cmd.append(str(workspace_path.resolve()))
    if file_path is not None:
        # Pass plain path (not `-g`) so filenames containing colons (e.g. phase:2:plan.md) are never parsed as line numbers
        cmd.append(str(file_path.resolve()))

    spawn_kwargs: dict[str, Any] = {}
    if sys.platform == "win32":
        spawn_kwargs["creationflags"] = (
            subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        )
    else:
        spawn_kwargs["start_new_session"] = True

    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        **spawn_kwargs,
    )
    try:
        _, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=wait_timeout)
    except asyncio.TimeoutError:
        # A brand-new VS Code launch can stay attached briefly; leave it running detached
        return os.path.basename(exe)

    if proc.returncode != 0:
        detail = stderr_bytes.decode("utf-8", errors="replace").strip()
        raise RuntimeError(
            detail or f"VS Code CLI exited with status {proc.returncode}"
        )
    return os.path.basename(exe)


async def open_local_doc(
    uri: str,
    *,
    mode: Literal["gr", "vscode"] = "gr",
    workspace_path: Path | None = None,
    launcher: Callable[[Path, Path | None], Awaitable[str]] | None = None,
) -> dict[str, Any]:
    """Open a local file:// URI (or POSIX path) in Guided Review Suggest Mode or raw VS Code."""
    run_launcher = launcher or launch_vscode
    raw_path = parse_file_uri(uri)
    if raw_path is None:
        raise ValueError("Only local file:// URIs or absolute paths can be opened")

    resolved = Path(raw_path).resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"File not found: {raw_path}")

    ws = resolve_vscode_workspace(workspace_path)

    if mode == "vscode":
        used = await run_launcher(ws, resolved)
        return {
            "ok": True,
            "opened_via": "vscode",
            "path": str(resolved),
            "launcher": used,
        }

    fallback_reason: str | None = None
    if resolved.suffix.lower() not in _MARKDOWN_EXTS:
        fallback_reason = "Not a Markdown file"
    else:
        mcp_port = read_workspace_gr_port(ws)
        if mcp_port is None:
            fallback_reason = f"No guidedCodeReview.mcpPort configured in {ws.name}"
        else:
            try:
                session_info = await open_in_guided_review(resolved, mcp_port=mcp_port)
            except GuidedReviewError as err:
                fallback_reason = str(err)
                log.info("GR MCP open failed for %s (%s); falling back to VS Code", resolved, err)
            else:
                focused = False
                try:
                    await run_launcher(ws, None)
                    focused = True
                except RuntimeError as err:
                    log.warning("Opened GR session but failed to focus VS Code window: %s", err)
                return {
                    "ok": True,
                    "opened_via": "guided-review",
                    "session": session_info.get("session"),
                    "path": str(resolved),
                    "focused": focused,
                }

    used = await run_launcher(ws, resolved)
    return {
        "ok": True,
        "opened_via": "vscode-fallback",
        "fallback_reason": fallback_reason,
        "path": str(resolved),
        "launcher": used,
    }


def delete_local_doc(uri: str) -> dict[str, Any]:
    """Permanently delete a local regular file (or symlink) referenced by a `file://` URI."""
    raw_path = parse_file_uri(uri)
    if raw_path is None:
        raise ValueError("Only local file:// URIs or absolute paths can be deleted")

    target = Path(raw_path)
    if not target.exists() and not target.is_symlink():
        raise FileNotFoundError(f"File not found: {raw_path}")
    if target.is_dir() and not target.is_symlink():
        raise ValueError(f"Refusing to delete directory: {raw_path}")

    target.unlink()
    return {
        "ok": True,
        "deleted": True,
        "path": str(target),
    }
