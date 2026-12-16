"""Git worktree discovery, creation, and TriageTree Project worktree management."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from sivkit.storage.in_memory_store import InMemoryStore

from triage_tree_server.actions.worktrees import (
    bind_issue_to_worktree,
    clear_project_worktrees,
    ensure_primary_worktree_slot,
    is_t3_scratch_path,
    normalize_fs_path,
    reconcile_project_worktrees,
    set_project_workspace,
    update_worktree_sync_status,
)
from triage_tree_server.model import (
    Folder,
    IssueWorktreeBinding,
    ProjectWorkspace,
    T3Thread,
    TaskItem,
    TreeNode,
    WorktreeSlot,
    issue_worktree_binding_id,
    primary_worktree_slot_id,
    project_workspace_id,
)
from triage_tree_server.worktree_lockfile import (
    LOCK_FILENAME,
    read_worktree_lockfile,
    resolve_git_dirs,
)

log = logging.getLogger(__name__)
_SLUG_RE = re.compile(r"[^a-zA-Z0-9._-]+")


def _slugify_branch(branch: str) -> str:
    slug = _SLUG_RE.sub("-", branch.strip().replace("/", "-")).strip("-.")
    return slug[:64] or "worktree"


def find_enclosing_project_id(store: InMemoryStore, node_id: str | None) -> str | None:
    """Walk up from `node_id` to find the nearest non-archived Folder with `is_project=True`."""
    cur_id = (node_id or "").strip()
    seen: set[str] = set()
    while cur_id and cur_id not in seen:
        seen.add(cur_id)
        ent = store.find_one(id=cur_id)
        if not isinstance(ent, TreeNode):
            break
        if isinstance(ent, Folder) and ent.is_project and not ent.archived_at:
            # Verify no ancestor of this project is archived
            anc = ent
            anc_seen = {anc.id}
            archived = False
            while anc.parent_id and anc.parent_id not in anc_seen:
                anc_seen.add(anc.parent_id)
                parent_ent = store.find_one(id=anc.parent_id)
                if not isinstance(parent_ent, TreeNode):
                    break
                if getattr(parent_ent, "archived_at", None):
                    archived = True
                    break
                anc = parent_ent
            if not archived:
                return ent.id
        cur_id = ent.parent_id
    return None


def get_project_workspace(store: InMemoryStore, project_id: str) -> ProjectWorkspace | None:
    ent = store.find_one(id=project_workspace_id(project_id))
    return ent if isinstance(ent, ProjectWorkspace) else None


def get_effective_worktree_slot(
    store: InMemoryStore,
    issue_id: str,
    *,
    ensure_primary: bool = True,
) -> tuple[str | None, WorktreeSlot | None]:
    """Return `(project_id, effective_slot)` for an issue, or `(None, None)` if outside a repo-bound Project."""
    project_id = find_enclosing_project_id(store, issue_id)
    if not project_id:
        return None, None
    ws = get_project_workspace(store, project_id)
    if ws is None or not ws.repo_path:
        return None, None

    binding = store.find_one(id=issue_worktree_binding_id(issue_id))
    if isinstance(binding, IssueWorktreeBinding):
        slot = store.find_one(id=binding.parent_id)
        if isinstance(slot, WorktreeSlot) and slot.parent_id == project_id:
            return project_id, slot

    primary = store.find_one(id=primary_worktree_slot_id(project_id))
    if isinstance(primary, WorktreeSlot):
        return project_id, primary
    if ensure_primary:
        return project_id, ensure_primary_worktree_slot(
            store,
            project_id,
            worktree_path=ws.repo_path,
        )
    return project_id, None


def is_agent_worktree_compatible(
    agent_worktree_path: str | None,
    slot: WorktreeSlot,
    repo_path: str | None = None,
    *,
    agent_t3_project_id: str | None = None,
    project_t3_project_id: str | None = None,
) -> bool:
    """Return True if a T3Thread's physical `worktree_path` matches `slot`."""
    if (
        agent_t3_project_id
        and project_t3_project_id
        and agent_t3_project_id != project_t3_project_id
    ):
        return False

    def _canon(p: str | None) -> str | None:
        norm = normalize_fs_path(p)
        if not norm:
            return None
        try:
            return os.path.realpath(norm)
        except OSError:
            return norm

    ag = _canon(agent_worktree_path)
    sl = _canon(slot.worktree_path)
    rp = _canon(repo_path)

    if slot.is_primary:
        if not ag:
            return True
        if sl and ag == sl:
            return True
        if rp and ag == rp:
            return True
        return False

    if not ag or not sl:
        return False
    if ag == sl:
        return True
    # Multi-repo umbrella T3 worktree: `<umbrella_wt>/<repo_name> == slot_wt`
    if rp:
        repo_name = os.path.basename(rp)
        if repo_name and os.path.normpath(os.path.join(ag, repo_name)) == sl:
            return True
    return False


async def _run_git(
    repo_path: str,
    *args: str,
    timeout: float = 10.0,
) -> tuple[int, str, str]:
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["LC_ALL"] = "C"
    proc = await asyncio.create_subprocess_exec(
        "git",
        "-C",
        repo_path,
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise RuntimeError(f"git {' '.join(args[:2])} timed out")
    return (
        int(proc.returncode or 0),
        stdout_b.decode("utf-8", errors="replace"),
        stderr_b.decode("utf-8", errors="replace"),
    )


_AHEAD_RE = re.compile(r"\bahead\s+(\d+)\b")
_BEHIND_RE = re.compile(r"\bbehind\s+(\d+)\b")


def parse_upstream_track(track: str) -> tuple[int, int]:
    """Parse git `%(upstream:track,nobracket)` (with `LC_ALL=C`) into `(ahead, behind)`."""
    ahead_m = _AHEAD_RE.search(track)
    behind_m = _BEHIND_RE.search(track)
    return (
        int(ahead_m.group(1)) if ahead_m else 0,
        int(behind_m.group(1)) if behind_m else 0,
    )


async def get_repo_branch_sync_map(repo_path: str) -> dict[str, tuple[int, int, str | None]]:
    """Return `{branch_name: (ahead, behind, upstream)}` for all local branches in one git call."""
    norm = normalize_fs_path(repo_path)
    if not norm or not Path(norm).is_dir():
        return {}
    try:
        rc, stdout, _ = await _run_git(
            norm,
            "for-each-ref",
            "--format=%(refname:short)\t%(upstream:short)\t%(upstream:track,nobracket)",
            "refs/heads",
            timeout=5.0,
        )
    except (OSError, RuntimeError):
        return {}
    if rc != 0:
        return {}
    result: dict[str, tuple[int, int, str | None]] = {}
    for raw_line in stdout.splitlines():
        parts = raw_line.split("\t")
        if not parts or not parts[0].strip():
            continue
        branch = parts[0].strip()
        upstream = parts[1].strip() if len(parts) > 1 and parts[1].strip() else None
        track = parts[2].strip() if len(parts) > 2 else ""
        ahead, behind = parse_upstream_track(track) if upstream else (0, 0)
        result[branch] = (ahead, behind, upstream)
    return result


async def get_worktree_sync_status(
    worktree_path: str, branch: str | None = None
) -> tuple[int, int, str | None]:
    """Return `(ahead_count, behind_count, upstream_name)` for a single git worktree."""
    norm = normalize_fs_path(worktree_path)
    if not norm or not Path(norm).is_dir():
        return 0, 0, None
    if branch:
        try:
            rc, stdout, _ = await _run_git(
                norm,
                "for-each-ref",
                "--format=%(upstream:short)\t%(upstream:track,nobracket)",
                f"refs/heads/{branch}",
                timeout=5.0,
            )
            if rc == 0 and stdout.strip():
                parts = stdout.splitlines()[0].split("\t")
                upstream = parts[0].strip() or None
                track = parts[1].strip() if len(parts) > 1 else ""
                ahead, behind = parse_upstream_track(track) if upstream else (0, 0)
                return ahead, behind, upstream
        except (OSError, RuntimeError):
            pass
    try:
        rc_up, out_up, _ = await _run_git(
            norm,
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
            timeout=5.0,
        )
    except (OSError, RuntimeError):
        return 0, 0, None
    if rc_up != 0:
        return 0, 0, None
    upstream = out_up.strip() or None
    if not upstream:
        return 0, 0, None

    try:
        rc_cnt, out_cnt, _ = await _run_git(
            norm,
            "rev-list",
            "--left-right",
            "--count",
            f"HEAD...{upstream}",
            timeout=5.0,
        )
    except (OSError, RuntimeError):
        return 0, 0, upstream
    if rc_cnt != 0:
        return 0, 0, upstream
    parts = out_cnt.strip().split()
    if len(parts) != 2:
        return 0, 0, upstream
    try:
        return max(0, int(parts[0])), max(0, int(parts[1])), upstream
    except ValueError:
        return 0, 0, upstream


async def fetch_repo(repo_path: str, *, timeout: float = 20.0) -> bool:
    """Run non-interactive `git fetch --prune` if the repo has any remotes."""
    norm = normalize_fs_path(repo_path)
    if not norm or not Path(norm).is_dir():
        return False
    try:
        rc_rem, out_rem, _ = await _run_git(norm, "remote", timeout=5.0)
        if rc_rem != 0 or not out_rem.strip():
            return False
        rc, _, stderr = await _run_git(norm, "fetch", "--prune", "--quiet", timeout=timeout)
        if rc != 0:
            log.debug("git fetch failed for %s: %s", norm, stderr.strip())
            return False
        return True
    except (OSError, RuntimeError) as exc:
        log.debug("git fetch error for %s: %s", norm, exc)
        return False


def parse_git_worktree_porcelain(output: str, repo_path: str | None = None) -> list[dict[str, Any]]:
    """Parse `git worktree list --porcelain` output into normalized slot dicts."""
    entries: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None

    def flush() -> None:
        nonlocal current
        if current and current.get("worktree_path"):
            if not current.get("bare") and not current.get("prunable"):
                entries.append(current)
        current = None

    for raw_line in output.splitlines():
        line = raw_line.strip()
        if not line:
            flush()
            continue
        if line.startswith("worktree "):
            flush()
            current = {
                "worktree_path": normalize_fs_path(line[len("worktree ") :]),
                "branch": None,
                "is_primary": False,
                "bare": False,
                "prunable": False,
            }
        elif current is not None:
            if line.startswith("branch "):
                ref = line[len("branch ") :].strip()
                if ref.startswith("refs/heads/"):
                    ref = ref[len("refs/heads/") :]
                current["branch"] = ref or None
            elif line == "bare":
                current["bare"] = True
            elif line.startswith("prunable"):
                current["prunable"] = True
    flush()

    if not entries:
        return []

    norm_repo = normalize_fs_path(repo_path)
    matched_primary = False
    if norm_repo:
        for entry in entries:
            if entry["worktree_path"] == norm_repo:
                entry["is_primary"] = True
                matched_primary = True
                break
    if not matched_primary:
        entries[0]["is_primary"] = True
    return entries


def _stat_sig(path: Path) -> tuple[int, int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size, st.st_ino)


def _resolve_git_dirs(repo_path: str) -> tuple[Path, Path] | None:
    """Resolve `(git_dir, common_dir)` for a checkout without spawning git."""
    return resolve_git_dirs(repo_path)


def _head_ref_stat(head_path: Path, common_dir: Path) -> tuple[str | None, tuple[int, int, int] | None]:
    try:
        content = head_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None, None
    if content.startswith("ref:"):
        ref_rel = content[len("ref:") :].strip()
        if ref_rel:
            return ref_rel, _stat_sig(common_dir / ref_rel)
    return content or None, None


def compute_git_worktree_fingerprint(repo_path: str) -> tuple[Any, ...] | None:
    """Build a cheap stat-only fingerprint of `.git` worktree, HEAD, ref, and lock metadata."""
    norm = normalize_fs_path(repo_path)
    if not norm:
        return None
    resolved = _resolve_git_dirs(norm)
    if resolved is None:
        return None
    git_dir, common_dir = resolved

    entries: list[tuple[Any, ...]] = [
        ("dirs", str(git_dir), str(common_dir)),
        ("HEAD", _stat_sig(git_dir / "HEAD"), _head_ref_stat(git_dir / "HEAD", common_dir)),
        ("lock", _stat_sig(git_dir / LOCK_FILENAME)),
        ("packed_refs", _stat_sig(common_dir / "packed-refs")),
        ("fetch_head", _stat_sig(common_dir / "FETCH_HEAD")),
    ]
    if common_dir != git_dir:
        entries.append(
            (
                "common_HEAD",
                _stat_sig(common_dir / "HEAD"),
                _head_ref_stat(common_dir / "HEAD", common_dir),
            )
        )
        entries.append(("common_lock", _stat_sig(common_dir / LOCK_FILENAME)))

    wt_dir = common_dir / "worktrees"
    entries.append(("worktrees", _stat_sig(wt_dir)))
    try:
        with os.scandir(wt_dir) as it:
            wt_names = sorted(e.name for e in it if e.is_dir(follow_symlinks=False))
    except OSError:
        wt_names = []
    for name in wt_names:
        sub = wt_dir / name
        entries.append(
            (
                "wt",
                name,
                _stat_sig(sub / "HEAD"),
                _head_ref_stat(sub / "HEAD", common_dir),
                _stat_sig(sub / "gitdir"),
                _stat_sig(sub / LOCK_FILENAME),
            )
        )
    return tuple(entries)


def _compute_slot_dirs_fingerprint(paths: Iterable[str]) -> tuple[tuple[str, bool], ...]:
    unique_paths = sorted({p for p in paths if p})
    return tuple((p, os.path.isdir(p)) for p in unique_paths)


def _compute_project_fingerprint(
    repo_path: str, slot_paths: Iterable[str]
) -> tuple[str, tuple[Any, ...] | None, tuple[tuple[str, bool], ...]]:
    return (
        repo_path,
        compute_git_worktree_fingerprint(repo_path),
        _compute_slot_dirs_fingerprint(slot_paths),
    )


async def discover_git_worktrees(repo_path: str) -> list[dict[str, Any]] | None:
    """Discover worktrees via `git worktree list --porcelain`.

    Returns `None` when git cannot be queried (missing dir, timeout, non-zero exit)
    so callers can distinguish a failed scan from an authoritative git result.
    """
    norm = normalize_fs_path(repo_path)
    if not norm or not Path(norm).is_dir():
        return None
    try:
        rc, stdout, stderr = await _run_git(norm, "worktree", "list", "--porcelain")
    except (OSError, RuntimeError) as exc:
        log.debug("git worktree list failed for %s: %s", norm, exc)
        return None
    if rc != 0:
        log.debug("git worktree list exited %d for %s: %s", rc, norm, stderr.strip())
        return None
    return parse_git_worktree_porcelain(stdout, repo_path=norm)


class WorktreeService:
    """Manages local ProjectWorkspace bindings, git/T3 worktree discovery, and worktree creation."""

    def __init__(self, store: InMemoryStore) -> None:
        self._store = store
        self._repo_fingerprints: dict[
            str, tuple[str, tuple[Any, ...] | None, tuple[tuple[str, bool], ...]]
        ] = {}
        self._refresh_callbacks: list[Any] = []

    def add_refresh_callback(self, cb: Any) -> None:
        self._refresh_callbacks.append(cb)

    def _non_primary_slot_paths(self, project_id: str) -> list[str]:
        return [
            s.worktree_path
            for s in self._store.find(type=WorktreeSlot, parent_id=project_id)
            if isinstance(s, WorktreeSlot) and not s.is_primary and s.worktree_path
        ]

    def _require_project(self, project_id: str) -> Folder:
        folder = self._store.find_one(id=project_id)
        if not isinstance(folder, Folder):
            raise KeyError(f"Project Folder {project_id!r} not found")
        if not folder.is_project:
            raise ValueError(f"Folder {project_id!r} is not marked as a Project")
        return folder

    async def set_workspace(
        self,
        project_id: str,
        repo_path: str | None,
        worktrees_base_dir: str | None = None,
    ) -> dict[str, Any]:
        self._require_project(project_id)
        norm_repo = normalize_fs_path(repo_path)
        if norm_repo is not None and not Path(norm_repo).is_dir():
            raise ValueError(f"Repository path does not exist or is not a directory: {norm_repo}")
        ws = set_project_workspace(
            self._store,
            project_id,
            norm_repo,
            worktrees_base_dir=worktrees_base_dir,
        )
        slots = await self.refresh_project(project_id, prune_missing=True)
        return {
            "workspace": ws,
            "worktrees": slots,
        }

    def _collect_t3_worktrees_for_project(
        self, project_id: str, repo_path: str | None
    ) -> list[dict[str, Any]]:
        """Find non-primary git worktrees reported by T3Threads placed under `project_id`."""
        norm_repo = normalize_fs_path(repo_path)
        if not norm_repo:
            return []
        found: dict[str, dict[str, Any]] = {}
        for agent in self._store.find(type=T3Thread):
            if not isinstance(agent, T3Thread) or not agent.worktree_path:
                continue
            if find_enclosing_project_id(self._store, agent.parent_id) != project_id:
                continue
            norm_wt = normalize_fs_path(agent.worktree_path)
            if not norm_wt or norm_wt == norm_repo or is_t3_scratch_path(norm_wt):
                continue
            found.setdefault(
                norm_wt,
                {
                    "worktree_path": norm_wt,
                    "branch": agent.branch,
                    "is_primary": False,
                },
            )
        return list(found.values())

    async def refresh_project(
        self,
        project_id: str,
        *,
        prune_missing: bool = False,
        fetch: bool = False,
    ) -> list[WorktreeSlot]:
        self._require_project(project_id)
        ws = get_project_workspace(self._store, project_id)
        repo_path = ws.repo_path if ws else None

        if not repo_path:
            self._repo_fingerprints.pop(project_id, None)
            clear_project_worktrees(self._store, project_id)
            return []

        if fetch:
            await fetch_repo(repo_path)

        pre_git_fp = await asyncio.to_thread(compute_git_worktree_fingerprint, repo_path)
        discovered_raw = await discover_git_worktrees(repo_path)
        # Re-verify project and workspace binding did not change during async git call
        cur_folder = self._store.find_one(id=project_id)
        cur_ws = get_project_workspace(self._store, project_id)
        cur_repo = cur_ws.repo_path if cur_ws else None
        if (
            not isinstance(cur_folder, Folder)
            or not cur_folder.is_project
            or cur_repo != repo_path
        ):
            existing = [
                e
                for e in self._store.find(type=WorktreeSlot, parent_id=project_id)
                if isinstance(e, WorktreeSlot)
            ]
            existing.sort(key=lambda s: (0 if s.is_primary else 1, s.rank, s.id))
            return existing

        git_authoritative = discovered_raw is not None
        discovered = list(discovered_raw) if discovered_raw is not None else []
        if not any(d.get("is_primary") for d in discovered):
            discovered.insert(
                0,
                {
                    "is_primary": True,
                    "worktree_path": repo_path,
                    "branch": None,
                },
            )

        known_paths = {
            normalize_fs_path(d.get("worktree_path"))
            for d in discovered
            if d.get("worktree_path")
        }
        for t3_wt in self._collect_t3_worktrees_for_project(project_id, repo_path):
            if t3_wt["worktree_path"] not in known_paths:
                discovered.append(t3_wt)
                known_paths.add(t3_wt["worktree_path"])

        branch_sync_map = await get_repo_branch_sync_map(repo_path) if git_authoritative else {}

        for entry in discovered:
            wt_path = normalize_fs_path(entry.get("worktree_path"))
            if not wt_path or not Path(wt_path).is_dir():
                entry["ahead_count"] = 0
                entry["behind_count"] = 0
                entry["upstream"] = None
                entry["external_lock_owner"] = None
                entry["external_lock_source"] = None
                continue
            branch_name = str(entry.get("branch") or "").strip() or None
            if branch_name and branch_name in branch_sync_map:
                ahead, behind, upstream = branch_sync_map[branch_name]
            else:
                ahead, behind, upstream = 0, 0, None
            entry["ahead_count"] = ahead
            entry["behind_count"] = behind
            entry["upstream"] = upstream

            lock_data = await asyncio.to_thread(read_worktree_lockfile, wt_path)
            if lock_data is None:
                entry["external_lock_owner"] = None
                entry["external_lock_source"] = None
            else:
                matched_issue = False
                if lock_data.issue_id:
                    ent = self._store.find_one(id=lock_data.issue_id)
                    if (
                        isinstance(ent, TaskItem)
                        and find_enclosing_project_id(self._store, ent.id) == project_id
                    ):
                        matched_issue = True
                if matched_issue:
                    entry["external_lock_owner"] = None
                    entry["external_lock_source"] = None
                else:
                    entry["external_lock_owner"] = lock_data.display_owner
                    entry["external_lock_source"] = lock_data.source or "external"
                    entry["external_locked_at"] = lock_data.acquired_at

        slots = reconcile_project_worktrees(
            self._store,
            project_id,
            discovered,
            prune_missing=prune_missing and git_authoritative,
        )
        # Cache the pre-git metadata fingerprint (so concurrent edits during the git call
        # are still caught on the next poll). Skip caching on transient git failures so
        # valid repos retry automatically, while caching non-git dirs (`pre_git_fp is None`)
        # to avoid spawning git repeatedly on plain folders.
        if git_authoritative or pre_git_fp is None:
            slot_dirs_fp = await asyncio.to_thread(
                _compute_slot_dirs_fingerprint,
                [s.worktree_path for s in slots if not s.is_primary and s.worktree_path],
            )
            self._repo_fingerprints[project_id] = (repo_path, pre_git_fp, slot_dirs_fp)

        for cb in list(self._refresh_callbacks):
            try:
                cb(project_id, slots)
            except Exception as exc:  # noqa: BLE001
                log.debug("Worktree refresh callback failed: %s", exc)
        return slots

    async def refresh_slot_sync_status(self, slot_id: str) -> WorktreeSlot | None:
        """Re-read local ahead/behind counts for a single WorktreeSlot without fetching."""
        slot = self._store.find_one(id=slot_id)
        if not isinstance(slot, WorktreeSlot):
            return None
        if not slot.worktree_path or not Path(slot.worktree_path).is_dir():
            return slot
        ahead, behind, upstream = await get_worktree_sync_status(
            slot.worktree_path, branch=slot.branch
        )
        return update_worktree_sync_status(
            self._store,
            slot_id,
            ahead_count=ahead,
            behind_count=behind,
            upstream=upstream,
        )

    async def pull_worktree(self, slot_id: str) -> dict[str, Any]:
        """Run `git pull --ff-only` in the worktree for `slot_id` and refresh project state."""
        slot = self._store.find_one(id=slot_id)
        if not isinstance(slot, WorktreeSlot):
            raise KeyError(f"WorktreeSlot {slot_id!r} not found")
        wt_path = normalize_fs_path(slot.worktree_path)
        if not wt_path or not Path(wt_path).is_dir():
            raise ValueError(f"Worktree directory does not exist: {slot.worktree_path!r}")
        rc, stdout, stderr = await _run_git(wt_path, "pull", "--ff-only", timeout=30.0)
        combined = "\n".join(part for part in (stdout.strip(), stderr.strip()) if part).strip()
        if rc != 0:
            raise RuntimeError(combined or f"git pull --ff-only exited with status {rc}")
        await self.refresh_project(slot.parent_id, prune_missing=False)
        updated = self._store.find_one(id=slot_id)
        return {
            "ok": True,
            "slot": updated if isinstance(updated, WorktreeSlot) else slot,
            "output": combined or "Already up to date.",
        }

    async def push_worktree(self, slot_id: str) -> dict[str, Any]:
        """Run `git push` in the worktree for `slot_id` and refresh project state."""
        slot = self._store.find_one(id=slot_id)
        if not isinstance(slot, WorktreeSlot):
            raise KeyError(f"WorktreeSlot {slot_id!r} not found")
        wt_path = normalize_fs_path(slot.worktree_path)
        if not wt_path or not Path(wt_path).is_dir():
            raise ValueError(f"Worktree directory does not exist: {slot.worktree_path!r}")
        rc, stdout, stderr = await _run_git(wt_path, "push", timeout=30.0)
        combined = "\n".join(part for part in (stdout.strip(), stderr.strip()) if part).strip()
        if rc != 0:
            raise RuntimeError(combined or f"git push exited with status {rc}")
        await self.refresh_project(slot.parent_id, prune_missing=False)
        updated = self._store.find_one(id=slot_id)
        return {
            "ok": True,
            "slot": updated if isinstance(updated, WorktreeSlot) else slot,
            "output": combined or "Pushed.",
        }

    async def refresh_all_projects(self, *, prune_missing: bool = True, fetch: bool = False) -> None:
        project_ids = [
            f.id
            for f in self._store.find(type=Folder)
            if isinstance(f, Folder) and f.is_project and not f.archived_at
        ]
        for pid in project_ids:
            try:
                await self.refresh_project(pid, prune_missing=prune_missing, fetch=fetch)
            except Exception as exc:  # noqa: BLE001
                log.debug("Failed to refresh worktrees for project %s: %s", pid, exc)

    async def fetch_all_projects(self) -> list[str]:
        """Run non-interactive `git fetch --prune` once per unique repo and refresh slots."""
        repo_to_projects: dict[str, tuple[str, list[str]]] = {}
        for folder in self._store.find(type=Folder):
            if not isinstance(folder, Folder) or not folder.is_project or folder.archived_at:
                continue
            ws = get_project_workspace(self._store, folder.id)
            repo_path = normalize_fs_path(ws.repo_path) if ws else None
            if not repo_path:
                continue
            resolved = await asyncio.to_thread(_resolve_git_dirs, repo_path)
            dedup_key = str(resolved[1]) if resolved is not None else repo_path
            if dedup_key not in repo_to_projects:
                repo_to_projects[dedup_key] = (repo_path, [folder.id])
            else:
                repo_to_projects[dedup_key][1].append(folder.id)

        refreshed: list[str] = []
        for repo_path, pids in repo_to_projects.values():
            ok = await fetch_repo(repo_path)
            if not ok:
                continue
            for pid in pids:
                try:
                    await self.refresh_project(pid, prune_missing=False)
                    refreshed.append(pid)
                except Exception as exc:  # noqa: BLE001
                    log.debug("Post-fetch worktree refresh failed for project %s: %s", pid, exc)
        return refreshed

    async def poll_changed_projects(self) -> list[str]:
        """Stat-check `.git` metadata for all repo-bound projects and refresh only changed ones."""
        active_projects: list[tuple[str, str, list[str]]] = []
        active_ids: set[str] = set()
        for folder in self._store.find(type=Folder):
            if not isinstance(folder, Folder) or not folder.is_project or folder.archived_at:
                continue
            ws = get_project_workspace(self._store, folder.id)
            repo_path = ws.repo_path if ws else None
            if not repo_path:
                self._repo_fingerprints.pop(folder.id, None)
                continue
            active_ids.add(folder.id)
            active_projects.append((folder.id, repo_path, self._non_primary_slot_paths(folder.id)))

        for stale_pid in list(self._repo_fingerprints):
            if stale_pid not in active_ids:
                self._repo_fingerprints.pop(stale_pid, None)

        refreshed: list[str] = []
        for pid, repo_path, slot_paths in active_projects:
            cur_fp = await asyncio.to_thread(_compute_project_fingerprint, repo_path, slot_paths)
            if self._repo_fingerprints.get(pid) == cur_fp:
                continue
            try:
                await self.refresh_project(pid, prune_missing=True)
                refreshed.append(pid)
            except Exception as exc:  # noqa: BLE001
                log.debug("Auto-refresh worktrees failed for project %s: %s", pid, exc)
        return refreshed

    async def run_auto_refresh_loop(
        self,
        interval_seconds: float = 5.0,
        *,
        fetch_interval_seconds: float = 60.0,
    ) -> None:
        """Initial startup sync followed by stat-fingerprint polling and periodic `git fetch`."""
        await self.refresh_all_projects(prune_missing=True)
        last_fetch = 0.0
        if fetch_interval_seconds > 0:
            try:
                await self.fetch_all_projects()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.debug("Initial worktree git fetch failed: %s", exc)
            last_fetch = time.monotonic()

        if interval_seconds <= 0 and fetch_interval_seconds <= 0:
            return
        step = interval_seconds if interval_seconds > 0 else fetch_interval_seconds
        while True:
            await asyncio.sleep(step)
            try:
                if interval_seconds > 0:
                    await self.poll_changed_projects()
                if (
                    fetch_interval_seconds > 0
                    and (time.monotonic() - last_fetch) >= fetch_interval_seconds
                ):
                    last_fetch = time.monotonic()
                    await self.fetch_all_projects()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.debug("Worktree auto-refresh poll failed: %s", exc)

    async def create_worktree(
        self,
        project_id: str,
        branch: str,
        *,
        base_ref: str | None = None,
        worktree_path: str | None = None,
        bind_issue_id: str | None = None,
    ) -> WorktreeSlot:
        self._require_project(project_id)
        ws = get_project_workspace(self._store, project_id)
        if ws is None or not ws.repo_path:
            raise ValueError(
                "Bind a local git repository path in Project properties before creating worktrees."
            )
        repo_path = ws.repo_path
        if not Path(repo_path).is_dir():
            raise ValueError(f"Repository path does not exist: {repo_path}")

        clean_branch = (branch or "").strip()
        if not clean_branch or clean_branch.startswith("-"):
            raise ValueError("Branch name must be non-empty and cannot start with '-'")

        rc_chk, _, err_chk = await _run_git(
            repo_path, "check-ref-format", "--branch", clean_branch
        )
        if rc_chk != 0:
            raise ValueError(f"Invalid git branch name {clean_branch!r}: {err_chk.strip()}")

        clean_base = (base_ref or "").strip() or None
        if clean_base and clean_base.startswith("-"):
            raise ValueError("Base ref cannot start with '-'")

        # Validate bind_issue_id BEFORE modifying git/filesystem state
        if bind_issue_id:
            bind_item = self._store.find_one(id=bind_issue_id)
            if not isinstance(bind_item, TaskItem):
                raise KeyError(f"TaskItem {bind_issue_id!r} not found")
            if find_enclosing_project_id(self._store, bind_issue_id) != project_id:
                raise ValueError("Issue does not belong to this Project")

        repo_p = Path(repo_path).resolve()
        base_dir = (
            Path(ws.worktrees_base_dir).resolve()
            if ws.worktrees_base_dir
            else repo_p.parent / ".worktrees" / repo_p.name
        )
        if worktree_path and worktree_path.strip():
            dest_path = Path(os.path.expanduser(worktree_path.strip())).resolve()
            if ws.worktrees_base_dir and not dest_path.is_relative_to(base_dir):
                raise ValueError(
                    f"Worktree path must be inside configured worktrees_base_dir ({base_dir})"
                )
        else:
            dest_path = base_dir / _slugify_branch(clean_branch)

        if dest_path.exists():
            raise ValueError(f"Worktree target path already exists: {dest_path}")
        dest_path.parent.mkdir(parents=True, exist_ok=True)

        # Check if branch already exists locally
        rc_ref, _, _ = await _run_git(
            repo_path, "show-ref", "--verify", "--quiet", f"refs/heads/{clean_branch}"
        )
        if rc_ref == 0:
            git_args = ["worktree", "add", "--", str(dest_path), clean_branch]
        else:
            git_args = ["worktree", "add", "-b", clean_branch, "--", str(dest_path)]
            if clean_base:
                git_args.append(clean_base)

        rc_add, _, err_add = await _run_git(repo_path, *git_args, timeout=30.0)
        if rc_add != 0:
            raise RuntimeError(f"git worktree add failed: {err_add.strip() or f'exit {rc_add}'}")

        slots = await self.refresh_project(project_id)
        norm_dest = normalize_fs_path(str(dest_path))
        created_slot = next(
            (s for s in slots if normalize_fs_path(s.worktree_path) == norm_dest),
            None,
        )
        if created_slot is None:
            raise RuntimeError(f"Created worktree at {dest_path} was not found after refresh")

        if bind_issue_id:
            item = self._store.find_one(id=bind_issue_id)
            if isinstance(item, TaskItem) and find_enclosing_project_id(self._store, bind_issue_id) == project_id:
                bind_issue_to_worktree(self._store, bind_issue_id, created_slot.id)

        return created_slot

    def bind_issue(self, issue_id: str, slot_id: str | None) -> IssueWorktreeBinding | None:
        item = self._store.find_one(id=issue_id)
        if not isinstance(item, TaskItem):
            raise KeyError(f"TaskItem {issue_id!r} not found")
        project_id = find_enclosing_project_id(self._store, issue_id)
        if not project_id:
            raise ValueError("Issue is not inside a Project folder")
        if slot_id:
            slot = self._store.find_one(id=slot_id)
            if not isinstance(slot, WorktreeSlot) or slot.parent_id != project_id:
                raise ValueError(f"WorktreeSlot {slot_id!r} does not belong to Project {project_id!r}")
        return bind_issue_to_worktree(self._store, issue_id, slot_id)
