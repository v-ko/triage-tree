"""Service actions synchronizing T3 Code thread runtime state and active chat target into the SivKit store.

Follows the vii-assistant pattern: external backend events mutate the SivKit store
through `@action(..., issuer="service")` functions, which emit deltas over `/store/ws`
and write-behind persist to SQLite (except transient singletons like `ActiveChatState`).

Field ownership boundary on `T3Thread`:
  - T3-owned (synced here): `name`, `environment_id`, `t3_project_id`, `raw_status`,
    `display_state`, `settled`, `unread`, `archived`, `pinned`, `is_subagent`,
    `is_running`, `context_used_tokens`, `context_max_tokens`,
    `snoozed_until`, `pending_request`, `updated_at`.
  - TriageTree-owned (always preserved here): `parent_id`, `rank`,
    `pending_dispatch`, `metadata`, `created_at`.
"""

from __future__ import annotations

import logging
from typing import Any

import attrs
from sivkit.libs.action import action
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore

from triage_tree_server.model import (
    ACTIVE_CHAT_STATE_ID,
    BUFFER_ROOT_ID,
    UNPLACED_AGENTS_ROOT_ID,
    ActiveChatState,
    Agent,
    T3Thread,
)

log = logging.getLogger(__name__)


def _should_ignore_new_thread(state: dict[str, Any]) -> bool:
    """Return True if a T3 thread should not be auto-added to Buffer or kept in the dismissed pool."""
    return bool(state.get("is_subagent") or state.get("archived") or state.get("settled"))


def _next_buffer_prepend_ranks(store: InMemoryStore, count: int) -> list[float]:
    """Allocate `count` strictly positive ascending ranks at the top of Buffer."""
    if count <= 0:
        return []
    ranks = sorted(
        e.rank
        for e in store.find(type=Agent, parent_id=BUFFER_ROOT_ID)
        if isinstance(e, Agent)
    )
    if not ranks:
        return [float(i + 1) for i in range(count)]
    min_rank = ranks[0]
    if min_rank > 0:
        step = min_rank / float(count + 1)
        candidates = [step * float(i + 1) for i in range(count)]
        if (
            candidates[0] > 0
            and candidates[-1] < min_rank
            and all(candidates[i] < candidates[i + 1] for i in range(count - 1))
        ):
            return candidates
    base = max(ranks[-1], 0.0)
    return [base + float(i + 1) for i in range(count)]


def _parse_optional_nonneg_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        ival = int(value)
        return ival if ival >= 0 else None
    return None


def _t3_owned_fields(
    state: dict[str, Any],
    *,
    environment_id: str | None,
) -> dict[str, Any]:
    pending_req = state.get("pending_request")
    ctx_used = _parse_optional_nonneg_int(state.get("context_used_tokens"))
    ctx_max = _parse_optional_nonneg_int(state.get("context_max_tokens"))
    if ctx_max is not None and ctx_max <= 0:
        ctx_used = None
        ctx_max = None
    return {
        "name": str(state.get("title") or "").strip() or "New thread",
        "environment_id": environment_id,
        "t3_project_id": state.get("t3_project_id") or None,
        "worktree_path": state.get("worktree_path") or None,
        "branch": state.get("branch") or None,
        "raw_status": str(state.get("status") or "idle"),
        "display_state": str(state.get("display_state") or "regular"),
        "settled": bool(state.get("settled", False)),
        "unread": bool(state.get("unread", False)),
        "archived": bool(state.get("archived", False)),
        "pinned": bool(state.get("pinned", False)),
        "is_subagent": bool(state.get("is_subagent", False)),
        "is_running": bool(state.get("is_running", False)),
        "context_used_tokens": ctx_used,
        "context_max_tokens": ctx_max,
        "snoozed_until": state.get("snoozed_until") or None,
        "pending_request": dict(pending_req) if isinstance(pending_req, dict) else None,
        "updated_at": str(state.get("updated_at") or ""),
    }


def _evolve_t3_thread(
    existing: T3Thread,
    state: dict[str, Any],
    *,
    environment_id: str | None,
) -> T3Thread:
    fields = _t3_owned_fields(
        state,
        environment_id=environment_id or existing.environment_id,
    )
    return attrs.evolve(existing, **fields)


@action("triage.sync_t3_threads", issuer="service")
def sync_t3_threads(
    store: InMemoryStore,
    thread_states: dict[str, dict[str, Any]],
    *,
    environment_id: str | None = None,
    deleted_ids: set[str] | None = None,
    prune_missing: bool = False,
    protected_ids: set[str] | frozenset[str] | None = None,
) -> int:
    """Reconcile a full T3 shell snapshot into `store` in one atomic Delta.

    Returns the number of SivKit changes applied.
    """
    changes: list[Change] = []
    explicitly_deleted = deleted_ids or set()
    protected = protected_ids or set()

    existing_threads: dict[str, T3Thread] = {
        e.id: e for e in store.find(type=T3Thread) if isinstance(e, T3Thread)
    }

    # 1. Upsert threads present in the T3 snapshot
    new_threads: list[tuple[str, dict[str, Any]]] = []
    for tid, state in thread_states.items():
        if not tid:
            continue
        existing = existing_threads.get(tid)
        if existing is not None:
            if existing.parent_id == UNPLACED_AGENTS_ROOT_ID and _should_ignore_new_thread(state):
                changes.append(Change.delete(existing))
                continue
            updated = _evolve_t3_thread(existing, state, environment_id=environment_id)
            change = Change.update(existing, updated)
            if not change.is_empty():
                changes.append(change)
            continue

        if tid in protected:
            log.warning(
                "Skipping T3Thread creation for %r: row failed to deserialize from persistence",
                tid,
            )
            continue

        if _should_ignore_new_thread(state):
            continue
        other = store.find_one(id=tid)
        if other is not None:
            log.warning(
                "Skipping T3Thread sync for %r: id collides with existing %s entity",
                tid,
                type(other).__name__,
            )
            continue

        new_threads.append((tid, state))

    if new_threads:
        new_threads.sort(
            key=lambda pair: (str(pair[1].get("updated_at") or ""), pair[0]),
            reverse=True,
        )
        new_ranks = _next_buffer_prepend_ranks(store, len(new_threads))
        for (tid, state), rank in zip(new_threads, new_ranks, strict=True):
            fields = _t3_owned_fields(state, environment_id=environment_id)
            created = T3Thread(
                id=tid,
                parent_id=BUFFER_ROOT_ID,
                rank=rank,
                **fields,
            )
            changes.append(Change.create(created))

    # 2. Prune deleted or vanished threads for the same environment
    for tid, existing in existing_threads.items():
        if tid in thread_states:
            continue
        same_env = (
            existing.environment_id is None
            or environment_id is None
            or existing.environment_id == environment_id
        )
        if tid in explicitly_deleted and same_env:
            changes.append(Change.delete(existing))
            continue
        if not same_env:
            continue
        if prune_missing or existing.parent_id == UNPLACED_AGENTS_ROOT_ID:
            changes.append(Change.delete(existing))

    if changes:
        store.apply_delta(Delta.from_changes(changes))
    return len(changes)


@action("triage.set_active_chat_state", issuer="service")
def set_active_chat_state(
    store: InMemoryStore,
    *,
    target: str,
    thread_id: str | None,
    connected: bool,
) -> ActiveChatState:
    """Atomically project the active chat adapter's selection into the transient singleton."""
    clean_target = (target or "vii").strip() or "vii"
    clean_tid = (thread_id or "").strip() or None
    flag = bool(connected)

    existing = store.find_one(id=ACTIVE_CHAT_STATE_ID)
    if isinstance(existing, ActiveChatState):
        updated = attrs.evolve(
            existing,
            target=clean_target,
            thread_id=clean_tid,
            connected=flag,
        )
        if not Change.update(existing, updated).is_empty():
            store.update_one(updated)
        return updated

    created = ActiveChatState(
        id=ACTIVE_CHAT_STATE_ID,
        target=clean_target,
        thread_id=clean_tid,
        connected=flag,
    )
    store.insert_one(created)
    return created


@action("triage.update_t3_context_usage", issuer="service")
def update_t3_context_usage(
    store: InMemoryStore,
    usage_by_thread: dict[str, tuple[int | None, int | None]],
) -> int:
    """Atomically update `context_used_tokens` / `context_max_tokens` for changed T3 threads."""
    changes: list[Change] = []
    for tid, (raw_used, raw_max) in usage_by_thread.items():
        if not tid:
            continue
        existing = store.find_one(id=tid)
        if not isinstance(existing, T3Thread):
            continue
        used = _parse_optional_nonneg_int(raw_used)
        max_tok = _parse_optional_nonneg_int(raw_max)
        if max_tok is not None and max_tok <= 0:
            used = None
            max_tok = None
        if (
            existing.context_used_tokens != used
            or existing.context_max_tokens != max_tok
        ):
            updated = attrs.evolve(
                existing,
                context_used_tokens=used,
                context_max_tokens=max_tok,
            )
            changes.append(Change.update(existing, updated))
    if changes:
        store.apply_delta(Delta.from_changes(changes))
    return len(changes)


@action("triage.upsert_t3_thread", issuer="service")
def upsert_t3_thread(
    store: InMemoryStore,
    state: dict[str, Any],
    *,
    environment_id: str | None = None,
    protected_ids: set[str] | frozenset[str] | None = None,
) -> T3Thread | None:
    """Apply a single T3 `thread.updated` event into `store`."""
    tid = str(state.get("thread_id") or "").strip()
    if not tid:
        return None

    existing = store.find_one(id=tid)
    if existing is not None and not isinstance(existing, T3Thread):
        log.warning(
            "Skipping T3Thread upsert for %r: id collides with existing %s entity",
            tid,
            type(existing).__name__,
        )
        return None

    if isinstance(existing, T3Thread):
        if existing.parent_id == UNPLACED_AGENTS_ROOT_ID and _should_ignore_new_thread(state):
            store.remove_one(existing)
            return None
        updated = _evolve_t3_thread(existing, state, environment_id=environment_id)
        change = Change.update(existing, updated)
        if not change.is_empty():
            store.update_one(updated)
        return updated

    if protected_ids and tid in protected_ids:
        log.warning(
            "Skipping T3Thread upsert for %r: row failed to deserialize from persistence",
            tid,
        )
        return None

    if _should_ignore_new_thread(state):
        return None

    fields = _t3_owned_fields(state, environment_id=environment_id)
    created = T3Thread(
        id=tid,
        parent_id=BUFFER_ROOT_ID,
        rank=_next_buffer_prepend_ranks(store, 1)[0],
        **fields,
    )
    store.insert_one(created)
    return created


@action("triage.remove_t3_thread", issuer="service")
def remove_t3_thread(
    store: InMemoryStore,
    thread_id: str,
    *,
    protected_ids: set[str] | frozenset[str] | None = None,
) -> bool:
    """Remove a deleted T3 thread entity from `store`."""
    if protected_ids and thread_id in protected_ids:
        return False
    existing = store.find_one(id=thread_id)
    if not isinstance(existing, T3Thread):
        return False
    store.remove_one(existing)
    return True
