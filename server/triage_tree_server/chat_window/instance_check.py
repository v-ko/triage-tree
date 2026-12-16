"""Single-instance lockfile and loopback control-server client for the chat window."""

from __future__ import annotations

import contextlib
import ctypes
import errno
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

LOCK_FILENAME = ".chat_window.lock"
LAUNCH_LOCK_FILENAME = ".chat_window.launch.lock"
INSTANCE_LOCK_FILENAME = ".chat_window.instance.lock"
APP_ID = "triage-tree-chat"
TOKEN_HEADER = "X-Chat-Window-Token"


@dataclass(frozen=True)
class LockInfo:
    pid: int
    port: int
    token: str


def lock_path_for_data_dir(data_dir: Path) -> Path:
    return data_dir / LOCK_FILENAME


def launch_lock_path_for_data_dir(data_dir: Path) -> Path:
    return data_dir / LAUNCH_LOCK_FILENAME


def instance_lock_path_for_data_dir(data_dir: Path) -> Path:
    return data_dir / INSTANCE_LOCK_FILENAME


def is_process_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        kernel32 = ctypes.windll.kernel32
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        ERROR_ACCESS_DENIED = 5
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return kernel32.GetLastError() == ERROR_ACCESS_DENIED
        try:
            exit_code = ctypes.c_ulong(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        return True
    return True


def read_lock(lock_path: Path) -> LockInfo | None:
    try:
        raw = lock_path.read_text(encoding="utf-8")
        data = json.loads(raw)
        pid = int(data["pid"])
        port = int(data["port"])
        token = str(data["token"])
        if pid <= 0 or not (1 <= port <= 65535) or not token:
            return None
        return LockInfo(pid=pid, port=port, token=token)
    except (OSError, ValueError, KeyError, TypeError):
        return None


def write_lock_file(lock_path: Path, port: int, token: str, pid: int | None = None) -> LockInfo:
    """Atomically write the lock file with user-only (0600) permissions."""
    resolved_pid = os.getpid() if pid is None else pid
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"pid": resolved_pid, "port": port, "token": token})

    fd, tmp_name = tempfile.mkstemp(prefix=".chat_window.lock.", dir=str(lock_path.parent))
    try:
        if os.name != "nt":
            os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.replace(tmp_name, lock_path)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
    return LockInfo(pid=resolved_pid, port=port, token=token)


def release_lock_file(lock_path: Path, *, expected_pid: int | None = None) -> None:
    """Remove the lock file only if it still belongs to expected_pid (default: current PID)."""
    pid_to_match = os.getpid() if expected_pid is None else expected_pid
    current = read_lock(lock_path)
    if current is not None and current.pid != pid_to_match:
        return
    with contextlib.suppress(OSError):
        lock_path.unlink()


def _loopback_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def probe_running_instance(
    lock_path: Path,
    *,
    timeout: float = 0.5,
    cleanup_stale: bool = True,
) -> LockInfo | None:
    """Return LockInfo if a live chat window responds to /health, else None."""
    info = read_lock(lock_path)
    if info is None:
        return None

    if not is_process_alive(info.pid):
        if cleanup_stale:
            release_lock_file(lock_path, expected_pid=info.pid)
        return None

    url = f"http://127.0.0.1:{info.port}/health"
    req = urllib.request.Request(url, method="GET")
    try:
        with _loopback_opener().open(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            body = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None

    if body.get("app") == APP_ID and body.get("pid") == info.pid:
        return info
    return None


def send_open_thread(
    info: LockInfo,
    thread_id: str | None,
    *,
    timeout: float = 2.0,
) -> dict:
    """Ask a running chat window instance to open/switch to thread_id and raise itself."""
    url = f"http://127.0.0.1:{info.port}/open"
    data = json.dumps({"thread_id": thread_id}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            TOKEN_HEADER: info.token,
        },
    )
    with _loopback_opener().open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


@contextlib.contextmanager
def launch_flock(data_dir: Path) -> Iterator[None]:
    """Serialize chat-window launch attempts across concurrent requests."""
    data_dir.mkdir(parents=True, exist_ok=True)
    path = launch_lock_path_for_data_dir(data_dir)
    try:
        import fcntl
    except ImportError:
        yield
        return

    with open(path, "a+", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


class InstanceLock:
    """Process-lifetime exclusive flock reserving single-instance ownership."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._handle = None

    def try_acquire(self) -> bool:
        if self._handle is not None:
            return True
        self._path.parent.mkdir(parents=True, exist_ok=True)
        try:
            import fcntl
        except ImportError:
            return True

        handle = open(self._path, "a+", encoding="utf-8")
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            handle.close()
            return False
        except Exception:
            handle.close()
            raise
        self._handle = handle
        return True

    def release(self) -> None:
        handle = self._handle
        self._handle = None
        if handle is None:
            return
        try:
            import fcntl

            with contextlib.suppress(OSError):
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        except ImportError:
            pass
        with contextlib.suppress(OSError):
            handle.close()


def is_instance_lock_held(data_dir: Path) -> bool:
    """Return True if another chat window process holds the single-instance reservation."""
    lock = InstanceLock(instance_lock_path_for_data_dir(data_dir))
    if lock.try_acquire():
        lock.release()
        return False
    return True
