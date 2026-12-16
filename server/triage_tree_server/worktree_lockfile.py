"""Atomic file-based worktree lock stored inside each worktree's git metadata dir.

For a primary worktree, the lock lives at `<repo>/.git/triage.lock.json`.
For a linked worktree, it lives at `<repo>/.git/worktrees/<name>/triage.lock.json`.

Keeping the lock inside git's per-worktree metadata directory works identically for
primary and linked worktrees, never pollutes `git status`, requires no `.gitignore`
entry, and allows local CLI agents and TriageTree to coordinate cooperatively.
"""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

LOCK_FILENAME = "triage.lock.json"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def resolve_git_dirs(worktree_path: str | Path) -> tuple[Path, Path] | None:
    """Resolve `(git_dir, common_dir)` for a checkout/worktree without spawning git."""
    repo = Path(worktree_path)
    dot_git = repo / ".git"
    try:
        if dot_git.is_dir():
            git_dir = dot_git
        elif dot_git.is_file():
            lines = dot_git.read_text(encoding="utf-8", errors="replace").splitlines()
            if not lines:
                return None
            first_line = lines[0].strip()
            if not first_line.startswith("gitdir:"):
                return None
            raw_dir = first_line[len("gitdir:") :].strip()
            if not raw_dir:
                return None
            git_dir = Path(raw_dir)
            if not git_dir.is_absolute():
                git_dir = (repo / git_dir).resolve()
        else:
            return None
    except OSError:
        return None

    common_dir = git_dir
    commondir_file = git_dir / "commondir"
    try:
        if commondir_file.is_file():
            raw_common = commondir_file.read_text(encoding="utf-8", errors="replace").strip()
            if raw_common:
                cand = Path(raw_common)
                common_dir = cand if cand.is_absolute() else (git_dir / cand).resolve()
    except OSError:
        pass
    return git_dir, common_dir


def resolve_worktree_lockfile_path(worktree_path: str | Path | None) -> Path | None:
    if not worktree_path:
        return None
    resolved = resolve_git_dirs(worktree_path)
    if resolved is None:
        return None
    git_dir, _ = resolved
    return git_dir / LOCK_FILENAME


@dataclass(frozen=True)
class WorktreeLockFileData:
    issue_id: str | None = None
    agent_id: str | None = None
    owner: str | None = None
    source: str | None = None
    acquired_at: str | None = None
    pid: int | None = None

    @property
    def display_owner(self) -> str:
        return (self.owner or self.agent_id or self.issue_id or "external").strip() or "external"


def _clean_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def read_worktree_lockfile(worktree_path: str | Path | None) -> WorktreeLockFileData | None:
    """Read `<git-dir>/triage.lock.json` if present. Tolerates simple external JSON or plain text."""
    lock_path = resolve_worktree_lockfile_path(worktree_path)
    if lock_path is None:
        return None
    try:
        raw = lock_path.read_text(encoding="utf-8", errors="replace").strip()
    except FileNotFoundError:
        return None
    except OSError:
        return None

    if not raw:
        return WorktreeLockFileData(owner="external", source="external")

    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return WorktreeLockFileData(owner=raw.splitlines()[0].strip() or "external", source="external")

    if isinstance(parsed, dict):
        issue_id = _clean_str(parsed.get("issue_id"))
        agent_id = _clean_str(parsed.get("agent_id") or parsed.get("agent"))
        owner = _clean_str(parsed.get("owner") or parsed.get("holder") or agent_id or issue_id)
        source = _clean_str(parsed.get("source")) or (
            "triage-tree" if issue_id and not agent_id else "external"
        )
        acquired_at = _clean_str(parsed.get("acquired_at") or parsed.get("locked_at"))
        raw_pid = parsed.get("pid")
        pid = int(raw_pid) if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) else None
        return WorktreeLockFileData(
            issue_id=issue_id,
            agent_id=agent_id,
            owner=owner,
            source=source,
            acquired_at=acquired_at,
            pid=pid,
        )

    return WorktreeLockFileData(owner=_clean_str(parsed) or "external", source="external")


def _atomic_write_json(target: Path, payload: dict[str, Any]) -> None:
    encoded = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(prefix=".triage-lock-", suffix=".tmp", dir=str(target.parent))
    try:
        try:
            os.write(fd, encoded)
        finally:
            os.close(fd)
        os.replace(tmp_name, target)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def acquire_worktree_lockfile(
    worktree_path: str | Path | None,
    *,
    issue_id: str | None = None,
    agent_id: str | None = None,
    owner: str | None = None,
    source: str = "triage-tree",
    acquired_at: str | None = None,
    force: bool = False,
) -> tuple[bool, WorktreeLockFileData | None]:
    """Atomically acquire (or update own) `<git-dir>/triage.lock.json`.

    Returns `(True, written_data)` on success, `(True, None)` if `worktree_path` is not a git
    worktree, or `(False, existing_data)` when held by a conflicting owner and `force=False`.
    """
    lock_path = resolve_worktree_lockfile_path(worktree_path)
    if lock_path is None or not lock_path.parent.is_dir():
        return True, None

    ts = acquired_at or _now_iso()
    clean_issue = _clean_str(issue_id)
    clean_agent = _clean_str(agent_id)
    clean_owner = _clean_str(owner) or clean_agent or clean_issue or "triage-tree"
    payload: dict[str, Any] = {
        "version": 1,
        "issue_id": clean_issue,
        "agent_id": clean_agent,
        "owner": clean_owner,
        "source": source,
        "pid": os.getpid(),
        "acquired_at": ts,
    }
    encoded = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    written = WorktreeLockFileData(
        issue_id=clean_issue,
        agent_id=clean_agent,
        owner=clean_owner,
        source=source,
        acquired_at=ts,
        pid=os.getpid(),
    )

    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    try:
        fd = os.open(str(lock_path), flags, 0o644)
    except FileExistsError:
        existing = read_worktree_lockfile(worktree_path)
        same_owner = bool(
            existing is not None
            and (
                (clean_issue and existing.issue_id == clean_issue)
                or (clean_agent and existing.agent_id == clean_agent and existing.issue_id is None)
            )
        )
        if not force and not same_owner and existing is not None:
            return False, existing
        _atomic_write_json(lock_path, payload)
        return True, written
    except OSError:
        return True, None
    else:
        try:
            os.write(fd, encoded)
        finally:
            os.close(fd)
        return True, written


def release_worktree_lockfile(
    worktree_path: str | Path | None,
    *,
    expected_issue_id: str | None = None,
    force: bool = False,
) -> bool:
    """Remove `<git-dir>/triage.lock.json` if owned by `expected_issue_id` or `force=True`."""
    lock_path = resolve_worktree_lockfile_path(worktree_path)
    if lock_path is None or not lock_path.exists():
        return False

    if not force and expected_issue_id:
        existing = read_worktree_lockfile(worktree_path)
        if existing is not None and existing.issue_id and existing.issue_id != expected_issue_id:
            return False
        if existing is not None and existing.issue_id is None and existing.source != "triage-tree":
            return False

    try:
        lock_path.unlink(missing_ok=True)
        return True
    except OSError:
        return False
