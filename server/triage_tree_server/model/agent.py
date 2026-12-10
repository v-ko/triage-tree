"""Agent base entity and T3Thread concrete entity living in the SivKit store."""

from __future__ import annotations

from typing import Any

import attrs
from sivkit.libs.model import Entity, entity_type

from triage_tree_server.model.tree_node import _now_iso
from triage_tree_server.t3_uri import T3ThreadRef

UNPLACED_AGENTS_ROOT_ID = "__unplaced_agents__"


@entity_type
class Agent(Entity):
    """Base entity for an agent placed in Buffer, a Project lobby, an Issue, or unplaced.

    `parent_id` is the single source of truth for live placement:
      - UNPLACED_AGENTS_ROOT_ID: dismissed from Buffer (kept hidden while still active in T3)
      - BUFFER_ROOT_ID: sitting in the global Buffer (new T3 threads land here automatically)
      - <Project.id>: parked in a Project lobby (0..N agents per Project)
      - <TaskItem.id>: actively assigned to an Issue (0..1 agent per Issue)
    """

    name: str = ""
    display_state: str = "regular"  # regular|done|frozen|settled|running|waiting|error
    pending_dispatch: bool = False
    rank: float = 1.0
    metadata: dict[str, Any] = attrs.Factory(dict)
    created_at: str = attrs.Factory(_now_iso)


@entity_type
class T3Thread(Agent):
    """T3 Code thread entity whose `id` is the persistent T3 thread ID."""

    environment_id: str | None = None
    t3_project_id: str | None = None
    worktree_path: str | None = None
    branch: str | None = None
    raw_status: str = "idle"
    settled: bool = False
    unread: bool = False
    archived: bool = False
    pinned: bool = False
    is_subagent: bool = False
    is_running: bool = False
    active_in_t3: bool = False
    context_used_tokens: int | None = None
    context_max_tokens: int | None = None
    snoozed_until: str | None = None
    pending_request: dict[str, Any] | None = None
    updated_at: str = ""

    @property
    def ref(self) -> T3ThreadRef:
        return T3ThreadRef(thread_id=self.id, environment_id=self.environment_id)

    @property
    def uri(self) -> str:
        return self.ref.canonical_uri

    @property
    def web_url(self) -> str | None:
        return self.ref.web_url

    @property
    def desktop_url(self) -> str | None:
        return self.ref.desktop_url

    @property
    def snoozed(self) -> bool:
        return bool(self.snoozed_until)
