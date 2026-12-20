"""Storage service owning the SivKit InMemoryStore, SQLite persistence, and WS sync."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Any

import attrs
from sivkit.libs.action import action
from sivkit.libs.model import dump_to_dict
from sivkit.storage.blob_store import BlobStore
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin
from sivkit.storage.starlette_sync import StarletteSyncEndpoint

from triage_tree_server.model import (
    BUFFER_ROOT_ID,
    ORG_STATS_ID,
    SUGGESTIONS_ROOT_ID,
    TREE_ROOT_ID,
    UNPLACED_AGENTS_ROOT_ID,
    USER_SETTINGS_ID,
    Agent,
    Comment,
    Folder,
    Note,
    OrgActivityStats,
    Suggestion,
    T3Thread,
    TaskItem,
    TreeNode,
    UserSettings,
)
from triage_tree_server.model.periodic import normalize_period_spec
from triage_tree_server.services.buffer_routing import (
    parse_buffer_route as _parse_buffer_route_impl,
)
from triage_tree_server.services.helpers import (
    clamp_tomatoes as _clamp_tomatoes,
    clean_str_metadata as _clean_str_metadata,
    is_human_assignee as _is_human_assignee,
    node_display_title as _node_display_title,
    normalize_importance as _normalize_importance,
    now_iso as _now_iso,
    same_agent_uri as _same_agent_uri,
)
from triage_tree_server.services.periodic_spawner import (
    spawn_periodic_items as _spawn_periodic_items_impl,
)
from triage_tree_server.services.prototype_import import (
    import_prototype_json as _import_prototype_json_impl,
)
from triage_tree_server.services.suggestion_deltas import (
    build_tree_entity_delta as _build_tree_entity_delta_impl,
    resolve_suggestion_delta as _resolve_suggestion_delta_impl,
)
from triage_tree_server.settings_file_adapter import SettingsFileAdapter
from triage_tree_server.sqlite_persistence import SqlitePersistence
from triage_tree_server.t3_uri import normalize_resource_uri, parse_file_uri, parse_t3_thread_uri

log = logging.getLogger(__name__)


class StorageService:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.blob_store = BlobStore(data_dir / "blobs")
        self.store = InMemoryStore()
        self.persistence = SqlitePersistence(data_dir / "triage_tree.db", self.store)
        self.ws_sync_endpoint = StarletteSyncEndpoint(self.store, role="authority")
        self.config_store = InMemoryStore()
        self.settings_adapter = SettingsFileAdapter(
            self.config_store, data_dir / "settings.json"
        )
        self.config_ws_sync_endpoint = StarletteSyncEndpoint(
            self.config_store, role="authority"
        )
        self._reconciling = False
        self.store.add_on_changes_callback(self._on_store_changes)

    def start(self) -> None:
        self.store.bind_to_current_thread()
        self.persistence.open()
        loaded = self.persistence.load_into_store()
        log.info("Loaded %d entities from %s", loaded, self.data_dir / "triage_tree.db")
        if self.store.find_one(id=ORG_STATS_ID) is None:
            self.store.insert_one(OrgActivityStats(id=ORG_STATS_ID))
        spawned = self.spawn_periodic_items()
        if spawned:
            log.info("Spawned %d periodic occurrence issue(s)", spawned)
        self.config_store.bind_to_current_thread()
        self.settings_adapter.load_into_store()
        self.config_store.add_on_changes_callback(self.settings_adapter.on_changes)

    def get_default_t3_project_id(self) -> str | None:
        settings = self.config_store.find_one(id=USER_SETTINGS_ID)
        if isinstance(settings, UserSettings) and settings.default_t3_project_id:
            clean = settings.default_t3_project_id.strip()
            return clean or None
        return None

    def get_thread_open_target(self) -> str:
        settings = self.config_store.find_one(id=USER_SETTINGS_ID)
        if isinstance(settings, UserSettings) and settings.thread_open_target in ("vii", "t3"):
            return settings.thread_open_target
        return "vii"

    @action("triage.spawn_periodic_items", issuer="service")
    def spawn_periodic_items(self, today: str | None = None) -> int:
        """Spawn the current cycle occurrence for Periodic Folders if no linked item exists yet."""
        return _spawn_periodic_items_impl(self.store, today=today)

    def stop(self) -> None:
        self.config_store.remove_on_changes_callback(self.settings_adapter.on_changes)
        self.persistence.close()

    async def flush_config(self) -> None:
        await self.settings_adapter.close()

    def _on_store_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        self.persistence.on_changes(delta, origin)
        if origin is None or origin.name != "websocket" or self._reconciling:
            return
        affected_task_ids: set[str] = set()
        human_won_ids: set[str] = set()
        preferred_agent_by_task: dict[str, str] = {}
        for eid, cdata in delta.asdict().items():
            if not isinstance(cdata, (list, tuple)) or len(cdata) != 3:
                continue
            fwd = cdata[2] if isinstance(cdata[2], dict) else {}
            ent = self.store.find_one(id=eid)
            if isinstance(ent, Agent) and "parent_id" in fwd:
                parent = self.store.find_one(id=ent.parent_id)
                if isinstance(parent, TaskItem):
                    affected_task_ids.add(parent.id)
                    preferred_agent_by_task[parent.id] = ent.id
            elif isinstance(ent, TaskItem) and "human_assignee" in fwd and ent.human_assignee:
                affected_task_ids.add(ent.id)
                human_won_ids.add(ent.id)
        if affected_task_ids:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                self._reconcile_task_assignments(
                    affected_task_ids, human_won_ids, preferred_agent_by_task
                )
            else:
                loop.call_soon(
                    self._reconcile_task_assignments,
                    affected_task_ids,
                    human_won_ids,
                    preferred_agent_by_task,
                )

    def _reconcile_task_assignments(
        self,
        task_ids: set[str],
        human_won_ids: set[str],
        preferred_agent_by_task: dict[str, str],
    ) -> None:
        """Enforce single-agent and human-exclusivity invariants on TaskItems after concurrent WS deltas."""
        if self._reconciling:
            return
        self._reconciling = True
        try:
            changes: list[Change] = []
            next_rank_by_dest: dict[str, float] = {}
            for tid in task_ids:
                task = self.store.find_one(id=tid)
                if not isinstance(task, TaskItem):
                    continue
                agents = sorted(
                    (a for a in self.store.find(type=Agent, parent_id=tid) if isinstance(a, Agent)),
                    key=lambda a: (a.rank, a.id),
                )
                if not agents:
                    continue

                displace: list[Agent] = []
                if task.human_assignee:
                    if tid in human_won_ids:
                        displace = agents
                    else:
                        changes.append(
                            Change.update(task, attrs.evolve(task, human_assignee=None))
                        )
                        if len(agents) > 1:
                            keeper_id = preferred_agent_by_task.get(tid)
                            if not any(a.id == keeper_id for a in agents):
                                keeper_id = agents[0].id
                            displace = [a for a in agents if a.id != keeper_id]
                elif len(agents) > 1:
                    keeper_id = preferred_agent_by_task.get(tid)
                    if not any(a.id == keeper_id for a in agents):
                        keeper_id = agents[0].id
                    displace = [a for a in agents if a.id != keeper_id]

                if displace:
                    dest_parent = self.find_enclosing_folder_id(task.parent_id) or BUFFER_ROOT_ID
                    next_rank = next_rank_by_dest.get(
                        dest_parent, self.next_agent_rank(dest_parent, prepend=True)
                    )
                    for ag in displace:
                        changes.append(
                            Change.update(
                                ag,
                                attrs.evolve(
                                    ag,
                                    parent_id=dest_parent,
                                    pending_dispatch=False,
                                    rank=next_rank,
                                ),
                            )
                        )
                        next_rank /= 2.0
                    next_rank_by_dest[dest_parent] = next_rank
            if changes:
                self.store.apply_delta(Delta.from_changes(changes))
        finally:
            self._reconciling = False

    def next_rank(self, parent_id: str, prepend: bool = False) -> float:
        siblings = [
            e
            for e in self.store.find(type=TreeNode, parent_id=parent_id)
            if isinstance(e, TreeNode)
        ]
        if not siblings:
            return 1.0
        ranks = sorted(s.rank for s in siblings)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    def next_agent_rank(self, parent_id: str, prepend: bool = False) -> float:
        siblings = [
            e
            for e in self.store.find(type=Agent, parent_id=parent_id)
            if isinstance(e, Agent)
        ]
        if not siblings:
            return 1.0
        ranks = sorted(s.rank for s in siblings)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    def next_suggestion_rank(self, prepend: bool = False) -> float:
        suggestions = [
            e
            for e in self.store.find(type=Suggestion, parent_id=SUGGESTIONS_ROOT_ID)
            if isinstance(e, Suggestion)
        ]
        if not suggestions:
            return 1.0
        ranks = sorted(s.rank for s in suggestions)
        return ranks[0] / 2.0 if prepend else ranks[-1] + 1.0

    def next_note_rank(self, parent_id: str, prepend: bool = False) -> float:
        return self.next_rank(parent_id, prepend=prepend)

    def get_ancestor_chain(self, parent_id: str) -> list[str]:
        """Return ordered ancestor TreeNode titles from tree root down to parent_id."""
        chain: list[str] = []
        seen: set[str] = set()
        cur_id = parent_id
        while cur_id and cur_id not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur_id not in seen:
            seen.add(cur_id)
            entity = self.store.find_one(id=cur_id)
            if not isinstance(entity, TreeNode):
                break
            chain.append(_node_display_title(entity))
            cur_id = entity.parent_id
        chain.reverse()
        return chain

    def _is_effectively_archived(self, node_id: str) -> bool:
        cur = self.store.find_one(id=node_id)
        seen: set[str] = set()
        while isinstance(cur, TreeNode) and cur.id not in seen:
            seen.add(cur.id)
            if getattr(cur, "archived_at", None):
                return True
            cur = self.store.find_one(id=cur.parent_id)
        return False

    def find_enclosing_folder_id(
        self,
        start_id: str | None,
        *,
        exclude_ids: set[str] | None = None,
    ) -> str | None:
        """Walk up from `start_id` to find the nearest surviving non-archived Folder."""
        excluded = exclude_ids or set()
        cur_id = start_id or ""
        seen: set[str] = set()
        while cur_id and cur_id not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur_id not in seen:
            seen.add(cur_id)
            entity = self.store.find_one(id=cur_id)
            if not isinstance(entity, TreeNode):
                break
            if (
                isinstance(entity, Folder)
                and entity.id not in excluded
                and not self._is_effectively_archived(entity.id)
            ):
                return entity.id
            cur_id = entity.parent_id
        return None

    def serialize_note(self, note: Note) -> dict[str, Any]:
        raw = dump_to_dict(note)
        raw["chain"] = self.get_ancestor_chain(note.parent_id)
        return raw

    def serialize_comment(self, comment: Comment) -> dict[str, Any]:
        raw = dump_to_dict(comment)
        raw["chain"] = self.get_ancestor_chain(comment.parent_id)
        return raw

    def list_comments(self, *, parent_id: str | None = None) -> list[Comment]:
        if parent_id is not None:
            comments = [
                e for e in self.store.find(type=Comment, parent_id=parent_id) if isinstance(e, Comment)
            ]
        else:
            comments = [e for e in self.store.find(type=Comment) if isinstance(e, Comment)]
        comments.sort(key=lambda c: (c.created_at, c.id))
        return comments

    @action("triage.add_comment", issuer="service")
    def add_comment(
        self,
        parent_id: str,
        body: str,
        *,
        author: str = "",
        comment_id: str | None = None,
    ) -> Comment:
        target = self.store.find_one(id=parent_id)
        if target is None:
            raise KeyError(f"Parent {parent_id!r} not found")
        if not isinstance(target, TreeNode):
            raise ValueError(f"Comment parent {parent_id!r} must be a TreeNode (Folder, TaskItem, or Note)")
        if not body.strip():
            raise ValueError("Comment body cannot be empty")
        now = _now_iso()
        kwargs: dict[str, Any] = {
            "parent_id": parent_id,
            "body": body,
            "author": author.strip(),
            "created_at": now,
            "modified_at": now,
        }
        if comment_id:
            kwargs["id"] = comment_id
        comment = Comment(**kwargs)
        self.store.insert_one(comment)
        return comment

    @action("triage.update_comment", issuer="service")
    def update_comment(self, comment_id: str, body: str) -> Comment:
        existing = self.store.find_one(id=comment_id)
        if not isinstance(existing, Comment):
            raise KeyError(f"Comment {comment_id!r} not found")
        if not body.strip():
            raise ValueError("Comment body cannot be empty")
        updated = attrs.evolve(existing, body=body, modified_at=_now_iso())
        self.store.update_one(updated)
        return updated

    @action("triage.remove_comment", issuer="service")
    def remove_comment(self, comment_id: str) -> bool:
        existing = self.store.find_one(id=comment_id)
        if not isinstance(existing, Comment):
            return False
        self.store.remove_one(existing)
        return True

    def serialize_agent(self, agent: Agent) -> dict[str, Any]:
        raw = dump_to_dict(agent)
        if isinstance(agent, T3Thread):
            raw["uri"] = agent.uri
            raw["web_url"] = agent.web_url
            raw["desktop_url"] = agent.desktop_url
            raw["snoozed"] = agent.snoozed
        raw["chain"] = self.get_ancestor_chain(agent.parent_id)
        return raw

    def list_notes(
        self,
        *,
        parent_id: str | None = None,
        url: str | None = None,
        local_environment_id: str | None = None,
    ) -> list[Note]:
        notes = [e for e in self.store.find(type=Note) if isinstance(e, Note)]
        if parent_id is not None:
            notes = [n for n in notes if n.parent_id == parent_id]
        if url is not None:
            query_ref = parse_t3_thread_uri(url)
            try:
                norm_url = normalize_resource_uri(
                    url, local_environment_id=local_environment_id
                )
            except ValueError:
                norm_url = url

            def _matches(note: Note) -> bool:
                if not note.url:
                    return False
                if note.url == url or note.url == norm_url:
                    return True
                if query_ref is not None:
                    note_ref = parse_t3_thread_uri(note.url)
                    if note_ref is not None and note_ref.thread_id == query_ref.thread_id:
                        if query_ref.environment_id is None:
                            return True
                        return note_ref.environment_id == query_ref.environment_id
                return False

            notes = [n for n in notes if _matches(n)]
        notes.sort(key=lambda n: (n.rank, n.id))
        return notes

    def list_agents(self, *, parent_id: str | None = None) -> list[Agent]:
        if parent_id is not None:
            agents = [
                e for e in self.store.find(type=Agent, parent_id=parent_id) if isinstance(e, Agent)
            ]
        else:
            agents = [e for e in self.store.find(type=Agent) if isinstance(e, Agent)]
        agents.sort(key=lambda a: (a.rank, a.id))
        return agents

    def _validate_tree_parent(self, parent_id: str) -> None:
        if parent_id in (TREE_ROOT_ID, BUFFER_ROOT_ID):
            return
        parent = self.store.find_one(id=parent_id)
        if parent is None:
            raise KeyError(f"Parent {parent_id!r} not found")
        if not isinstance(parent, TreeNode):
            raise ValueError(
                f"Parent {parent_id!r} must be a TreeNode (Folder, TaskItem, or Note), tree root, or buffer root"
            )

    def _validate_agent_parent(self, parent_id: str) -> None:
        if parent_id in (UNPLACED_AGENTS_ROOT_ID, BUFFER_ROOT_ID):
            return
        parent = self.store.find_one(id=parent_id)
        if parent is None:
            raise KeyError(f"Agent parent {parent_id!r} not found")
        if not isinstance(parent, (Folder, TaskItem)):
            raise ValueError(
                f"Agent parent {parent_id!r} must be a Folder, TaskItem, buffer root, or unplaced root"
            )

    @action("triage.add_folder", issuer="service")
    def add_folder(
        self,
        title: str,
        *,
        parent_id: str = TREE_ROOT_ID,
        description: str = "",
        is_project: bool = False,
        is_periodic: bool = False,
        period: str | None = None,
        period_days: str | None = None,
        period_anchor: str | None = None,
        done: bool = False,
        importance: float | None = None,
        frozen: bool = False,
        leeway_until: str | None = None,
        leeway_since: str | None = None,
        frozen_until: str | None = None,
        frozen_since: str | None = None,
        depends_on: list[str] | None = None,
        t3_project_id: str | None = None,
        background: dict[str, Any] | None = None,
        private: bool = False,
        archived_at: str | None = None,
        metadata: dict[str, Any] | None = None,
        prepend: bool = False,
        folder_id: str | None = None,
    ) -> Folder:
        self._validate_tree_parent(parent_id)
        norm_period = normalize_period_spec(period) or None
        periodic_flag = bool(is_periodic or norm_period)
        project_flag = False if periodic_flag else is_project
        eff_leeway_until = leeway_until if leeway_until is not None else frozen_until
        eff_leeway_since = leeway_since if leeway_since is not None else frozen_since
        eff_frozen = bool(frozen) or (leeway_until is None and bool(frozen_until))
        kwargs: dict[str, Any] = {
            "parent_id": parent_id,
            "title": title,
            "description": description,
            "is_project": project_flag,
            "is_periodic": periodic_flag,
            "period": norm_period or ("1w" if periodic_flag else None),
            "period_days": period_days if periodic_flag else None,
            "period_anchor": period_anchor if periodic_flag else None,
            "done": done,
            "importance": _normalize_importance(importance),
            "frozen": eff_frozen,
            "leeway_until": None if periodic_flag else eff_leeway_until,
            "leeway_since": None if periodic_flag else eff_leeway_since,
            "depends_on": list(depends_on or []),
            "t3_project_id": t3_project_id,
            "background": dict(background) if isinstance(background, dict) else None,
            "private": private,
            "archived_at": archived_at,
            "rank": self.next_rank(parent_id, prepend=prepend),
            "metadata": _clean_str_metadata(metadata),
        }
        if folder_id:
            kwargs["id"] = folder_id
        folder = Folder(**kwargs)
        self.store.insert_one(folder)
        return folder

    @action("triage.add_item", issuer="service")
    def add_item(
        self,
        title: str,
        parent_id: str = TREE_ROOT_ID,
        description: str = "",
        notes: str = "",
        status: str = "",
        importance: float | None = None,
        tomatoes: int = 0,
        frozen: bool = False,
        leeway_until: str | None = None,
        leeway_since: str | None = None,
        frozen_until: str | None = None,
        frozen_since: str | None = None,
        depends_on: list[str] | None = None,
        human_assignee: str | None = None,
        last_assignee_name: str | None = None,
        private: bool = False,
        archived_at: str | None = None,
        external_ref: dict[str, Any] | None = None,
        metadata: dict[str, Any] | None = None,
        prepend: bool = False,
        item_id: str | None = None,
    ) -> TaskItem:
        self._validate_tree_parent(parent_id)
        eff_leeway_until = leeway_until if leeway_until is not None else frozen_until
        eff_leeway_since = leeway_since if leeway_since is not None else frozen_since
        kwargs: dict[str, Any] = {
            "parent_id": parent_id,
            "title": title,
            "description": description or notes,
            "status": status,
            "importance": _normalize_importance(importance),
            "tomatoes": _clamp_tomatoes(tomatoes),
            "frozen": bool(frozen),
            "leeway_until": eff_leeway_until,
            "leeway_since": eff_leeway_since,
            "depends_on": list(depends_on) if depends_on else [],
            "human_assignee": human_assignee,
            "last_assignee_name": last_assignee_name,
            "private": bool(private),
            "archived_at": archived_at,
            "external_ref": dict(external_ref) if isinstance(external_ref, dict) else None,
            "rank": self.next_rank(parent_id, prepend=prepend),
            "metadata": _clean_str_metadata(metadata),
        }
        if item_id:
            kwargs["id"] = item_id
        item = TaskItem(**kwargs)
        self.store.insert_one(item)
        return item

    def route_buffer_text(
        self, text: str, *, metadata: dict[str, Any], prepend: bool
    ) -> TaskItem | None:
        parsed = _parse_buffer_route_impl(self.store, text, metadata=metadata)
        if parsed is None:
            return None
        return self.add_item(
            parent_id=parsed.parent_id,
            title=parsed.title,
            description=parsed.description,
            status=parsed.status,
            frozen=parsed.frozen,
            metadata=parsed.metadata,
            prepend=prepend,
        )

    @action("triage.add_note", issuer="service")
    def add_note(
        self,
        *,
        text: str = "",
        url: str = "",
        parent_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        style: dict[str, Any] | None = None,
        prepend: bool = False,
        note_id: str | None = None,
        local_environment_id: str | None = None,
    ) -> Note:
        resolved_parent = parent_id or BUFFER_ROOT_ID
        self._validate_tree_parent(resolved_parent)
        content: dict[str, Any] = {}
        clean_text = text.strip()
        clean_url = url.strip()
        norm_url = (
            normalize_resource_uri(clean_url, local_environment_id=local_environment_id)
            if clean_url
            else ""
        )
        if norm_url:
            content["url"] = norm_url
        if clean_text and not (norm_url and parse_file_uri(norm_url) is not None):
            content["text"] = clean_text
        if not content:
            raise ValueError("Note requires non-empty text or url")
        now = _now_iso()
        kwargs: dict[str, Any] = {
            "parent_id": resolved_parent,
            "content": content,
            "style": dict(style) if style else {},
            "metadata": dict(metadata) if metadata else {},
            "rank": self.next_rank(resolved_parent, prepend=prepend),
            "created_at": now,
            "modified_at": now,
        }
        if note_id:
            kwargs["id"] = note_id
        note = Note(**kwargs)
        self.store.insert_one(note)
        return note

    @action("triage.update_note", issuer="service")
    def update_note(
        self,
        note_id: str,
        *,
        parent_id: str | None = None,
        text: str | None = None,
        url: str | None = None,
        metadata: dict[str, Any] | None = None,
        style: dict[str, Any] | None = None,
        rank: float | None = None,
        local_environment_id: str | None = None,
    ) -> Note:
        existing = self.store.find_one(id=note_id)
        if not isinstance(existing, Note):
            raise KeyError(f"Note {note_id!r} not found")
        if parent_id is not None and parent_id != existing.parent_id:
            self._validate_tree_parent(parent_id)
            existing.parent_id = parent_id
            if rank is None:
                existing.rank = self.next_rank(parent_id, prepend=False)
        if url is not None:
            existing.url = (
                normalize_resource_uri(url, local_environment_id=local_environment_id)
                if url.strip()
                else ""
            )
        if existing.url and parse_file_uri(existing.url) is not None:
            existing.text = ""
        elif text is not None:
            existing.text = text
        if metadata is not None:
            existing.metadata = dict(metadata)
        if style is not None:
            existing.style = dict(style)
        if rank is not None:
            existing.rank = float(rank)
        existing.modified_at = _now_iso()
        self.store.update_one(existing)
        return existing

    @action("triage.remove_note", issuer="service")
    def remove_note(self, note_id: str) -> bool:
        existing = self.store.find_one(id=note_id)
        if not isinstance(existing, Note):
            return False
        changes: list[Change] = [
            Change.delete(c)
            for c in self.store.find(type=Comment, parent_id=note_id)
            if isinstance(c, Comment)
        ]
        changes.append(Change.delete(existing))
        self.store.apply_delta(Delta.from_changes(changes))
        return True

    def get_tree_summary(self) -> dict[str, Any]:
        """Return nested tree (Projects, TaskItems, Notes, Agents) & Buffer structure for LLM inspection."""
        nodes_by_parent: dict[str, list[TreeNode]] = {}
        for node in self.store.find(type=TreeNode):
            if isinstance(node, TreeNode):
                nodes_by_parent.setdefault(node.parent_id, []).append(node)
        for lst in nodes_by_parent.values():
            lst.sort(key=lambda x: (x.rank, x.id))

        agents_by_parent: dict[str, list[Agent]] = {}
        for agent in self.store.find(type=Agent):
            if isinstance(agent, Agent):
                agents_by_parent.setdefault(agent.parent_id, []).append(agent)
        for lst in agents_by_parent.values():
            lst.sort(key=lambda a: (a.rank, a.id))

        comments_by_parent: dict[str, list[Comment]] = {}
        for comment in self.store.find(type=Comment):
            if isinstance(comment, Comment):
                comments_by_parent.setdefault(comment.parent_id, []).append(comment)
        for lst in comments_by_parent.values():
            lst.sort(key=lambda c: (c.created_at, c.id))

        def serialize_comment_summary(comment: Comment) -> dict[str, Any]:
            out: dict[str, Any] = {
                "id": comment.id,
                "body": comment.body,
                "created_at": comment.created_at,
            }
            if comment.author:
                out["author"] = comment.author
            if comment.modified_at and comment.modified_at != comment.created_at:
                out["modified_at"] = comment.modified_at
            return out

        def serialize_agent_summary(agent: Agent) -> dict[str, Any]:
            out: dict[str, Any] = {
                "id": agent.id,
                "parent_id": agent.parent_id,
                "type_name": type(agent).__name__,
                "name": agent.name,
                "display_state": agent.display_state,
            }
            if agent.pending_dispatch:
                out["pending_dispatch"] = True
            if isinstance(agent, T3Thread):
                out["uri"] = agent.uri
                if agent.t3_project_id:
                    out["t3_project_id"] = agent.t3_project_id
            return out

        def serialize_node(node: TreeNode) -> dict[str, Any]:
            if isinstance(node, Folder):
                out: dict[str, Any] = {
                    "id": node.id,
                    "parent_id": node.parent_id,
                    "type_name": "Folder",
                    "title": node.title,
                }
                if node.description:
                    out["description"] = node.description
                if node.is_project:
                    out["is_project"] = True
                if node.is_periodic:
                    out["is_periodic"] = True
                    if node.period:
                        out["period"] = node.period
                    if node.period_days:
                        out["period_days"] = node.period_days
                    if node.period_anchor:
                        out["period_anchor"] = node.period_anchor
                if node.done:
                    out["done"] = True
                if node.importance:
                    out["importance"] = node.importance
                if node.frozen:
                    out["frozen"] = True
                if node.leeway_until:
                    out["leeway_until"] = node.leeway_until
                if node.depends_on:
                    out["depends_on"] = list(node.depends_on)
                if node.t3_project_id:
                    out["t3_project_id"] = node.t3_project_id
                if node.private:
                    out["private"] = True
                if node.archived_at:
                    out["archived_at"] = node.archived_at
                if node.metadata:
                    out["metadata"] = node.metadata
                lobby_agents = agents_by_parent.get(node.id, [])
                if lobby_agents:
                    out["agents"] = [serialize_agent_summary(a) for a in lobby_agents]
                node_comments = comments_by_parent.get(node.id, [])
                if node_comments:
                    out["comments"] = [serialize_comment_summary(c) for c in node_comments]
                kids = nodes_by_parent.get(node.id, [])
                if kids:
                    out["children"] = [serialize_node(k) for k in kids]
                return out

            if isinstance(node, TaskItem):
                out = {
                    "id": node.id,
                    "parent_id": node.parent_id,
                    "type_name": "TaskItem",
                    "title": node.title,
                }
                if node.description:
                    out["description"] = node.description
                if node.status:
                    out["status"] = node.status
                if node.importance:
                    out["importance"] = node.importance
                if node.tomatoes:
                    out["tomatoes"] = node.tomatoes
                if node.frozen:
                    out["frozen"] = True
                if node.leeway_until:
                    out["leeway_until"] = node.leeway_until
                if node.depends_on:
                    out["depends_on"] = list(node.depends_on)
                if node.human_assignee:
                    out["human_assignee"] = node.human_assignee
                if node.last_assignee_name:
                    out["last_assignee_name"] = node.last_assignee_name
                if node.private:
                    out["private"] = True
                if node.archived_at:
                    out["archived_at"] = node.archived_at
                if node.metadata:
                    out["metadata"] = node.metadata
                assigned_agents = agents_by_parent.get(node.id, [])
                if assigned_agents:
                    out["agent"] = serialize_agent_summary(assigned_agents[0])
                node_comments = comments_by_parent.get(node.id, [])
                if node_comments:
                    out["comments"] = [serialize_comment_summary(c) for c in node_comments]
                kids = nodes_by_parent.get(node.id, [])
                if kids:
                    out["children"] = [serialize_node(k) for k in kids]
                return out

            assert isinstance(node, Note)
            out = {
                "id": node.id,
                "parent_id": node.parent_id,
                "type_name": "Note",
            }
            if node.text:
                out["text"] = node.text
            if node.url:
                out["url"] = node.url
            if node.private:
                out["private"] = True
            if node.archived_at:
                out["archived_at"] = node.archived_at
            if node.metadata:
                out["metadata"] = node.metadata
            node_comments = comments_by_parent.get(node.id, [])
            if node_comments:
                out["comments"] = [serialize_comment_summary(c) for c in node_comments]
            kids = nodes_by_parent.get(node.id, [])
            if kids:
                out["children"] = [serialize_node(k) for k in kids]
            return out

        return {
            "tree_root_id": TREE_ROOT_ID,
            "nodes": [serialize_node(n) for n in nodes_by_parent.get(TREE_ROOT_ID, [])],
            "buffer": [serialize_node(n) for n in nodes_by_parent.get(BUFFER_ROOT_ID, [])],
            "buffer_agents": [
                serialize_agent_summary(a) for a in agents_by_parent.get(BUFFER_ROOT_ID, [])
            ],
        }

    def build_tree_entity_delta(
        self,
        tree_items: list[dict[str, Any]] | None = None,
        tree_ops: list[dict[str, Any]] | None = None,
        *,
        local_environment_id: str | None = None,
    ) -> dict[str, Any]:
        """Convert ergonomic tree_items / tree_ops specs into raw SivKit DeltaData."""
        return _build_tree_entity_delta_impl(
            self,
            tree_items=tree_items,
            tree_ops=tree_ops,
            local_environment_id=local_environment_id,
        )

    def _resolve_suggestion_delta(
        self,
        delta: dict[str, Any] | None,
        tree_items: list[dict[str, Any]] | None,
        tree_ops: list[dict[str, Any]] | None,
        *,
        local_environment_id: str | None = None,
    ) -> dict[str, Any]:
        return _resolve_suggestion_delta_impl(
            self,
            delta,
            tree_items,
            tree_ops,
            local_environment_id=local_environment_id,
        )

    @action("triage.add_suggestion", issuer="service")
    def add_suggestion(
        self,
        note: str = "",
        delta: dict[str, Any] | None = None,
        tree_items: list[dict[str, Any]] | None = None,
        tree_ops: list[dict[str, Any]] | None = None,
        prepend: bool = False,
        suggestion_id: str | None = None,
        local_environment_id: str | None = None,
    ) -> Suggestion:
        resolved = self._resolve_suggestion_delta(
            delta, tree_items, tree_ops, local_environment_id=local_environment_id
        )
        kwargs: dict[str, Any] = {
            "parent_id": SUGGESTIONS_ROOT_ID,
            "delta_json": json.dumps(resolved, ensure_ascii=False),
            "note": note,
            "rank": self.next_suggestion_rank(prepend=prepend),
        }
        if suggestion_id:
            kwargs["id"] = suggestion_id
        sugg = Suggestion(**kwargs)
        self.store.insert_one(sugg)
        return sugg

    @action("triage.update_suggestion", issuer="service")
    def update_suggestion(
        self,
        suggestion_id: str,
        *,
        note: str | None = None,
        rank: float | None = None,
        delta: dict[str, Any] | None = None,
        tree_items: list[dict[str, Any]] | None = None,
        tree_ops: list[dict[str, Any]] | None = None,
        local_environment_id: str | None = None,
    ) -> Suggestion:
        existing = self.store.find_one(id=suggestion_id)
        if not isinstance(existing, Suggestion):
            raise KeyError(f"Suggestion {suggestion_id!r} not found")

        if note is not None:
            existing.note = note
        if rank is not None:
            existing.rank = float(rank)
        if delta is not None or tree_items is not None or tree_ops is not None:
            resolved = self._resolve_suggestion_delta(
                delta, tree_items, tree_ops, local_environment_id=local_environment_id
            )
            existing.delta_json = json.dumps(resolved, ensure_ascii=False)

        self.store.update_one(existing)
        return existing

    @action("triage.remove_suggestion", issuer="service")
    def remove_suggestion(self, suggestion_id: str) -> bool:
        existing = self.store.find_one(id=suggestion_id)
        if not isinstance(existing, Suggestion):
            return False
        self.store.remove_one(existing)
        return True

    def _build_move_agent_changes(
        self,
        agent_id: str,
        target_parent_id: str,
        *,
        name: str | None = None,
        environment_id: str | None = None,
        t3_project_id: str | None = None,
        worktree_path: str | None = None,
        branch: str | None = None,
        pending_dispatch: bool | None = None,
        prepend: bool = False,
        local_environment_id: str | None = None,
        target_override: TaskItem | Folder | None = None,
    ) -> list[Change]:
        """Validate and construct all atomic Changes to move (or create) an Agent."""
        if target_override is None:
            self._validate_agent_parent(target_parent_id)
        changes: list[Change] = []
        existing = self.store.find_one(id=agent_id)
        if existing is not None and not isinstance(existing, Agent):
            raise ValueError(f"Entity {agent_id!r} is not an Agent")

        target_entity = (
            target_override
            if target_override is not None
            else (
                self.store.find_one(id=target_parent_id)
                if target_parent_id not in (UNPLACED_AGENTS_ROOT_ID, BUFFER_ROOT_ID)
                else None
            )
        )

        # Single-agent rule for TaskItem targets: displace existing agent & clear human_assignee
        if isinstance(target_entity, TaskItem):
            if target_entity.human_assignee:
                changes.append(
                    Change.update(
                        target_entity, attrs.evolve(target_entity, human_assignee=None)
                    )
                )
            displace_parent = (
                self.find_enclosing_folder_id(target_entity.parent_id) or BUFFER_ROOT_ID
            )
            displaced_rank = self.next_agent_rank(displace_parent, prepend=True)
            for other in list(self.store.find(type=Agent, parent_id=target_entity.id)):
                if not isinstance(other, Agent) or other.id == agent_id:
                    continue
                changes.append(
                    Change.update(
                        other,
                        attrs.evolve(
                            other,
                            parent_id=displace_parent,
                            pending_dispatch=False,
                            rank=displaced_rank,
                        ),
                    )
                )
                displaced_rank /= 2.0

        next_rank = (
            1.0
            if isinstance(target_entity, TaskItem)
            else self.next_agent_rank(target_parent_id, prepend=prepend)
        )

        if existing is None:
            meta: dict[str, Any] = (
                {"dismissed_from_buffer": True}
                if target_parent_id == UNPLACED_AGENTS_ROOT_ID
                else {}
            )
            agent: Agent = T3Thread(
                id=agent_id,
                parent_id=target_parent_id,
                name=(name or "").strip(),
                environment_id=environment_id or local_environment_id,
                t3_project_id=t3_project_id,
                worktree_path=worktree_path,
                branch=branch,
                pending_dispatch=bool(pending_dispatch) if pending_dispatch is not None else False,
                rank=next_rank,
                metadata=meta,
            )
            changes.append(Change.create(agent))
        else:
            updates: dict[str, Any] = {}
            if existing.parent_id != target_parent_id:
                updates["parent_id"] = target_parent_id
                updates["rank"] = next_rank
            existing_meta = dict(existing.metadata or {})
            if target_parent_id == UNPLACED_AGENTS_ROOT_ID:
                if not existing_meta.get("dismissed_from_buffer"):
                    existing_meta["dismissed_from_buffer"] = True
                    updates["metadata"] = existing_meta
            elif "dismissed_from_buffer" in existing_meta:
                existing_meta.pop("dismissed_from_buffer", None)
                updates["metadata"] = existing_meta
            if name is not None and name.strip() and name.strip() != existing.name:
                updates["name"] = name.strip()
            if pending_dispatch is not None and pending_dispatch != existing.pending_dispatch:
                updates["pending_dispatch"] = pending_dispatch
            elif (
                existing.parent_id != target_parent_id
                and not isinstance(target_entity, TaskItem)
                and existing.pending_dispatch
            ):
                updates["pending_dispatch"] = False
            if isinstance(existing, T3Thread):
                resolved_env = environment_id or local_environment_id
                if resolved_env and not existing.environment_id:
                    updates["environment_id"] = resolved_env
                if t3_project_id and not existing.t3_project_id:
                    updates["t3_project_id"] = t3_project_id
            if updates:
                changes.append(Change.update(existing, attrs.evolve(existing, **updates)))

        return changes

    @action("triage.move_agent", issuer="service")
    def move_agent(
        self,
        agent_id: str,
        target_parent_id: str,
        *,
        name: str | None = None,
        environment_id: str | None = None,
        t3_project_id: str | None = None,
        pending_dispatch: bool | None = None,
        prepend: bool = False,
        local_environment_id: str | None = None,
    ) -> Agent:
        """Move (or create) an Agent (`T3Thread`) to Buffer, a Project lobby, a TaskItem, or Unplaced."""
        changes = self._build_move_agent_changes(
            agent_id,
            target_parent_id,
            name=name,
            environment_id=environment_id,
            t3_project_id=t3_project_id,
            pending_dispatch=pending_dispatch,
            prepend=prepend,
            local_environment_id=local_environment_id,
        )
        if changes:
            self.store.apply_delta(Delta.from_changes(changes))
        result = self.store.find_one(id=agent_id)
        assert isinstance(result, Agent)
        return result

    @action("triage.set_item_status", issuer="service")
    def set_item_status(
        self,
        item_id: str,
        status: str,
    ) -> TaskItem | Folder:
        """Set the workflow status of a TaskItem (auto-promoting a Note) or Done state on a Folder."""
        raw_status = (status or "").strip().lower()
        normalized = "" if raw_status == "draft" else raw_status
        valid_statuses = (
            "",
            "ready",
            "in-progress",
            "review-needed",
            "qa-needed",
            "done",
            "rejected",
        )
        if normalized not in valid_statuses:
            raise ValueError(
                f"Invalid status {status!r}; expected one of: {', '.join(repr(s) for s in valid_statuses)}"
            )

        raw_target = self.store.find_one(id=item_id)
        if not isinstance(raw_target, (TaskItem, Folder, Note)):
            raise KeyError(f"TreeNode {item_id!r} not found")

        if isinstance(raw_target, Folder):
            if normalized == "done":
                updated_folder = attrs.evolve(
                    raw_target,
                    done=True,
                    frozen=False,
                    leeway_until=None,
                    leeway_since=None,
                )
            elif normalized == "":
                updated_folder = attrs.evolve(raw_target, done=False)
            else:
                raise ValueError(
                    f"Folder {item_id!r} only supports status '' (open) or 'done', got {status!r}"
                )
            self.store.update_one(updated_folder)
            return updated_folder

        if isinstance(raw_target, Note):
            lines = raw_target.text.splitlines() if raw_target.text else []
            title = (lines[0].strip() if lines else "") or raw_target.url or "Untitled item"
            desc = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
            if raw_target.url and title != raw_target.url and raw_target.url not in desc:
                desc = f"{desc}\n\n{raw_target.url}" if desc else raw_target.url
            promoted = TaskItem(
                id=raw_target.id,
                parent_id=raw_target.parent_id,
                rank=raw_target.rank,
                created_at=raw_target.created_at,
                title=title,
                description=desc,
                status=normalized,
                private=raw_target.private,
                archived_at=raw_target.archived_at,
                metadata=_clean_str_metadata(raw_target.metadata),
            )
            self.store.apply_delta(Delta.from_changes([Change.update(raw_target, promoted)]))
            return promoted

        patch: dict[str, Any] = {"status": normalized}
        if normalized:
            patch["frozen"] = False
        if normalized in ("done", "rejected"):
            patch["leeway_until"] = None
            patch["leeway_since"] = None

        updated = attrs.evolve(raw_target, **patch)
        changes: list[Change] = [Change.update(raw_target, updated)]
        if raw_target.status != normalized:
            for ag in self.store.find(type=Agent, parent_id=raw_target.id):
                if not isinstance(ag, T3Thread) or ag.archived:
                    continue
                if normalized in ("done", "rejected"):
                    next_pending = False
                elif normalized == "in-progress" and ag.is_running:
                    next_pending = False
                else:
                    next_pending = True
                if ag.pending_dispatch != next_pending:
                    changes.append(
                        Change.update(ag, attrs.evolve(ag, pending_dispatch=next_pending))
                    )
        self.store.apply_delta(Delta.from_changes(changes))
        return updated

    @action("triage.assign_item", issuer="service")
    def assign_item(
        self,
        item_id: str,
        assignee: str | None,
        *,
        assignee_title: str = "",
        t3_project_id: str | None = None,
        worktree_path: str | None = None,
        branch: str | None = None,
        destination: str | None = None,
        return_to_buffer: bool = False,
        pending: bool = False,
        local_environment_id: str | None = None,
    ) -> TaskItem | Folder:
        """Assign or unassign a human (`user:me`) or T3 Agent on a TaskItem (auto-promoting a Note) or Folder lobby."""
        raw_target = self.store.find_one(id=item_id)
        if not isinstance(raw_target, (TaskItem, Folder, Note)):
            raise KeyError(f"TreeNode {item_id!r} not found")

        raw_assignee = (assignee or "").strip()
        changes: list[Change] = []

        # Auto-promote a Note in-place (same ID!) to TaskItem when assigning an agent or human
        target: TaskItem | Folder
        if isinstance(raw_target, Note):
            if not raw_assignee:
                raise KeyError(f"TaskItem or Folder {item_id!r} not found")
            lines = raw_target.text.splitlines() if raw_target.text else []
            title = (lines[0].strip() if lines else "") or raw_target.url or "Untitled item"
            desc = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
            if raw_target.url and title != raw_target.url and raw_target.url not in desc:
                desc = f"{desc}\n\n{raw_target.url}" if desc else raw_target.url
            promoted = TaskItem(
                id=raw_target.id,
                parent_id=raw_target.parent_id,
                rank=raw_target.rank,
                created_at=raw_target.created_at,
                title=title,
                description=desc,
                private=raw_target.private,
                archived_at=raw_target.archived_at,
                metadata=_clean_str_metadata(raw_target.metadata),
            )
            changes.append(Change.update(raw_target, promoted))
            target = promoted
        else:
            target = raw_target

        # Unassign
        if not raw_assignee:
            if destination is not None:
                if destination not in (UNPLACED_AGENTS_ROOT_ID, BUFFER_ROOT_ID):
                    dest_ent = self.store.find_one(id=destination)
                    if dest_ent is None:
                        raise KeyError(f"Destination {destination!r} not found")
                    if not isinstance(dest_ent, Folder):
                        raise ValueError(
                            f"Unassign destination {destination!r} must be a Folder, buffer root, or unplaced root"
                        )
            if isinstance(target, TaskItem) and target.human_assignee:
                changes.append(Change.update(target, attrs.evolve(target, human_assignee=None)))
            dest_parent = (
                destination
                or (BUFFER_ROOT_ID if return_to_buffer else None)
                or self.find_enclosing_folder_id(target.parent_id)
                or BUFFER_ROOT_ID
            )
            dest_rank = self.next_agent_rank(dest_parent, prepend=True)
            for agent in list(self.store.find(type=Agent, parent_id=target.id)):
                if not isinstance(agent, Agent):
                    continue
                next_meta = dict(agent.metadata or {})
                if dest_parent == UNPLACED_AGENTS_ROOT_ID:
                    next_meta["dismissed_from_buffer"] = True
                else:
                    next_meta.pop("dismissed_from_buffer", None)
                changes.append(
                    Change.update(
                        agent,
                        attrs.evolve(
                            agent,
                            parent_id=dest_parent,
                            pending_dispatch=False,
                            rank=dest_rank,
                            metadata=next_meta,
                        ),
                    )
                )
                dest_rank /= 2.0
            if changes:
                self.store.apply_delta(Delta.from_changes(changes))
            result = self.store.find_one(id=item_id)
            assert isinstance(result, (TaskItem, Folder))
            return result

        # Human assignment ("user:me") — only applies to TaskItem
        if _is_human_assignee(raw_assignee):
            if not isinstance(target, TaskItem):
                raise ValueError("Human assignment is only supported on TaskItem issues")
            displace_parent = self.find_enclosing_folder_id(target.parent_id) or BUFFER_ROOT_ID
            displaced_rank = self.next_agent_rank(displace_parent, prepend=True)
            for agent in list(self.store.find(type=Agent, parent_id=target.id)):
                if not isinstance(agent, Agent):
                    continue
                changes.append(
                    Change.update(
                        agent,
                        attrs.evolve(
                            agent,
                            parent_id=displace_parent,
                            pending_dispatch=False,
                            rank=displaced_rank,
                        ),
                    )
                )
                displaced_rank /= 2.0
            if target.human_assignee != "user:me":
                if isinstance(raw_target, Note):
                    # Combine Note->TaskItem promotion with human_assignee in a single Change
                    changes[0] = Change.update(
                        raw_target, attrs.evolve(target, human_assignee="user:me")
                    )
                else:
                    changes.append(
                        Change.update(target, attrs.evolve(target, human_assignee="user:me"))
                    )
            if changes:
                self.store.apply_delta(Delta.from_changes(changes))
            result = self.store.find_one(id=item_id)
            assert isinstance(result, TaskItem)
            return result

        # Agent assignment (T3 URI or bare thread/agent id) — build ONE atomic Delta
        existing_by_raw_id = self.store.find_one(id=raw_assignee)
        if isinstance(existing_by_raw_id, Agent):
            agent_id = existing_by_raw_id.id
            env_id = (
                existing_by_raw_id.environment_id
                if isinstance(existing_by_raw_id, T3Thread)
                else local_environment_id
            )
            norm_uri = (
                existing_by_raw_id.uri if isinstance(existing_by_raw_id, T3Thread) else raw_assignee
            )
        else:
            norm_uri = normalize_resource_uri(
                raw_assignee, local_environment_id=local_environment_id
            )
            ref = parse_t3_thread_uri(norm_uri)
            if ref is None:
                raise ValueError(f"Unsupported assignee URI: {raw_assignee!r}")
            agent_id = ref.thread_id
            env_id = ref.environment_id or local_environment_id

        # Validate & prepare agent move BEFORE adding stale bookmark deletions so nothing mutates on error
        changes.extend(
            self._build_move_agent_changes(
                agent_id,
                target.id,
                name=assignee_title or None,
                environment_id=env_id,
                t3_project_id=t3_project_id,
                worktree_path=worktree_path,
                branch=branch,
                pending_dispatch=pending if isinstance(target, TaskItem) else False,
                local_environment_id=local_environment_id,
                target_override=target if isinstance(raw_target, Note) else None,
            )
        )
        for buf_note in list(self.store.find(type=Note, parent_id=BUFFER_ROOT_ID)):
            if (
                isinstance(buf_note, Note)
                and buf_note.url
                and _same_agent_uri(
                    buf_note.url, norm_uri, local_environment_id=local_environment_id
                )
            ):
                changes.append(Change.delete(buf_note))
        if changes:
            self.store.apply_delta(Delta.from_changes(changes))

        result = self.store.find_one(id=item_id)
        assert isinstance(result, (TaskItem, Folder))
        return result

    @action("triage.import_prototype_json", issuer="service")
    def import_prototype_json(self, payload: dict[str, Any], replace: bool = False) -> int:
        """Import nested {nodes, buffer} prototype JSON into Folder, TaskItem, and buffer Note entities."""
        return _import_prototype_json_impl(self, payload, replace=replace)
