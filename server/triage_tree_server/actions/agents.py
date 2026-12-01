"""Service actions synchronizing T3 Code thread runtime state into the SivKit store.

Follows the vii-assistant pattern: external backend events mutate the SivKit store
through `@action(..., issuer="service")` functions, which emit deltas over `/store/ws`
and write-behind persist to SQLite.

Field ownership boundary on `T3Thread`:
  - T3-owned (synced here): `name`, `environment_id`, `t3_project_id`, `raw_status`,
    `display_state`, `settled`, `unread`, `archived`, `pinned`, `is_subagent`,
    `is_running`, `snoozed_until`, `pending_request`, `updated_at`.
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

from triage_tree_server.model import UNPLACED_AGENTS_ROOT_ID, Agent, T3Thread

log = logging.getLogger(__name__)


def _should_ignore_unplaced(state: dict[str, Any]) -> bool:
    """Return True if a T3 thread should not clutter the unplaced pool."""
    return bool(state.get("is_subagent") or state.get("archived") or state.get("settled"))


def _next_unplaced_rank(store: InMemoryStore) -> float:
    ranks = [
        e.rank
        for e in store.find(type=Agent, parent_id=UNPLACED_AGENTS_ROOT_ID)
        if isinstance(e, Agent)
    ]
    return (max(ranks) + 1.0) if ranks else 1.0


def _t3_owned_fields(
    state: dict[str, Any], *, environment_id: str | None
) -> dict[str, Any]:
    pending_req = state.get("pending_request")
    return {
        "name": str(state.get("title") or "").strip() or "New thread",
        "environment_id": environment_id,
        "t3_project_id": state.get("t3_project_id") or None,
        "raw_status": str(state.get("status") or "idle"),
        "display_state": str(state.get("display_state") or "regular"),
        "settled": bool(state.get("settled", False)),
        "unread": bool(state.get("unread", False)),
        "archived": bool(state.get("archived", False)),
        "pinned": bool(state.get("pinned", False)),
        "is_subagent": bool(state.get("is_subagent", False)),
        "is_running": bool(state.get("is_running", False)),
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
    fields = _t3_owned_fields(state, environment_id=environment_id or existing.environment_id)
    return attrs.evolve(existing, **fields)


@action("triage.sync_t3_threads", issuer="service")
def sync_t3_threads(
    store: InMemoryStore,
    thread_states: dict[str, dict[str, Any]],
    *,
    environment_id: str | None = None,
    deleted_ids: set[str] | None = None,
    prune_missing: bool = False,
) -> int:
    """Reconcile a full T3 shell snapshot into `store` in one atomic Delta.

    Returns the number of SivKit changes applied.
    """
    changes: list[Change] = []
    next_rank = _next_unplaced_rank(store)
    explicitly_deleted = deleted_ids or set()

    existing_threads: dict[str, T3Thread] = {
        e.id: e for e in store.find(type=T3Thread) if isinstance(e, T3Thread)
    }

    # 1. Upsert threads present in the T3 snapshot
    for tid, state in thread_states.items():
        if not tid:
            continue
        existing = existing_threads.get(tid)
        if existing is not None:
            if existing.parent_id == UNPLACED_AGENTS_ROOT_ID and _should_ignore_unplaced(state):
                changes.append(Change.delete(existing))
                continue
            updated = _evolve_t3_thread(existing, state, environment_id=environment_id)
            change = Change.update(existing, updated)
            if not change.is_empty():
                changes.append(change)
            continue

        if _should_ignore_unplaced(state):
            continue
        other = store.find_one(id=tid)
        if other is not None:
            log.warning(
                "Skipping T3Thread sync for %r: id collides with existing %s entity",
                tid,
                type(other).__name__,
            )
            continue

        fields = _t3_owned_fields(state, environment_id=environment_id)
        created = T3Thread(
            id=tid,
            parent_id=UNPLACED_AGENTS_ROOT_ID,
            rank=next_rank,
            **fields,
        )
        next_rank += 1.0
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


@action("triage.upsert_t3_thread", issuer="service")
def upsert_t3_thread(
    store: InMemoryStore,
    state: dict[str, Any],
    *,
    environment_id: str | None = None,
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
        if existing.parent_id == UNPLACED_AGENTS_ROOT_ID and _should_ignore_unplaced(state):
            store.remove_one(existing)
            return None
        updated = _evolve_t3_thread(existing, state, environment_id=environment_id)
        change = Change.update(existing, updated)
        if not change.is_empty():
            store.update_one(updated)
        return updated

    if _should_ignore_unplaced(state):
        return None

    fields = _t3_owned_fields(state, environment_id=environment_id)
    created = T3Thread(
        id=tid,
        parent_id=UNPLACED_AGENTS_ROOT_ID,
        rank=_next_unplaced_rank(store),
        **fields,
    )
    store.insert_one(created)
    return created


@action("triage.remove_t3_thread", issuer="service")
def remove_t3_thread(store: InMemoryStore, thread_id: str) -> bool:
    """Remove a deleted T3 thread entity from `store`."""
    existing = store.find_one(id=thread_id)
    if not isinstance(existing, T3Thread):
        return False
    store.remove_one(existing)
    return True
