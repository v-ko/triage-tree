"""Live T3 Code bridge for Triage Tree: thread states, state controls, and chat streams.

Reuses `vii-assistant`'s `T3Connection` and `t3_mapper` directly (editable install
in `dev_venv`) so Triage Tree can observe live T3 thread states, dispatch state
updates (settle/unsettle/visit/mark_unread), and stream/drive a selected thread
inside `@misli/chat-ui`.
"""

from __future__ import annotations

import asyncio
import datetime
import logging
import os
import sqlite3
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any

from triage_tree_server.actions.agents import (
    remove_t3_thread,
    sync_t3_threads,
    update_t3_context_usage,
    upsert_t3_thread,
)
from triage_tree_server.bulgarian_names import pick_bulgarian_name
from triage_tree_server.t3_uri import normalize_resource_uri, read_local_t3_environment_id

log = logging.getLogger(__name__)

_RUNNING_STATUSES = {"running", "starting", "preparing", "queued"}
_DEFAULT_SNOOZE_DAYS = 3650  # ~10 years (T3 has no indefinite snooze)

try:
    from assistant.agents.t3_backend import (
        T3Backend as _ViiT3Backend,
        _extract_providers_from_config,
        _normalize_model_selection,
    )
    from assistant.agents.t3_connection import (
        T3Connection,
        T3RpcError,
        T3ServerEndpoint,
        T3TokenProvider,
        find_local_t3_server,
    )
    from assistant.agents.t3_mapper import (
        map_pending_permission,
        map_projection_to_entities,
    )
    from assistant.model.trajectory import (
        MediaRef,
        Message,
        Run,
        ToolCall,
        ToolResult,
    )

    T3_DEPS_AVAILABLE = True
except ImportError:  # pragma: no cover - fallback when vii-assistant isn't installed
    T3_DEPS_AVAILABLE = False
    _ViiT3Backend = None  # type: ignore[assignment]
    _extract_providers_from_config = None  # type: ignore[assignment]
    _normalize_model_selection = None  # type: ignore[assignment]
    T3Connection = Any  # type: ignore[assignment,misc]
    T3RpcError = RuntimeError  # type: ignore[assignment,misc]
    T3ServerEndpoint = Any  # type: ignore[assignment,misc]
    T3TokenProvider = Any  # type: ignore[assignment,misc]
    find_local_t3_server = None  # type: ignore[assignment]
    map_pending_permission = None  # type: ignore[assignment]
    map_projection_to_entities = None  # type: ignore[assignment]
    MediaRef = dict[str, Any]  # type: ignore[assignment,misc]
    Message = Any  # type: ignore[assignment,misc]
    Run = Any  # type: ignore[assignment,misc]
    ToolCall = Any  # type: ignore[assignment,misc]
    ToolResult = Any  # type: ignore[assignment,misc]


def _default_triage_token_cache() -> Path:
    config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return config_home / "triage-tree" / "t3-session.json"


def _resolve_t3_state_db_path(t3_home: Path | None = None) -> Path:
    home = t3_home or Path(os.environ.get("T3CODE_HOME") or Path.home() / ".t3")
    return home / "userdata" / "statev2.sqlite"


def _parse_context_usage(raw: Any) -> tuple[int, int] | None:
    if not isinstance(raw, dict):
        return None
    used = raw.get("usedTokens")
    max_tok = raw.get("maxTokens")
    if isinstance(used, bool) or isinstance(max_tok, bool):
        return None
    if not isinstance(used, (int, float)) or not isinstance(max_tok, (int, float)):
        return None
    used_i = int(used)
    max_i = int(max_tok)
    if used_i < 0 or max_i <= 0:
        return None
    return used_i, max_i


def _extract_projection_context_usage(
    projection: dict[str, Any], active_provider_thread_id: str | None = None
) -> tuple[int, int] | None:
    pthreads = projection.get("providerThreads")
    if not isinstance(pthreads, list) or not pthreads:
        return None
    if active_provider_thread_id:
        for pt in pthreads:
            if isinstance(pt, dict) and pt.get("id") == active_provider_thread_id:
                parsed = _parse_context_usage(pt.get("contextUsage"))
                if parsed is not None:
                    return parsed
    for pt in reversed(pthreads):
        if isinstance(pt, dict):
            parsed = _parse_context_usage(pt.get("contextUsage"))
            if parsed is not None:
                return parsed
    return None


def read_t3_context_usage_map(
    t3_home: Path | None = None,
) -> dict[str, tuple[int, int]] | None:
    """Read `{thread_id: (used_tokens, max_tokens)}` from T3's local SQLite state (read-only).

    Returns ``None`` if the DB does not exist or cannot be read transiently.
    """
    db_path = _resolve_t3_state_db_path(t3_home)
    if not db_path.is_file():
        return None
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=1.0)
        rows = conn.execute(
            """
            SELECT t.thread_id,
                   json_extract(pt.payload_json, '$.contextUsage.usedTokens'),
                   json_extract(pt.payload_json, '$.contextUsage.maxTokens')
            FROM orchestration_v2_projection_threads t
            JOIN orchestration_v2_projection_provider_threads pt
              ON pt.provider_thread_id = t.active_provider_thread_id
            WHERE t.deleted_at IS NULL
              AND json_extract(pt.payload_json, '$.contextUsage.maxTokens') > 0
            """
        ).fetchall()
    except (sqlite3.Error, OSError) as exc:
        log.debug("Failed to read T3 context usage from %s: %s", db_path, exc)
        return None
    finally:
        if conn is not None:
            with suppress(Exception):
                conn.close()

    out: dict[str, tuple[int, int]] = {}
    for tid, used, max_tok in rows:
        if not tid:
            continue
        parsed = _parse_context_usage({"usedTokens": used, "maxTokens": max_tok})
        if parsed is not None:
            out[str(tid)] = parsed
    return out


def read_t3_context_usage_for_thread(
    thread_id: str, t3_home: Path | None = None
) -> tuple[int, int] | None:
    """Read `(used_tokens, max_tokens)` for a single thread from T3's local SQLite state."""
    db_path = _resolve_t3_state_db_path(t3_home)
    if not thread_id or not db_path.is_file():
        return None
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=1.0)
        row = conn.execute(
            """
            SELECT json_extract(pt.payload_json, '$.contextUsage.usedTokens'),
                   json_extract(pt.payload_json, '$.contextUsage.maxTokens')
            FROM orchestration_v2_projection_threads t
            JOIN orchestration_v2_projection_provider_threads pt
              ON pt.provider_thread_id = t.active_provider_thread_id
            WHERE t.thread_id = ?
              AND t.deleted_at IS NULL
              AND json_extract(pt.payload_json, '$.contextUsage.maxTokens') > 0
            """,
            (thread_id,),
        ).fetchone()
    except (sqlite3.Error, OSError) as exc:
        log.debug("Failed to read T3 context usage for %s: %s", thread_id, exc)
        return None
    finally:
        if conn is not None:
            with suppress(Exception):
                conn.close()
    if not row:
        return None
    return _parse_context_usage({"usedTokens": row[0], "maxTokens": row[1]})


def _parse_iso_dt(value: Any) -> datetime.datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt


def _now_iso_z() -> str:
    return (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _thread_opened_at_ms(thread: dict[str, Any]) -> float:
    opens = thread.get("opens")
    if isinstance(opens, dict):
        opened_at = opens.get("openedAt")
        if isinstance(opened_at, (int, float)) and opened_at > 0:
            return float(opened_at)
    return 0.0


def _thread_activity_ms(thread: dict[str, Any]) -> float:
    visited_dt = _parse_iso_dt(thread.get("lastVisitedAt"))
    visited_ms = visited_dt.timestamp() * 1000.0 if visited_dt is not None else 0.0
    opened_ms = _thread_opened_at_ms(thread)
    return max(visited_ms, opened_ms)


def derive_t3_thread_state(thread: dict[str, Any]) -> dict[str, Any]:
    """Map a raw T3 shell thread dict into Triage Tree's display state contract.

    Display states:
      - ``settled``: green check (`settledAt` set)
      - ``waiting``: waiting on permission / user input
      - ``running``: active agent turn
      - ``error``: last run failed
      - ``frozen``: snoozed in T3 (`snoozedUntil` set)
      - ``done``: completed turn not yet manually marked Read in TriageTree
      - ``regular``: read (manual in TriageTree) or never run
    """
    tid = str(thread.get("id") or "")
    raw_status = str(thread.get("status") or "idle").lower()
    settled = bool(thread.get("settledAt"))
    archived = bool(thread.get("archivedAt"))
    pinned_dt = _parse_iso_dt(thread.get("pinnedAt"))
    raw_snoozed_until = thread.get("snoozedUntil")
    snoozed_until = (
        raw_snoozed_until.strip()
        if isinstance(raw_snoozed_until, str) and raw_snoozed_until.strip()
        else None
    )
    snoozed = snoozed_until is not None
    lineage = thread.get("lineage")
    is_subagent = (
        isinstance(lineage, dict) and lineage.get("relationshipToParent") == "subagent"
    ) or tid.startswith("thread:delegated-task:")

    perm = (
        map_pending_permission(tid, thread.get("pendingRuntimeRequest"))
        if map_pending_permission is not None
        else None
    )
    pending_request = (
        {
            "request_id": perm.request_id,
            "summary": perm.action_summary,
            "created_at": perm.created_at,
        }
        if perm is not None
        else None
    )

    is_running = raw_status in _RUNNING_STATUSES
    is_waiting = pending_request is not None or raw_status == "waiting"
    is_error = raw_status == "failed"

    raw_completed_at = thread.get("latestRunCompletedAt")
    latest_run_completed_at = (
        raw_completed_at.strip()
        if isinstance(raw_completed_at, str) and raw_completed_at.strip()
        else None
    )
    completed_dt = _parse_iso_dt(latest_run_completed_at)
    # T3's `pinnedAt` is hijacked as manualReadAt (shared between TriageTree and Vii);
    # T3's `lastVisitedAt` is ignored for Read/Unread because T3 auto-visits on click.
    is_unread = (
        not settled
        and not snoozed
        and not is_running
        and not is_waiting
        and completed_dt is not None
        and (pinned_dt is None or completed_dt > pinned_dt)
    )

    if settled:
        display_state = "settled"
    elif is_waiting:
        display_state = "waiting"
    elif is_running:
        display_state = "running"
    elif is_error:
        display_state = "error"
    elif snoozed:
        display_state = "frozen"
    elif is_unread:
        display_state = "done"
    else:
        display_state = "regular"

    raw_project_id = thread.get("projectId")
    t3_project_id = (
        raw_project_id.strip()
        if isinstance(raw_project_id, str) and raw_project_id.strip()
        else None
    )
    raw_wt = thread.get("worktreePath")
    worktree_path = (
        raw_wt.strip() if isinstance(raw_wt, str) and raw_wt.strip() else None
    )
    raw_branch = thread.get("branch")
    branch = (
        raw_branch.strip() if isinstance(raw_branch, str) and raw_branch.strip() else None
    )

    ctx_usage = _parse_context_usage(thread.get("contextUsage"))

    return {
        "thread_id": tid,
        "title": str(thread.get("title") or "New thread"),
        "t3_project_id": t3_project_id,
        "worktree_path": worktree_path,
        "branch": branch,
        "status": raw_status,
        "display_state": display_state,
        "settled": settled,
        "unread": is_unread,
        "latest_run_completed_at": latest_run_completed_at,
        "archived": archived,
        "pinned": False,
        "snoozed": snoozed,
        "snoozed_until": snoozed_until,
        "is_subagent": is_subagent,
        "is_running": is_running,
        "context_used_tokens": ctx_usage[0] if ctx_usage is not None else None,
        "context_max_tokens": ctx_usage[1] if ctx_usage is not None else None,
        "pending_request": pending_request,
        "updated_at": str(thread.get("updatedAt") or thread.get("createdAt") or ""),
    }


def _format_media_chip(ref: dict[str, Any]) -> str:
    w, h = ref.get("width"), ref.get("height")
    dims = f" {w}×{h}" if isinstance(w, int) and isinstance(h, int) else ""
    label = ref.get("path") or ref.get("hash") or "attachment"
    mime = ref.get("mime") or "media"
    return f"[{mime}{dims}: {label}]"


def _format_tool_result(result: Any | None) -> str | None:
    if result is None:
        return None
    chips = [_format_media_chip(ref) for ref in (result.attachments or [])]
    if not chips:
        return result.text
    return "\n".join(part for part in [result.text, *chips] if part)


def entities_to_chat_messages(entities: list[Any]) -> list[dict[str, Any]]:
    """Project flat vii trajectory entities into `@misli/chat-ui` ChatMessage dicts."""
    if not T3_DEPS_AVAILABLE:
        return []

    runs: list[Any] = []
    items_by_run: dict[str, list[tuple[str, Any]]] = {}
    results_by_run_call: dict[tuple[str, str], Any] = {}

    for entity in entities:
        if isinstance(entity, Run):
            runs.append(entity)
        elif isinstance(entity, Message):
            items_by_run.setdefault(entity.run_id, []).append(("message", entity))
        elif isinstance(entity, ToolCall):
            items_by_run.setdefault(entity.run_id, []).append(("tool_call", entity))
        elif isinstance(entity, ToolResult):
            results_by_run_call[(entity.run_id, entity.call_id)] = entity

    runs_by_id = {r.id: r for r in runs}
    buckets: list[tuple[str, float | None, int]] = []
    for rid, items in items_by_run.items():
        if not items:
            continue
        run_obj = runs_by_id.get(rid)
        run_dt = _parse_iso_dt(run_obj.created_at) if run_obj is not None else None
        best_ts: float | None = run_dt.timestamp() if run_dt is not None else None
        min_seq = min(ent.seq for _kind, ent in items)
        for _kind, ent in items:
            item_dt = _parse_iso_dt(ent.created_at)
            if item_dt is not None:
                item_ts = item_dt.timestamp()
                if best_ts is None or item_ts < best_ts:
                    best_ts = item_ts
        buckets.append((rid, best_ts, min_seq))

    if all(ts is not None for _rid, ts, _min_seq in buckets):
        buckets.sort(key=lambda b: (b[1], b[2], b[0]))  # type: ignore[arg-type]
    else:
        buckets.sort(
            key=lambda b: (
                b[2],
                b[1] if b[1] is not None else float("inf"),
                b[0],
            )
        )
    ordered_run_ids = [rid for rid, _ts, _min_seq in buckets]

    out: list[dict[str, Any]] = []

    for run_id in ordered_run_ids:
        items = items_by_run.get(run_id) or []
        items.sort(key=lambda pair: (pair[1].seq, pair[1].created_at, pair[1].id))

        assistant_id: str | None = None
        assistant_created_at: str | None = None
        assistant_parts: list[dict[str, Any]] = []
        assistant_running = False
        assistant_error = False

        def flush_assistant() -> None:
            nonlocal assistant_id, assistant_created_at, assistant_parts
            nonlocal assistant_running, assistant_error
            if assistant_id and assistant_parts:
                msg_dict: dict[str, Any] = {
                    "id": assistant_id,
                    "role": "assistant",
                    "parts": assistant_parts,
                    "status": (
                        "running"
                        if assistant_running
                        else "error"
                        if assistant_error
                        else "complete"
                    ),
                }
                if assistant_created_at:
                    msg_dict["createdAt"] = assistant_created_at
                out.append(msg_dict)
            assistant_id = None
            assistant_created_at = None
            assistant_parts = []
            assistant_running = False
            assistant_error = False

        for kind, ent in items:
            if kind == "message":
                if ent.role in ("user", "system"):
                    flush_assistant()
                    parts: list[dict[str, Any]] = []
                    if ent.text:
                        parts.append({"type": "text", "text": ent.text})
                    for ref in ent.attachments or []:
                        parts.append({"type": "text", "text": _format_media_chip(ref)})
                    if not parts:
                        parts.append({"type": "text", "text": ""})
                    msg_dict = {"id": ent.id, "role": ent.role, "parts": parts}
                    if ent.created_at:
                        msg_dict["createdAt"] = ent.created_at
                    out.append(msg_dict)
                    continue

                if assistant_id is None:
                    assistant_id = ent.id
                    assistant_created_at = ent.created_at or None
                if ent.status == "streaming":
                    assistant_running = True
                elif ent.status == "error":
                    assistant_error = True
                if ent.kind == "reasoning":
                    if ent.text:
                        assistant_parts.append({"type": "reasoning", "text": ent.text})
                else:
                    if ent.text:
                        assistant_parts.append({"type": "text", "text": ent.text})
                    for ref in ent.attachments or []:
                        assistant_parts.append(
                            {"type": "text", "text": _format_media_chip(ref)}
                        )
            else:
                if assistant_id is None:
                    assistant_id = ent.id
                    assistant_created_at = ent.created_at or None
                result = results_by_run_call.get((ent.run_id, ent.call_id))
                is_pending = result is None and ent.status in (
                    "pending",
                    "running",
                    "awaiting_approval",
                )
                is_err = bool(result and result.is_error) or ent.status in (
                    "error",
                    "failed",
                )
                if is_pending:
                    assistant_running = True
                part: dict[str, Any] = {
                    "type": "tool-call",
                    "toolCallId": ent.call_id or ent.id,
                    "toolName": ent.name or "tool",
                    "argsText": ent.arguments,
                    "isError": is_err,
                    "status": "error" if is_err else "running" if is_pending else "complete",
                }
                formatted = _format_tool_result(result)
                if formatted is not None:
                    part["result"] = formatted
                assistant_parts.append(part)

        flush_assistant()

    return out


class T3BridgeService:
    """Maintains a background connection to the local T3 Code server."""

    def __init__(
        self,
        *,
        storage: Any | None = None,
        t3_home: Path | None = None,
        token_provider: Any | None = None,
        endpoint_finder: Callable[[], Any | None] | None = None,
        retry_delay: float = 5.0,
        context_poll_interval: float = 4.0,
    ) -> None:
        self._storage = storage
        self._t3_home = t3_home
        self._retry_delay = retry_delay
        self._context_poll_interval = context_poll_interval
        self._endpoint_finder = endpoint_finder
        if T3_DEPS_AVAILABLE:
            env_token = os.environ.get("TRIAGE_T3_TOKEN") or os.environ.get("VII_T3_TOKEN")
            self._token_provider = token_provider or T3TokenProvider(
                token=env_token,
                cache_path=_default_triage_token_cache(),
                t3_home=t3_home,
            )
            if self._endpoint_finder is None:
                self._endpoint_finder = lambda: find_local_t3_server(t3_home)
        else:
            self._token_provider = token_provider

        self._connection: Any | None = None
        self._connected: bool = False
        self._environment_id: str | None = read_local_t3_environment_id(t3_home)
        self._projects: dict[str, dict[str, Any]] = {}
        self._providers: list[dict[str, Any]] = []
        self._threads: dict[str, dict[str, Any]] = {}
        self._states: dict[str, dict[str, Any]] = {}
        self._context_usage: dict[str, tuple[int, int]] = {}
        self._active_t3_thread_id: str | None = None
        self._active_t3_pinned_at_ms: float = 0.0
        self._ignored_visit_until: dict[str, float] = {}
        self._task: asyncio.Task[None] | None = None
        self._connected_callbacks: list[Callable[[bool], None]] = []
        self._active_thread_callbacks: list[Callable[[str | None], None]] = []

    def add_connected_callback(self, cb: Callable[[bool], None]) -> None:
        self._connected_callbacks.append(cb)

    def remove_connected_callback(self, cb: Callable[[bool], None]) -> None:
        with suppress(ValueError):
            self._connected_callbacks.remove(cb)

    def add_active_thread_callback(self, cb: Callable[[str | None], None]) -> None:
        self._active_thread_callbacks.append(cb)

    def remove_active_thread_callback(self, cb: Callable[[str | None], None]) -> None:
        with suppress(ValueError):
            self._active_thread_callbacks.remove(cb)

    def _emit_active_thread_changed(self) -> None:
        tid = self._active_t3_thread_id
        for cb in list(self._active_thread_callbacks):
            with suppress(Exception):
                cb(tid)

    def attach_storage(self, storage: Any) -> None:
        """Bind the SivKit StorageService so T3 thread state syncs directly into the store."""
        self._storage = storage

    @property
    def connected(self) -> bool:
        return self._connected

    @property
    def environment_id(self) -> str | None:
        return self._environment_id

    @property
    def active_thread_id(self) -> str | None:
        return self._active_t3_thread_id

    def set_active_thread(self, thread_id: str | None) -> None:
        """Record which thread is currently opened in T3 Code and notify observers."""
        tid = (thread_id or "").strip() or None
        changed = self._active_t3_thread_id != tid
        self._active_t3_thread_id = tid
        self._active_t3_pinned_at_ms = time.time() * 1000.0 if tid is not None else 0.0
        if changed:
            self._emit_active_thread_changed()

    def _infer_active_thread(self) -> tuple[str | None, float]:
        best_tid: str | None = None
        best_ms = 0.0
        for tid, thread in self._threads.items():
            ms = _thread_activity_ms(thread)
            if ms > best_ms:
                best_ms = ms
                best_tid = tid
        return best_tid, best_ms

    def get_thread_state(self, thread_id: str) -> dict[str, Any] | None:
        state = self._states.get(thread_id)
        return dict(state) if state is not None else None

    def _ordered_projects(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for pid, proj in self._projects.items():
            root = str(proj.get("workspaceRoot") or "")
            title = str(proj.get("title") or (Path(root).name if root else pid))
            raw_tracked = proj.get("trackedFolders") or []
            tracked_folders: list[dict[str, str]] = []
            if isinstance(raw_tracked, list):
                for tf in raw_tracked:
                    if not isinstance(tf, dict):
                        continue
                    tf_path = str(tf.get("path") or "").strip()
                    if not tf_path:
                        continue
                    tf_name = str(tf.get("name") or Path(tf_path).name).strip()
                    tracked_folders.append({"name": tf_name, "path": tf_path})
            tracked_folders.sort(key=lambda f: f["name"].lower())
            entry: dict[str, Any] = {
                "id": pid,
                "title": title,
                "workspace_root": root,
                "tracked_folders": tracked_folders,
                "default_model_selection": (
                    dict(proj["defaultModelSelection"])
                    if isinstance(proj.get("defaultModelSelection"), dict)
                    else None
                ),
            }
            out.append(entry)
        out.sort(
            key=lambda p: (
                p["title"].lower() == "no project" or "/scratch" in p["workspace_root"],
                p["title"].lower(),
            )
        )
        return out

    def _default_project_id(self) -> str | None:
        ordered = self._ordered_projects()
        if not ordered:
            return None
        # Prefer the project of the most recently updated active thread if available
        recent_threads = sorted(
            self._threads.values(),
            key=lambda t: str(t.get("updatedAt") or t.get("createdAt") or ""),
            reverse=True,
        )
        valid_ids = {p["id"] for p in ordered}
        for th in recent_threads:
            pid = str(th.get("projectId") or "")
            if pid and pid in valid_ids:
                return pid
        return ordered[0]["id"]

    def _default_model_selection(self, project_id: str | None = None) -> dict[str, Any] | None:
        if project_id:
            proj = self._projects.get(project_id) or {}
            if isinstance(proj.get("defaultModelSelection"), dict):
                return dict(proj["defaultModelSelection"])
        recent_threads = sorted(
            self._threads.values(),
            key=lambda t: str(t.get("updatedAt") or t.get("createdAt") or ""),
            reverse=True,
        )
        if project_id:
            for th in recent_threads:
                if th.get("projectId") == project_id and isinstance(th.get("modelSelection"), dict):
                    return dict(th["modelSelection"])
        for th in recent_threads:
            if isinstance(th.get("modelSelection"), dict):
                return dict(th["modelSelection"])
        for prov in self._providers:
            models = prov.get("models") or []
            if models:
                sel: dict[str, Any] = {
                    "instanceId": prov["id"],
                    "model": models[0]["slug"],
                }
                eff = models[0].get("effort")
                if isinstance(eff, dict) and eff.get("id") and eff.get("defaultValue"):
                    sel["options"] = [{"id": eff["id"], "value": eff["defaultValue"]}]
                return sel
        return None

    def get_catalog(self) -> dict[str, Any]:
        default_pid = self._default_project_id()
        return {
            "projects": self._ordered_projects(),
            "providers": list(self._providers),
            "default_project_id": default_pid,
            "default_model_selection": self._default_model_selection(default_pid),
        }

    def get_snapshot(self) -> dict[str, Any]:
        return {
            "connected": self._connected,
            "environment_id": self._environment_id,
            "active_thread_id": self._active_t3_thread_id,
            "catalog": self.get_catalog(),
        }

    def start(self) -> None:
        if not T3_DEPS_AVAILABLE or self._task is not None:
            return
        self._task = asyncio.create_task(self._run_loop(), name="triage-t3-bridge")

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        conn, self._connection = self._connection, None
        if conn is not None:
            with suppress(Exception):
                await conn.close()
        self._set_connected(False)

    def _set_connected(self, connected: bool) -> None:
        changed = self._connected != connected
        self._connected = connected
        if changed:
            for cb in list(self._connected_callbacks):
                with suppress(Exception):
                    cb(connected)

    async def _run_loop(self) -> None:
        while True:
            self._environment_id = (
                read_local_t3_environment_id(self._t3_home) or self._environment_id
            )
            endpoint = self._endpoint_finder() if self._endpoint_finder else None
            if endpoint is not None:
                try:
                    await self._serve(endpoint)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    log.info("T3 bridge connection failed: %s", exc)
            await asyncio.sleep(self._retry_delay)

    async def _serve(self, endpoint: Any) -> None:
        conn = T3Connection(self._token_provider)
        shell_ready = asyncio.Event()
        shell_ended = asyncio.Event()
        shell_error: list[Exception] = []

        async def _on_shell_value(value: Any) -> None:
            if not isinstance(value, dict):
                return
            kind = value.get("kind")
            if kind == "snapshot" and isinstance(value.get("snapshot"), dict):
                snap = value["snapshot"]
                is_project_only = (
                    "resolvedRepositoryIdentityRoots" in value
                    and not snap.get("threads")
                    and not snap.get("archivedThreads")
                )
                self._apply_shell_snapshot(snap, projects_only=is_project_only)
                shell_ready.set()
            elif kind == "events" and isinstance(value.get("events"), list):
                for ev in value["events"]:
                    if isinstance(ev, dict):
                        self._apply_shell_event(ev)
            else:
                self._apply_shell_event(value)

        def _on_shell_exit(err: Exception | None) -> None:
            shell_error.append(err or ConnectionError("T3 shell stream ended"))
            shell_ready.set()
            shell_ended.set()

        try:
            await conn.connect(endpoint)
            self._connection = conn
            await conn.subscribe(
                "orchestration.subscribeShell",
                {},
                _on_shell_value,
                on_exit=_on_shell_exit,
            )
            await asyncio.wait_for(shell_ready.wait(), timeout=15.0)
            if shell_error:
                raise shell_error[0]
            await self._fetch_provider_catalog(conn)
            self._set_connected(True)

            closed_waiter = asyncio.create_task(conn.closed.wait())
            shell_waiter = asyncio.create_task(shell_ended.wait())
            ctx_poller = (
                asyncio.create_task(self._poll_context_usage_loop())
                if self._context_poll_interval > 0
                else None
            )
            try:
                _done, pending = await asyncio.wait(
                    {closed_waiter, shell_waiter},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                    with suppress(asyncio.CancelledError):
                        await task
            finally:
                for task in (closed_waiter, shell_waiter, ctx_poller):
                    if task is not None and not task.done():
                        task.cancel()
                        with suppress(asyncio.CancelledError):
                            await task
        finally:
            await conn.close()
            if self._connection is conn:
                self._connection = None
                self._set_connected(False)

    async def _poll_context_usage_loop(self) -> None:
        while True:
            await asyncio.sleep(self._context_poll_interval)
            usage_map = await asyncio.to_thread(read_t3_context_usage_map, self._t3_home)
            if usage_map is None:
                continue
            changed: dict[str, tuple[int | None, int | None]] = {}
            for tid, st in list(self._states.items()):
                pair = usage_map.get(tid)
                used = pair[0] if pair is not None else None
                max_tok = pair[1] if pair is not None else None
                if (
                    st.get("context_used_tokens") != used
                    or st.get("context_max_tokens") != max_tok
                ):
                    st["context_used_tokens"] = used
                    st["context_max_tokens"] = max_tok
                    if pair is not None:
                        self._context_usage[tid] = pair
                    else:
                        self._context_usage.pop(tid, None)
                    changed[tid] = (used, max_tok)
            if changed and self._storage is not None:
                update_t3_context_usage(self._storage.store, changed)

    async def _fetch_provider_catalog(self, conn: Any) -> None:
        if _extract_providers_from_config is None:
            return
        try:
            cfg = await asyncio.wait_for(conn.request("server.getConfig", {}), timeout=5.0)
        except Exception as exc:  # noqa: BLE001
            log.debug("T3 server.getConfig unavailable: %s", exc)
            return
        self._providers = _extract_providers_from_config(cfg)

    def _apply_shell_snapshot(
        self, snapshot: dict[str, Any], *, projects_only: bool = False
    ) -> None:
        for proj in snapshot.get("projects") or []:
            if isinstance(proj, dict) and proj.get("id"):
                self._projects[str(proj["id"])] = proj
        if projects_only:
            return

        next_threads: dict[str, dict[str, Any]] = {}
        next_states: dict[str, dict[str, Any]] = {}
        deleted_ids: set[str] = set()
        usage_map = read_t3_context_usage_map(self._t3_home)
        if usage_map is not None:
            self._context_usage = dict(usage_map)
        for bucket in (snapshot.get("threads") or [], snapshot.get("archivedThreads") or []):
            for thread in bucket:
                if not isinstance(thread, dict) or not thread.get("id"):
                    continue
                tid = str(thread["id"])
                if thread.get("deletedAt") is not None:
                    deleted_ids.add(tid)
                    continue
                next_threads[tid] = thread
                st = derive_t3_thread_state(thread)
                if st["context_max_tokens"] is not None:
                    self._context_usage[tid] = (
                        st["context_used_tokens"],
                        st["context_max_tokens"],
                    )
                else:
                    cached_ctx = self._context_usage.get(tid)
                    if cached_ctx is not None:
                        st["context_used_tokens"] = cached_ctx[0]
                        st["context_max_tokens"] = cached_ctx[1]
                next_states[tid] = st
        self._threads = next_threads
        self._states = next_states

        inferred_tid, inferred_ms = self._infer_active_thread()
        prev_active = self._active_t3_thread_id
        if (
            self._active_t3_thread_id is None
            or self._active_t3_thread_id not in next_threads
            or inferred_ms > self._active_t3_pinned_at_ms
        ):
            self._active_t3_thread_id = inferred_tid
            if inferred_ms > self._active_t3_pinned_at_ms:
                self._active_t3_pinned_at_ms = inferred_ms

        if self._storage is not None:
            sync_t3_threads(
                self._storage.store,
                self._states,
                environment_id=self._environment_id,
                deleted_ids=deleted_ids,
                prune_missing="threads" in snapshot,
                protected_ids=self._protected_entity_ids(),
            )
        if prev_active != self._active_t3_thread_id:
            self._emit_active_thread_changed()

    def _apply_shell_event(self, payload: dict[str, Any]) -> None:
        kind = str(payload.get("kind") or "")
        event = payload.get("event") if isinstance(payload.get("event"), dict) else payload

        if kind == "project.updated" or (
            isinstance(event.get("project"), dict) and event["project"].get("id")
        ):
            proj = payload.get("project") or event.get("project")
            if isinstance(proj, dict) and proj.get("id"):
                self._projects[str(proj["id"])] = proj
            if kind == "project.updated":
                return

        if kind == "project.removed":
            pid = str(payload.get("projectId") or event.get("projectId") or "")
            if pid:
                self._projects.pop(pid, None)
            return

        if kind == "thread.removed":
            removed_id = payload.get("threadId") or event.get("threadId")
            if removed_id:
                self._remove_thread(str(removed_id))
            return

        thread = (
            payload.get("thread")
            if isinstance(payload.get("thread"), dict)
            else event.get("thread")
        )
        if isinstance(thread, dict) and thread.get("id"):
            tid = str(thread["id"])
            if thread.get("deletedAt") is not None:
                self._remove_thread(tid)
                return

            prev_thread = self._threads.get(tid)
            prev_visited = prev_thread.get("lastVisitedAt") if isinstance(prev_thread, dict) else None
            new_visited = thread.get("lastVisitedAt")
            prev_opened_ms = _thread_opened_at_ms(prev_thread) if isinstance(prev_thread, dict) else 0.0
            new_opened_ms = _thread_opened_at_ms(thread)

            opened_changed = new_opened_ms > 0.0 and new_opened_ms != prev_opened_ms
            visited_changed = bool(new_visited) and new_visited != prev_visited
            visit_suppressed = time.monotonic() < self._ignored_visit_until.get(tid, 0.0)

            prev_active = self._active_t3_thread_id
            if opened_changed or (visited_changed and not visit_suppressed):
                self._active_t3_thread_id = tid
                self._active_t3_pinned_at_ms = time.time() * 1000.0

            self._threads[tid] = thread
            state = derive_t3_thread_state(thread)
            if state["context_max_tokens"] is not None:
                self._context_usage[tid] = (
                    state["context_used_tokens"],
                    state["context_max_tokens"],
                )
            else:
                db_ctx = read_t3_context_usage_for_thread(tid, self._t3_home)
                if db_ctx is not None:
                    self._context_usage[tid] = db_ctx
                    state["context_used_tokens"] = db_ctx[0]
                    state["context_max_tokens"] = db_ctx[1]
                elif tid in self._context_usage:
                    cached_ctx = self._context_usage[tid]
                    state["context_used_tokens"] = cached_ctx[0]
                    state["context_max_tokens"] = cached_ctx[1]
            self._states[tid] = state
            if self._storage is not None:
                upsert_t3_thread(
                    self._storage.store,
                    state,
                    environment_id=self._environment_id,
                    protected_ids=self._protected_entity_ids(),
                )
            if prev_active != self._active_t3_thread_id:
                self._emit_active_thread_changed()
            return

        ev_kind = kind or str(event.get("type") or "")
        removed_id = event.get("removedThreadId") or (
            event.get("threadId") if ev_kind.endswith(("deleted", "removed")) else None
        )
        if removed_id:
            self._remove_thread(str(removed_id))

    def _protected_entity_ids(self) -> frozenset[str]:
        persistence = getattr(self._storage, "persistence", None)
        return getattr(persistence, "failed_entity_ids", frozenset())

    def _remove_thread(self, tid: str) -> None:
        self._threads.pop(tid, None)
        self._states.pop(tid, None)
        self._context_usage.pop(tid, None)
        active_cleared = self._active_t3_thread_id == tid
        if active_cleared:
            self._active_t3_thread_id = None
            self._active_t3_pinned_at_ms = 0.0
        if self._storage is not None:
            remove_t3_thread(
                self._storage.store,
                tid,
                protected_ids=self._protected_entity_ids(),
            )
        if active_cleared:
            self._emit_active_thread_changed()

    # --- T3 write-back & interactive chat commands -----------------------

    def _require_connection(self) -> Any:
        if self._connection is None or not self._connected:
            raise ConnectionError("Triage Tree is not connected to local T3 Code server")
        return self._connection

    async def update_thread_state(
        self, thread_id: str, action: str, *, snoozed_until: str | None = None
    ) -> dict[str, Any]:
        """Dispatch a thread state update command to T3 Code."""
        conn = self._require_connection()
        cmd_id = str(uuid.uuid4())
        if action == "settle":
            cmd: dict[str, Any] = {
                "type": "thread.settle",
                "commandId": cmd_id,
                "threadId": thread_id,
            }
        elif action == "unsettle":
            cmd = {
                "type": "thread.unsettle",
                "commandId": cmd_id,
                "threadId": thread_id,
                "reason": "user",
            }
        elif action == "snooze":
            if snoozed_until is not None and snoozed_until.strip():
                parsed_until = _parse_iso_dt(snoozed_until)
                if parsed_until is None:
                    raise ValueError(f"Invalid snoozed_until ISO timestamp: {snoozed_until!r}")
                until_iso = (
                    parsed_until.astimezone(datetime.timezone.utc)
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z")
                )
            else:
                until_dt = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(
                    days=_DEFAULT_SNOOZE_DAYS
                )
                until_iso = until_dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            cmd = {
                "type": "thread.snooze",
                "commandId": cmd_id,
                "threadId": thread_id,
                "snoozedUntil": until_iso,
            }
        elif action == "unsnooze":
            cmd = {
                "type": "thread.unsnooze",
                "commandId": cmd_id,
                "threadId": thread_id,
                "reason": "user",
            }
        elif action == "visit":
            # `pinnedAt` is hijacked as manualReadAt. T3's `thread.pin` preserves an existing
            # `pinnedAt` if already pinned, so unpin first to refresh `pinnedAt` past the
            # latest completed run.
            if (self._threads.get(thread_id) or {}).get("pinnedAt"):
                await conn.request(
                    "orchestration.dispatchCommand",
                    {
                        "type": "thread.unpin",
                        "commandId": str(uuid.uuid4()),
                        "threadId": thread_id,
                    },
                )
            cmd = {
                "type": "thread.pin",
                "commandId": cmd_id,
                "threadId": thread_id,
            }
        elif action == "mark_unread":
            cmd = {
                "type": "thread.unpin",
                "commandId": cmd_id,
                "threadId": thread_id,
            }
        elif action == "archive":
            cmd = {
                "type": "thread.archive",
                "commandId": cmd_id,
                "threadId": thread_id,
            }
        elif action == "unarchive":
            cmd = {
                "type": "thread.unarchive",
                "commandId": cmd_id,
                "threadId": thread_id,
            }
        else:
            raise ValueError(
                f"Unsupported T3 thread state action {action!r}; "
                "expected settle|unsettle|snooze|unsnooze|visit|mark_unread|archive|unarchive"
            )
        await conn.request("orchestration.dispatchCommand", cmd)
        return {"ok": True, "thread_id": thread_id, "action": action}

    async def rename_thread(
        self, thread_id: str, title: str | None = None, *, random_name: bool = False
    ) -> dict[str, Any]:
        """Rename a local T3 thread via `thread.metadata.update`."""
        conn = self._require_connection()
        clean_title = (title or "").strip()
        if not clean_title:
            if not random_name:
                raise ValueError("New title must not be empty")
            used_titles = [
                str(st.get("title") or "")
                for tid, st in self._states.items()
                if tid != thread_id and not st.get("archived") and not st.get("settled")
            ]
            clean_title = pick_bulgarian_name(used_titles)
        cmd: dict[str, Any] = {
            "type": "thread.metadata.update",
            "commandId": str(uuid.uuid4()),
            "threadId": thread_id,
            "title": clean_title,
        }
        await conn.request("orchestration.dispatchCommand", cmd)
        return {"ok": True, "thread_id": thread_id, "title": clean_title}

    def _configured_default_project_id(self) -> str | None:
        if self._storage is None:
            return None
        getter = getattr(self._storage, "get_default_t3_project_id", None)
        if not callable(getter):
            return None
        configured = getter()
        if not configured:
            return None
        valid_ids = {p["id"] for p in self._ordered_projects()}
        return configured if configured in valid_ids else None

    async def create_thread(
        self,
        *,
        project_id: str | None = None,
        title: str | None = None,
        model_selection: dict[str, Any] | None = None,
        branch: str | None = None,
        worktree_path: str | None = None,
    ) -> dict[str, Any]:
        """Create a new local T3 thread, using a random Bulgarian name as title by default."""
        conn = self._require_connection()
        resolved_project_id = (
            (project_id or "").strip()
            or self._configured_default_project_id()
            or self._default_project_id()
        )
        if not resolved_project_id:
            raise ValueError("No T3 project is available for creating a new agent thread")

        if model_selection is not None:
            resolved_selection = (
                _normalize_model_selection(model_selection)
                if _normalize_model_selection is not None
                else dict(model_selection)
            )
        else:
            resolved_selection = self._default_model_selection(resolved_project_id)
        if resolved_selection is None:
            raise ValueError(
                f"T3 project {resolved_project_id} has no default model selection configured"
            )

        clean_title = (title or "").strip()
        if not clean_title:
            used_titles = [
                str(st.get("title") or "")
                for st in self._states.values()
                if not st.get("archived") and not st.get("settled")
            ]
            clean_title = pick_bulgarian_name(used_titles)

        clean_branch = (branch or "").strip() or None
        clean_wt = (worktree_path or "").strip() or None

        thread_id = str(uuid.uuid4())
        cmd: dict[str, Any] = {
            "type": "thread.create",
            "commandId": str(uuid.uuid4()),
            "threadId": thread_id,
            "projectId": resolved_project_id,
            "title": clean_title,
            "modelSelection": resolved_selection,
            "runtimeMode": "full-access",
            "interactionMode": "default",
            "branch": clean_branch,
            "worktreePath": clean_wt,
            "createdBy": "user",
            "creationSource": "web",
        }
        await conn.request("orchestration.dispatchCommand", cmd)
        uri = normalize_resource_uri(
            f"t3-thread://{thread_id}", local_environment_id=self._environment_id
        )
        return {
            "thread_id": thread_id,
            "uri": uri,
            "title": clean_title,
            "project_id": resolved_project_id,
            "model_selection": resolved_selection,
            "branch": clean_branch,
            "worktree_path": clean_wt,
        }

    async def fork_thread(
        self,
        source_thread_id: str,
        *,
        title: str | None = None,
    ) -> dict[str, Any]:
        """Fork a local T3 thread from its latest stable run via `thread.fork`."""
        conn = self._require_connection()
        src_id = (source_thread_id or "").strip()
        if not src_id:
            raise ValueError("Source thread ID must not be empty")

        source_thread = self._threads.get(src_id)
        source_title = str((source_thread or {}).get("title") or "").strip()
        clean_title = (title or "").strip()
        resolved_title = (
            clean_title
            or (f"{source_title} fork" if source_title else "Forked thread")
        )

        target_thread_id = str(uuid.uuid4())
        cmd: dict[str, Any] = {
            "type": "thread.fork",
            "commandId": str(uuid.uuid4()),
            "sourceThreadId": src_id,
            "targetThreadId": target_thread_id,
            "sourcePoint": {"type": "latest_stable"},
            "createdBy": "user",
            "creationSource": "web",
        }
        if clean_title:
            cmd["title"] = clean_title

        await conn.request("orchestration.dispatchCommand", cmd)
        uri = normalize_resource_uri(
            f"t3-thread://{target_thread_id}", local_environment_id=self._environment_id
        )
        return {
            "thread_id": target_thread_id,
            "source_thread_id": src_id,
            "uri": uri,
            "title": resolved_title,
            "project_id": (
                str(source_thread.get("projectId")).strip()
                if isinstance(source_thread, dict) and source_thread.get("projectId")
                else None
            ),
        }

    async def send_prompt(self, thread_id: str, text: str) -> str:
        conn = self._require_connection()
        clean = text.strip()
        if not clean:
            raise ValueError("Prompt text must not be empty")
        command_id = str(uuid.uuid4())
        message_id = str(uuid.uuid4())
        thread = self._threads.get(thread_id) or {}
        dispatch_mode = (
            {"type": "queue_after_active"}
            if thread.get("activeRunId")
            else {"type": "start_immediately"}
        )
        await conn.request(
            "orchestration.dispatchCommand",
            {
                "type": "message.dispatch",
                "commandId": command_id,
                "threadId": thread_id,
                "messageId": message_id,
                "text": clean,
                "attachments": [],
                "createdBy": "user",
                "creationSource": "web",
                "dispatchMode": dispatch_mode,
            },
        )
        return command_id

    async def cancel_turn(self, thread_id: str) -> None:
        conn = self._require_connection()
        thread = self._threads.get(thread_id) or {}
        run_id = thread.get("activeRunId") or thread.get("latestRunId")
        if not isinstance(run_id, str) or not run_id:
            raise ValueError(f"No active run to cancel for T3 thread {thread_id}")
        await conn.request(
            "orchestration.dispatchCommand",
            {
                "type": "run.interrupt",
                "commandId": str(uuid.uuid4()),
                "threadId": thread_id,
                "runId": run_id,
            },
        )

    async def resolve_permission(
        self,
        thread_id: str,
        request_id: str,
        approved: bool,
        note: str = "",
    ) -> None:
        conn = self._require_connection()
        cmd: dict[str, Any] = {
            "type": "runtime-request.respond",
            "commandId": str(uuid.uuid4()),
            "threadId": thread_id,
            "requestId": request_id,
            "decision": "accept" if approved else "decline",
        }
        trimmed_note = note.strip()
        pending = (self._threads.get(thread_id) or {}).get("pendingRuntimeRequest")
        supports_feedback = not (
            isinstance(pending, dict) and pending.get("supportsFeedback") is False
        )
        if not approved and trimmed_note and supports_feedback:
            cmd["feedback"] = trimmed_note
        await conn.request("orchestration.dispatchCommand", cmd)

    # --- Per-thread live chat stream for @misli/chat-ui ------------------

    @asynccontextmanager
    async def open_chat_stream(
        self, thread_id: str
    ) -> AsyncIterator[asyncio.Queue[dict[str, Any]]]:
        """Subscribe to a T3 thread projection and enqueue `@misli/chat-ui` snapshots/updates."""
        conn = self._require_connection()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=64)
        projection: dict[str, Any] = {}
        stream_id: str | None = None
        closed = False

        def push_frame(frame: dict[str, Any]) -> None:
            if closed:
                return
            if queue.full():
                with suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
            with suppress(asyncio.QueueFull):
                queue.put_nowait(frame)

        def build_payload(frame_type: str) -> dict[str, Any]:
            entities = map_projection_to_entities(projection)
            messages = entities_to_chat_messages(entities)
            shell_thread = self._threads.get(thread_id)
            proj_thread = projection.get("thread")
            merged_thread: dict[str, Any] = {"id": thread_id}
            if isinstance(shell_thread, dict):
                merged_thread.update(shell_thread)
            if isinstance(proj_thread, dict):
                merged_thread.update(proj_thread)
            if not merged_thread.get("pendingRuntimeRequest"):
                for req in projection.get("runtimeRequests") or []:
                    if isinstance(req, dict) and map_pending_permission(thread_id, req) is not None:
                        merged_thread["pendingRuntimeRequest"] = req
                        break
            state = derive_t3_thread_state(merged_thread)
            active_pt_id = merged_thread.get("activeProviderThreadId")
            proj_ctx = _extract_projection_context_usage(
                projection,
                active_provider_thread_id=(
                    str(active_pt_id) if isinstance(active_pt_id, str) else None
                ),
            )
            if proj_ctx is not None:
                state["context_used_tokens"] = proj_ctx[0]
                state["context_max_tokens"] = proj_ctx[1]
                if self._context_usage.get(thread_id) != proj_ctx:
                    self._context_usage[thread_id] = proj_ctx
                    cached_state = self._states.get(thread_id)
                    if cached_state is not None:
                        cached_state["context_used_tokens"] = proj_ctx[0]
                        cached_state["context_max_tokens"] = proj_ctx[1]
                    if self._storage is not None:
                        update_t3_context_usage(self._storage.store, {thread_id: proj_ctx})
            return {
                "type": frame_type,
                "thread_id": thread_id,
                "title": state["title"],
                "state": state,
                "is_running": state["is_running"],
                "pending_request": state["pending_request"],
                "messages": messages,
            }

        async def _on_thread_value(value: Any) -> None:
            if closed or not isinstance(value, dict):
                return
            kind = value.get("kind")
            changed = False
            frame_type = "update"
            if kind == "snapshot" and isinstance(value.get("projection"), dict):
                projection.clear()
                projection.update(value["projection"])
                changed = True
                frame_type = "snapshot"
            elif kind in ("delta", "event"):
                changed = _apply_thread_delta(projection, value)
            elif kind == "events" and isinstance(value.get("events"), list):
                for ev in value["events"]:
                    if isinstance(ev, dict):
                        changed = _apply_thread_delta(projection, ev) or changed
            if changed:
                push_frame(build_payload(frame_type))

        def _on_thread_exit(err: Exception | None) -> None:
            push_frame(
                {
                    "type": "closed",
                    "thread_id": thread_id,
                    "error": str(err) if err else None,
                }
            )

        stream_id = await conn.subscribe(
            "orchestration.subscribeThread",
            {"threadId": thread_id},
            _on_thread_value,
            on_exit=_on_thread_exit,
        )
        try:
            yield queue
        finally:
            closed = True
            if stream_id is not None:
                with suppress(Exception):
                    await conn.unsubscribe(stream_id)


def _apply_thread_delta(projection: dict[str, Any], payload: dict[str, Any]) -> bool:
    """Delegate incremental projection updates to Vii's T3Backend delta helper."""
    if _ViiT3Backend is not None:
        return bool(_ViiT3Backend._apply_thread_delta(_ViiT3Backend, projection, payload))  # type: ignore[arg-type]
    return False
