"""Qt-free launcher bridge for opening or focusing the standalone Chat window."""

from __future__ import annotations

import importlib.util
import logging
import os
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from triage_tree_server.chat_window.instance_check import (
    is_instance_lock_held,
    launch_flock,
    lock_path_for_data_dir,
    probe_running_instance,
    send_open_thread,
)

DEFAULT_DEV_FRONTEND_URL = "http://127.0.0.1:5174"
log = logging.getLogger(__name__)


class ChatWindowLaunchError(RuntimeError):
    """Raised when the desktop Chat window cannot be opened or spawned."""

    def __init__(self, message: str, *, status_code: int = 500) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass(frozen=True)
class ChatWindowResult:
    action: Literal["focused", "launched"]
    thread_id: str | None
    pid: int


def resolve_frontend_url(server_url: str, frontend_url: str | None = None) -> str:
    """Resolve the URL the Qt WebEngineView should load for /chat."""
    if frontend_url and frontend_url.strip():
        return frontend_url.strip().rstrip("/")
    env_frontend = os.environ.get("TRIAGE_TREE_FRONTEND_URL", "").strip()
    if env_frontend:
        return env_frontend.rstrip("/")
    if os.environ.get("TRIAGE_TREE_FRONTEND_DEV", "").strip():
        return DEFAULT_DEV_FRONTEND_URL
    return server_url.rstrip("/")


def _desktop_deps_available() -> bool:
    return (
        importlib.util.find_spec("PySide6") is not None
        and importlib.util.find_spec("PySide6.QtWebEngineQuick") is not None
    )


def _read_log_since(log_path: Path, offset: int, max_chars: int = 2000) -> str:
    try:
        with open(log_path, "rb") as handle:
            if offset > 0:
                handle.seek(offset)
            text = handle.read().decode("utf-8", errors="replace").strip()
        return text[-max_chars:] if len(text) > max_chars else text
    except OSError:
        return ""


def open_or_launch_chat_window(
    thread_id: str | None,
    *,
    server_url: str,
    data_dir: Path,
    frontend_url: str | None = None,
    wait_ready_s: float = 10.0,
) -> ChatWindowResult:
    """Focus/switch an existing Chat window or spawn a new detached instance."""
    resolved_server = server_url.rstrip("/")
    resolved_frontend = resolve_frontend_url(resolved_server, frontend_url)
    lock_path = lock_path_for_data_dir(data_dir)

    with launch_flock(data_dir):
        existing = probe_running_instance(lock_path)
        if existing is not None:
            try:
                send_open_thread(existing, thread_id)
                return ChatWindowResult(
                    action="focused",
                    thread_id=thread_id,
                    pid=existing.pid,
                )
            except Exception:
                # Instance died right as we sent the request; fall through to check reservation / spawn fresh.
                pass

        # If another chat window process already holds the single-instance reservation
        # (e.g. a slow cold start still initializing Qt), wait for it rather than spawning a duplicate.
        if is_instance_lock_held(data_dir):
            wait_deadline = time.monotonic() + max(wait_ready_s, 1.0)
            while time.monotonic() < wait_deadline:
                live = probe_running_instance(lock_path, timeout=0.2, cleanup_stale=False)
                if live is not None:
                    try:
                        send_open_thread(live, thread_id)
                        return ChatWindowResult(
                            action="focused",
                            thread_id=thread_id,
                            pid=live.pid,
                        )
                    except Exception:
                        pass
                if not is_instance_lock_held(data_dir):
                    break
                time.sleep(0.05)
            else:
                raise ChatWindowLaunchError(
                    "Chat window is still starting up; please try again shortly",
                    status_code=503,
                )

        if not _desktop_deps_available():
            raise ChatWindowLaunchError(
                "PySide6 with QtWebEngine is not installed in this Python environment. "
                "Install it with: pip install 'triage-tree-server[desktop]'",
                status_code=501,
            )

        data_dir.mkdir(parents=True, exist_ok=True)
        log_path = data_dir / "chat_window.log"

        cmd = [sys.executable]
        if sys.version_info >= (3, 11):
            # -P prevents CWD from shadowing installed packages (e.g. a sibling ./sivkit repo dir)
            cmd.append("-P")
        cmd.extend(
            [
                "-m",
                "triage_tree_server.chat_window",
                "--server-url",
                resolved_server,
                "--data-dir",
                str(data_dir),
            ]
        )
        if resolved_frontend != resolved_server:
            cmd.extend(["--frontend-url", resolved_frontend])
        if thread_id:
            cmd.extend(["--thread-id", thread_id])

        env = os.environ.copy()
        env.setdefault("QT_QUICK_BACKEND", "software")

        log_offset = log_path.stat().st_size if log_path.exists() else 0
        with open(log_path, "ab") as log_file:
            proc = subprocess.Popen(
                cmd,
                cwd=str(data_dir),
                stdin=subprocess.DEVNULL,
                stdout=log_file,
                stderr=log_file,
                env=env,
                start_new_session=True,
                close_fds=True,
            )

        # Wait briefly for either fast startup failure or the new control server lockfile
        deadline = time.monotonic() + max(0.0, wait_ready_s)
        while time.monotonic() < deadline:
            exit_code = proc.poll()
            if exit_code is not None:
                if exit_code == 0:
                    # Child handed off to another instance that came up concurrently
                    live = probe_running_instance(lock_path)
                    return ChatWindowResult(
                        action="focused",
                        thread_id=thread_id,
                        pid=live.pid if live is not None else proc.pid,
                    )
                output = _read_log_since(log_path, log_offset)
                detail = f"Chat window exited immediately (code {exit_code}, log: {log_path})"
                if output:
                    detail = f"{detail}\n{output}"
                log.error("%s", detail)
                raise ChatWindowLaunchError(detail, status_code=503)

            live = probe_running_instance(lock_path, timeout=0.15, cleanup_stale=False)
            if live is not None and live.pid == proc.pid:
                break
            time.sleep(0.05)

        return ChatWindowResult(
            action="launched",
            thread_id=thread_id,
            pid=proc.pid,
        )
