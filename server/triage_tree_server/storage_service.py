"""Storage service owning the SivKit InMemoryStore, SQLite persistence, and WS sync."""

from __future__ import annotations

import asyncio
import json
import logging
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import attrs
from sivkit.libs.action import action
from sivkit.libs.model import dump_to_dict, get_entity_id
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
    Folder,
    Note,
    OrgActivityStats,
    Suggestion,
    T3Thread,
    TaskItem,
    TreeNode,
    UserSettings,
)
from triage_tree_server.model.periodic import (
    compute_periodic_current_due,
    normalize_leeway_spec,
    normalize_period_spec,
    resolve_periodic_leeway,
)
from triage_tree_server.settings_file_adapter import SettingsFileAdapter
from triage_tree_server.sqlite_persistence import SqlitePersistence
from triage_tree_server.t3_uri import normalize_resource_uri, parse_file_uri, parse_t3_thread_uri

log = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_human_assignee(uri: str | None) -> bool:
    return (uri or "").strip().lower() == "user:me"


def _clean_str_metadata(raw: dict[str, Any] | None) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    return {str(k): str(v) for k, v in raw.items() if v is not None}


def _normalize_importance(value: Any) -> float | None:
    """Normalize an importance value: None or <= 0 means unset (None); positive values clamp to [0.0001, 1000.0]."""
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num <= 0:
        return None
    return round(max(0.0001, min(1000.0, num)), 4)


def _clamp_tomatoes(value: Any) -> int:
    if isinstance(value, bool) or value is None:
        return 0
    try:
        n = int(round(float(value)))
    except (TypeError, ValueError):
        return 0
    return max(0, min(999, n))


def _node_display_title(node: TreeNode) -> str:
    if isinstance(node, (Folder, TaskItem)):
        return node.title
    if isinstance(node, Note):
        first = node.text.splitlines()[0].strip() if node.text else ""
        return first or node.url or node.id
    return node.id


def _same_agent_uri(
    a_uri: str,
    b_uri: str,
    *,
    local_environment_id: str | None = None,
) -> bool:
    a_norm = normalize_resource_uri(a_uri, local_environment_id=local_environment_id) if a_uri else ""
    b_norm = normalize_resource_uri(b_uri, local_environment_id=local_environment_id) if b_uri else ""
    if not a_norm or not b_norm:
        return False
    if a_norm == b_norm:
        return True
    a_ref = parse_t3_thread_uri(a_norm)
    b_ref = parse_t3_thread_uri(b_norm)
    if a_ref is not None and b_ref is not None and a_ref.thread_id == b_ref.thread_id:
        if not a_ref.environment_id or not b_ref.environment_id:
            return True
        return a_ref.environment_id == b_ref.environment_id
    return False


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

    def _is_periodic_host_active_in_tree(self, folder: Folder) -> bool:
        """True iff `folder` sits under TREE_ROOT_ID with no frozen, archived, or periodic ancestor."""
        cur_id = folder.parent_id
        seen: set[str] = {folder.id}
        while cur_id and cur_id not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur_id not in seen:
            seen.add(cur_id)
            anc = self.store.find_one(id=cur_id)
            if not isinstance(anc, TreeNode):
                return False
            if getattr(anc, "archived_at", None):
                return False
            if isinstance(anc, Folder) and anc.is_periodic:
                return False
            if isinstance(anc, (Folder, TaskItem)) and anc.frozen:
                return False
            cur_id = anc.parent_id
        return cur_id == TREE_ROOT_ID

    def _collect_sorted_children(self, parent_id: str) -> list[TreeNode]:
        kids: list[TreeNode] = []
        for cls in (Folder, TaskItem, Note):
            for ent in self.store.find(type=cls, parent_id=parent_id):
                if isinstance(ent, TreeNode) and not getattr(ent, "archived_at", None):
                    kids.append(ent)
        kids.sort(key=lambda n: (n.rank, n.id))
        return kids

    def _sibling_ranks_after(self, host: Folder, count: int) -> list[float]:
        """Allocate `count` strictly ascending ranks immediately after `host` inside `host.parent_id`."""
        if count <= 0:
            return []
        next_sib_rank: float | None = None
        for cls in (Folder, TaskItem, Note):
            for ent in self.store.find(type=cls, parent_id=host.parent_id):
                if not isinstance(ent, TreeNode) or ent.id == host.id:
                    continue
                if isinstance(ent, Note) and ent.url:
                    continue
                if ent.rank > host.rank:
                    if next_sib_rank is None or ent.rank < next_sib_rank:
                        next_sib_rank = ent.rank
        if next_sib_rank is not None:
            step = (next_sib_rank - host.rank) / float(count + 1)
            return [host.rank + step * (i + 1) for i in range(count)]
        return [host.rank + float(i + 1) for i in range(count)]

    def _existing_periodic_spawns(self) -> set[tuple[str, str]]:
        """Return `(host_id, occ_iso)` pairs already present anywhere in the store (including done/rejected/archived)."""
        existing: set[tuple[str, str]] = set()
        for cls in (TaskItem, Folder):
            for ent in self.store.find(type=cls):
                if not isinstance(ent, (TaskItem, Folder)):
                    continue
                host_id = str(ent.metadata.get("periodic-host") or "").strip()
                if not host_id:
                    continue
                occ = str(ent.metadata.get("periodic-occ") or "").strip()
                if not occ and isinstance(ent, TaskItem) and ent.leeway_until:
                    occ = ent.leeway_until.strip()
                if occ:
                    existing.add((host_id, occ))
        return existing

    def spawn_periodic_items(self, today: str | None = None) -> int:
        """Spawn the current cycle occurrence for Periodic Folders if no linked item exists yet."""
        changes: list[Change] = []
        spawned_count = 0
        now_iso = _now_iso()
        existing_spawns = self._existing_periodic_spawns()

        for host in list(self.store.find(type=Folder)):
            if not isinstance(host, Folder) or not host.is_periodic:
                continue
            if not self._is_periodic_host_active_in_tree(host):
                continue
            due = compute_periodic_current_due(
                is_periodic=host.is_periodic,
                period=host.period,
                period_days=host.period_days,
                period_anchor=host.period_anchor,
                created_at=host.created_at,
                frozen=host.frozen,
                done=host.done,
                archived_at=host.archived_at,
                today=today,
            )
            if not due:
                continue
            occ_iso, next_occ_iso = due
            if (host.id, occ_iso) in existing_spawns:
                continue
            host_leeway_until, host_leeway_since = resolve_periodic_leeway(
                occ_iso, next_occ_iso, host.period_leeway
            )

            direct_children = self._collect_sorted_children(host.id)
            template_roots = [
                n for n in direct_children if not (isinstance(n, Note) and n.url)
            ]
            host_attachments = [
                n for n in direct_children if isinstance(n, Note) and bool(n.url)
            ]
            per_spawn_roots = max(1, len(template_roots))
            top_ranks = self._sibling_ranks_after(host, per_spawn_roots)
            rank_cursor = 0

            if not template_roots:
                # 0-child Periodic host fallback: spawn 1 TaskItem from the host itself
                base_title = host.title.strip() or "Untitled"
                bare_meta = {"periodic-host": host.id, "periodic-occ": occ_iso}
                if normalize_leeway_spec(host.period_leeway, allow_cycle=False) == "none":
                    bare_meta["leeway-override"] = "none"
                spawned_task = TaskItem(
                    parent_id=host.parent_id,
                    title=f"{base_title} ({occ_iso})",
                    description=host.description,
                    status="ready",
                    importance=host.importance,
                    frozen=False,
                    leeway_until=host_leeway_until,
                    leeway_since=host_leeway_since,
                    private=host.private,
                    rank=top_ranks[rank_cursor],
                    metadata=bare_meta,
                )
                rank_cursor += 1
                changes.append(Change.create(spawned_task))
                spawned_count += 1
                for att in host_attachments:
                    att_copy = Note(
                        parent_id=spawned_task.id,
                        content=dict(att.content),
                        style=dict(att.style),
                        metadata=dict(att.metadata),
                        rank=att.rank,
                        created_at=now_iso,
                        modified_at=now_iso,
                        private=att.private,
                    )
                    changes.append(Change.create(att_copy))
                existing_spawns.add((host.id, occ_iso))
                continue

            # Deep-copy the Periodic host's template children into host.parent_id
            template_nodes: list[tuple[TreeNode, bool]] = []
            id_map: dict[str, str] = {}
            visited_tpl: set[str] = set()

            def collect_subtree(node: TreeNode, is_root: bool) -> None:
                if node.id in visited_tpl:
                    return
                visited_tpl.add(node.id)
                id_map[node.id] = get_entity_id()
                template_nodes.append((node, is_root))
                for kid in self._collect_sorted_children(node.id):
                    collect_subtree(kid, False)

            for root_tpl in template_roots:
                collect_subtree(root_tpl, True)

            for tpl, is_root in template_nodes:
                new_id = id_map[tpl.id]
                new_parent = host.parent_id if is_root else id_map[tpl.parent_id]
                new_rank = top_ranks[rank_cursor] if is_root else tpl.rank
                if is_root:
                    rank_cursor += 1

                if isinstance(tpl, Folder):
                    title = (
                        f"{(tpl.title.strip() or 'Untitled')} ({occ_iso})"
                        if is_root
                        else tpl.title
                    )
                    meta = dict(tpl.metadata)
                    meta["periodic-host"] = host.id
                    meta["periodic-occ"] = occ_iso
                    folder_imp = (
                        _normalize_importance((tpl.importance if tpl.importance is not None else 1.0) * host.importance)
                        if is_root and host.importance is not None
                        else tpl.importance
                    )
                    cloned: TreeNode = Folder(
                        id=new_id,
                        parent_id=new_parent,
                        rank=new_rank,
                        created_at=now_iso,
                        title=title,
                        description=tpl.description,
                        is_project=tpl.is_project,
                        is_periodic=False,
                        period=None,
                        period_days=None,
                        period_anchor=None,
                        period_leeway=None,
                        done=False,
                        importance=folder_imp,
                        frozen=False,
                        leeway_until=None,
                        leeway_since=None,
                        depends_on=[id_map.get(d, d) for d in tpl.depends_on],
                        t3_project_id=tpl.t3_project_id,
                        background=dict(tpl.background) if tpl.is_project and isinstance(tpl.background, dict) else None,
                        private=tpl.private or host.private,
                        archived_at=None,
                        metadata=meta,
                    )
                elif isinstance(tpl, TaskItem):
                    title = (
                        f"{(tpl.title.strip() or 'Untitled')} ({occ_iso})"
                        if is_root
                        else tpl.title
                    )
                    meta = dict(tpl.metadata)
                    raw_child_leeway = str(meta.pop("periodic-leeway", "") or "").strip()
                    norm_child_leeway = normalize_leeway_spec(raw_child_leeway, allow_cycle=True)
                    eff_leeway = norm_child_leeway if norm_child_leeway else host.period_leeway
                    item_leeway_until, item_leeway_since = resolve_periodic_leeway(
                        occ_iso, next_occ_iso, eff_leeway
                    )
                    meta["periodic-host"] = host.id
                    meta["periodic-occ"] = occ_iso
                    if eff_leeway == "none":
                        meta["leeway-override"] = "none"
                    else:
                        meta.pop("leeway-override", None)
                    status = (
                        tpl.status
                        if tpl.status and tpl.status not in ("done", "rejected")
                        else "ready"
                    )
                    # Fold host's prism multiplier onto direct spawned roots; nested descendants keep local multiplier
                    imp = (
                        _normalize_importance((tpl.importance if tpl.importance is not None else 1.0) * host.importance)
                        if is_root and host.importance is not None
                        else tpl.importance
                    )
                    cloned = TaskItem(
                        id=new_id,
                        parent_id=new_parent,
                        rank=new_rank,
                        created_at=now_iso,
                        title=title,
                        description=tpl.description,
                        status=status,
                        importance=imp,
                        tomatoes=0,
                        frozen=False,
                        leeway_until=item_leeway_until,
                        leeway_since=item_leeway_since,
                        depends_on=[id_map.get(d, d) for d in tpl.depends_on],
                        human_assignee=tpl.human_assignee,
                        last_assignee_name=None,
                        private=tpl.private or host.private,
                        archived_at=None,
                        external_ref=None,
                        metadata=meta,
                    )
                else:
                    assert isinstance(tpl, Note)
                    if not tpl.url:
                        raw_txt = str(tpl.content.get("text") or "")
                        lines = raw_txt.splitlines()
                        first = (lines[0].strip() if lines else "") or "Untitled"
                        body = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
                        title = f"{first} ({occ_iso})" if is_root else first
                        meta = _clean_str_metadata(tpl.metadata)
                        raw_child_leeway = str(meta.pop("periodic-leeway", "") or "").strip()
                        norm_child_leeway = normalize_leeway_spec(raw_child_leeway, allow_cycle=True)
                        eff_leeway = norm_child_leeway if norm_child_leeway else host.period_leeway
                        note_leeway_until, note_leeway_since = resolve_periodic_leeway(
                            occ_iso, next_occ_iso, eff_leeway
                        )
                        meta["periodic-host"] = host.id
                        meta["periodic-occ"] = occ_iso
                        if eff_leeway == "none":
                            meta["leeway-override"] = "none"
                        else:
                            meta.pop("leeway-override", None)
                        cloned = TaskItem(
                            id=new_id,
                            parent_id=new_parent,
                            rank=new_rank,
                            created_at=now_iso,
                            title=title,
                            description=body,
                            status="ready",
                            importance=host.importance if is_root else None,
                            tomatoes=0,
                            frozen=False,
                            leeway_until=note_leeway_until,
                            leeway_since=note_leeway_since,
                            depends_on=[],
                            human_assignee=None,
                            last_assignee_name=None,
                            private=tpl.private or host.private,
                            archived_at=None,
                            external_ref=None,
                            metadata=meta,
                        )
                    else:
                        cloned = Note(
                            id=new_id,
                            parent_id=new_parent,
                            rank=new_rank,
                            created_at=now_iso,
                            modified_at=now_iso,
                            content=dict(tpl.content),
                            style=dict(tpl.style),
                            metadata=dict(tpl.metadata),
                            private=tpl.private or host.private,
                            archived_at=None,
                        )
                changes.append(Change.create(cloned))
                if is_root:
                    spawned_count += 1
            existing_spawns.add((host.id, occ_iso))

        if changes:
            self.store.apply_delta(Delta.from_changes(changes))
        return spawned_count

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
        period_leeway: str | None = None,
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
            "period_leeway": normalize_leeway_spec(period_leeway) if periodic_flag else None,
            "done": done,
            "importance": _normalize_importance(importance),
            "frozen": eff_frozen,
            "leeway_until": None if periodic_flag else eff_leeway_until,
            "leeway_since": None if periodic_flag else eff_leeway_since,
            "depends_on": list(depends_on or []),
            "t3_project_id": t3_project_id,
            "background": dict(background) if project_flag and isinstance(background, dict) else None,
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
        project_name, colon, body = text.strip().partition(":")
        title, _, description = body.partition(";")
        if not (colon and project_name.strip() and title.strip()):
            return None

        name = project_name.strip().casefold()
        projects = [
            folder
            for folder in self.store.find(type=Folder)
            if folder.is_project and folder.title.strip().casefold() == name
            and self._is_active_tree_destination(folder)
        ]
        if len(projects) != 1:
            return None

        return self.add_item(
            parent_id=projects[0].id,
            title=title.strip(),
            description=description.strip(),
            metadata=metadata,
            prepend=prepend,
        )

    def _is_active_tree_destination(self, node: TreeNode) -> bool:
        seen: set[str] = set()
        while node.id not in seen and not getattr(node, "archived_at", None):
            if node.parent_id == TREE_ROOT_ID:
                return True
            seen.add(node.id)
            parent = self.store.find_one(id=node.parent_id)
            if not isinstance(parent, TreeNode):
                break
            node = parent
        return False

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
        self.store.remove_one(existing)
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
                    if node.period_leeway:
                        out["period_leeway"] = node.period_leeway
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
        delta_data: dict[str, Any] = {}
        rank_cursor: dict[str, float] = {}
        agent_rank_cursor: dict[str, float] = {}
        created_node_ids: set[str] = set()
        created_parents: dict[str, str] = {}
        updated_parents: dict[str, str] = {}
        updated_agent_parents: dict[str, str] = {}
        deleted_ids: set[str] = set()

        def alloc_rank(parent_id: str) -> float:
            if parent_id not in rank_cursor:
                rank_cursor[parent_id] = self.next_rank(parent_id, prepend=False)
            else:
                rank_cursor[parent_id] += 1.0
            return rank_cursor[parent_id]

        def alloc_agent_rank(parent_id: str) -> float:
            if parent_id not in agent_rank_cursor:
                agent_rank_cursor[parent_id] = self.next_agent_rank(parent_id, prepend=False)
            else:
                agent_rank_cursor[parent_id] += 1.0
            return agent_rank_cursor[parent_id]

        def parent_of(item_id: str) -> str | None:
            if item_id in updated_parents:
                return updated_parents[item_id]
            if item_id in created_parents:
                return created_parents[item_id]
            ent = self.store.find_one(id=item_id)
            return ent.parent_id if isinstance(ent, TreeNode) else None

        def validate_parent(
            parent_id: str,
            *,
            moving_node_id: str | None = None,
            for_agent: bool = False,
        ) -> None:
            if for_agent:
                if parent_id in (UNPLACED_AGENTS_ROOT_ID, BUFFER_ROOT_ID):
                    return
            else:
                if parent_id in (TREE_ROOT_ID, BUFFER_ROOT_ID):
                    return
            if parent_id in deleted_ids:
                raise ValueError(f"Target parent {parent_id!r} is deleted in the same suggestion")
            if parent_id not in created_node_ids:
                parent_ent = self.store.find_one(id=parent_id)
                if parent_ent is None:
                    raise ValueError(f"Target parent {parent_id!r} not found")
                if for_agent:
                    if not isinstance(parent_ent, (Folder, TaskItem)):
                        raise ValueError(
                            f"Target parent {parent_id!r} for an Agent must be a Folder, TaskItem, buffer root, or unplaced root"
                        )
                elif not isinstance(parent_ent, TreeNode):
                    raise ValueError(
                        f"Target parent {parent_id!r} must be a TreeNode, tree root, or buffer root"
                    )
            if moving_node_id is not None:
                cur: str | None = parent_id
                seen: set[str] = set()
                while cur and cur not in (TREE_ROOT_ID, BUFFER_ROOT_ID) and cur not in seen:
                    if cur == moving_node_id:
                        raise ValueError(
                            f"Cannot move TreeNode {moving_node_id!r} under itself or its descendant"
                        )
                    seen.add(cur)
                    cur = parent_of(cur)

        def create_tree_nodes(specs: list[dict[str, Any]], default_parent: str) -> None:
            for spec in specs:
                parent_id = str(spec.get("parent_id") or default_parent)
                validate_parent(parent_id)
                meta = dict(spec.get("metadata") or {})
                raw_type = str(spec.get("type_name") or "").strip()
                raw_kind = str(spec.get("kind") or meta.get("kind") or "").strip().lower()
                wants_periodic = (
                    raw_type == "Periodic"
                    or raw_kind == "periodic"
                    or bool(spec.get("is_periodic", False))
                    or bool(normalize_period_spec(spec.get("period")))
                )
                is_folder = (
                    raw_type in ("Folder", "Project", "Periodic")
                    or raw_kind in ("folder", "project", "periodic")
                    or wants_periodic
                )
                is_note = raw_type == "Note" or raw_kind == "note"

                explicit_id: str | None = None
                if spec.get("id"):
                    explicit_id = str(spec["id"])
                    if explicit_id in delta_data or self.store.find_one(id=explicit_id) is not None:
                        raise ValueError(f"Item id {explicit_id!r} already exists")

                rank_val = (
                    float(spec["rank"])
                    if "rank" in spec and spec["rank"] is not None
                    else alloc_rank(parent_id)
                )

                entity: TreeNode
                if is_folder:
                    meta.pop("kind", None)
                    norm_period = normalize_period_spec(spec.get("period")) or None
                    f_kwargs: dict[str, Any] = {
                        "parent_id": parent_id,
                        "title": str(spec.get("title", "")).strip() or "Untitled folder",
                        "description": str(spec.get("description") or spec.get("notes") or ""),
                        "is_project": False if wants_periodic else (bool(spec.get("is_project", False)) or raw_type == "Project" or raw_kind == "project"),
                        "is_periodic": wants_periodic,
                        "period": norm_period or ("1w" if wants_periodic else None),
                        "period_days": spec.get("period_days") if wants_periodic else None,
                        "period_anchor": (spec.get("period_anchor") or spec.get("next_due")) if wants_periodic else None,
                        "period_leeway": normalize_leeway_spec(spec.get("period_leeway")) if wants_periodic else None,
                        "done": bool(spec.get("done", False)) or str(spec.get("status") or "").strip() == "done",
                        "importance": _normalize_importance(spec.get("importance")),
                        "frozen": bool(spec.get("frozen", False)) or ("leeway_until" not in spec and bool(spec.get("frozen_until"))),
                        "leeway_until": None if wants_periodic else (spec.get("leeway_until") if "leeway_until" in spec else spec.get("frozen_until")),
                        "leeway_since": None if wants_periodic else (spec.get("leeway_since") if "leeway_since" in spec else spec.get("frozen_since")),
                        "depends_on": list(spec.get("depends_on") or []),
                        "t3_project_id": spec.get("t3_project_id") or meta.pop("t3-project-id", None),
                        "private": bool(spec.get("private", False)),
                        "archived_at": spec.get("archived_at"),
                        "rank": rank_val,
                        "metadata": _clean_str_metadata(meta),
                    }
                    if explicit_id:
                        f_kwargs["id"] = explicit_id
                    entity = Folder(**f_kwargs)
                elif is_note:
                    now = _now_iso()
                    content: dict[str, Any] = {}
                    txt = str(spec.get("text") or spec.get("title") or "").strip()
                    url = str(spec.get("url") or spec.get("uri") or "").strip()
                    if txt:
                        content["text"] = txt
                    if url:
                        content["url"] = normalize_resource_uri(
                            url, local_environment_id=local_environment_id
                        )
                    n_kwargs: dict[str, Any] = {
                        "parent_id": parent_id,
                        "content": content,
                        "style": dict(spec.get("style") or {}),
                        "metadata": meta,
                        "rank": rank_val,
                        "created_at": now,
                        "modified_at": now,
                    }
                    if explicit_id:
                        n_kwargs["id"] = explicit_id
                    entity = Note(**n_kwargs)
                else:
                    meta.pop("kind", None)
                    t_kwargs: dict[str, Any] = {
                        "parent_id": parent_id,
                        "title": str(spec.get("title", "")).strip() or "Untitled item",
                        "description": str(spec.get("description") or spec.get("notes") or ""),
                        "status": str(spec.get("status") or ""),
                        "importance": _normalize_importance(spec.get("importance")),
                        "tomatoes": _clamp_tomatoes(spec.get("tomatoes")),
                        "frozen": bool(spec.get("frozen", False)),
                        "leeway_until": spec.get("leeway_until") if "leeway_until" in spec else spec.get("frozen_until"),
                        "leeway_since": spec.get("leeway_since") if "leeway_since" in spec else spec.get("frozen_since"),
                        "depends_on": list(spec.get("depends_on") or []),
                        "human_assignee": spec.get("human_assignee"),
                        "private": bool(spec.get("private", False)),
                        "archived_at": spec.get("archived_at"),
                        "rank": rank_val,
                        "metadata": _clean_str_metadata(meta),
                    }
                    if explicit_id:
                        t_kwargs["id"] = explicit_id
                    entity = TaskItem(**t_kwargs)

                delta_data[entity.id] = Change.create(entity).asdict()
                created_node_ids.add(entity.id)
                created_parents[entity.id] = parent_id
                children = spec.get("children") or []
                if isinstance(children, list) and children:
                    create_tree_nodes(children, entity.id)

        if tree_items:
            create_tree_nodes(tree_items, TREE_ROOT_ID)

        for spec in tree_ops or []:
            if not isinstance(spec, dict):
                raise ValueError("Each tree_ops entry must be an object")
            op = str(spec.get("op") or "").strip().lower()

            if op == "create":
                create_tree_nodes([spec], TREE_ROOT_ID)
                continue

            if op in ("add_note", "attach_note"):
                raw_url = str(spec.get("url") or spec.get("uri") or "").strip()
                raw_text = str(spec.get("text") or spec.get("title") or "").strip()
                if not raw_url and not raw_text:
                    raise ValueError(f"{op} op requires 'text' or 'url'")
                parent_id = str(spec.get("parent_id") or TREE_ROOT_ID)
                validate_parent(parent_id)
                content = {}
                norm_url = (
                    normalize_resource_uri(raw_url, local_environment_id=local_environment_id)
                    if raw_url
                    else ""
                )
                if norm_url:
                    content["url"] = norm_url
                if raw_text and not (norm_url and parse_file_uri(norm_url) is not None):
                    content["text"] = raw_text
                now = _now_iso()
                kwargs: dict[str, Any] = {
                    "parent_id": parent_id,
                    "content": content,
                    "style": dict(spec.get("style") or {}),
                    "metadata": dict(spec.get("metadata") or {}),
                    "rank": (
                        float(spec["rank"])
                        if "rank" in spec and spec["rank"] is not None
                        else alloc_rank(parent_id)
                    ),
                    "created_at": now,
                    "modified_at": now,
                }
                if spec.get("id"):
                    explicit_id = str(spec["id"])
                    if explicit_id in delta_data or self.store.find_one(id=explicit_id) is not None:
                        raise ValueError(f"Note id {explicit_id!r} already exists")
                    kwargs["id"] = explicit_id
                note = Note(**kwargs)
                delta_data[note.id] = Change.create(note).asdict()
                created_node_ids.add(note.id)
                created_parents[note.id] = parent_id
                continue

            if op == "promote":
                # Atomically convert a Note into a TaskItem (or Project).
                # Uses same-ID Change.update by default; delete+create only when explicit `new_id` is given.
                source_id = str(spec.get("id") or "").strip()
                if not source_id:
                    raise ValueError("promote op requires 'id'")
                if source_id in delta_data:
                    raise ValueError(f"Entity {source_id!r} was already mutated in this suggestion")
                existing = self.store.find_one(id=source_id)
                if not isinstance(existing, Note):
                    raise ValueError(f"Note {source_id!r} not found")
                parent_id = str(spec.get("parent_id") or TREE_ROOT_ID)
                validate_parent(parent_id, moving_node_id=existing.id if not spec.get("new_id") else None)

                lines = existing.text.splitlines() if existing.text else []
                default_title = (lines[0].strip() if lines else "") or existing.url or "Untitled item"
                default_desc = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
                if (
                    existing.url
                    and default_title != existing.url
                    and existing.url not in default_desc
                ):
                    default_desc = f"{default_desc}\n\n{existing.url}" if default_desc else existing.url
                title = str(spec.get("title") or default_title).strip()
                description = str(
                    spec.get("description")
                    if "description" in spec
                    else spec.get("notes")
                    if "notes" in spec
                    else default_desc
                )
                meta = dict(existing.metadata)
                if isinstance(spec.get("metadata"), dict):
                    for mk, mv in spec["metadata"].items():
                        if mv is None:
                            meta.pop(str(mk), None)
                        else:
                            meta[str(mk)] = mv
                rank_val = (
                    float(spec["rank"])
                    if "rank" in spec and spec["rank"] is not None
                    else alloc_rank(parent_id)
                )

                target_type = str(spec.get("target_type") or spec.get("type_name") or "TaskItem").strip()
                if target_type in ("Folder", "Project", "Periodic"):
                    wants_periodic = target_type == "Periodic" or bool(spec.get("is_periodic", False))
                    norm_period = normalize_period_spec(spec.get("period")) or None
                    promoted_kwargs: dict[str, Any] = {
                        "parent_id": parent_id,
                        "title": title,
                        "description": description,
                        "is_project": False if wants_periodic else (bool(spec.get("is_project", False)) or target_type == "Project"),
                        "is_periodic": wants_periodic,
                        "period": norm_period or ("1w" if wants_periodic else None),
                        "period_days": spec.get("period_days") if wants_periodic else None,
                        "period_anchor": (spec.get("period_anchor") or spec.get("next_due")) if wants_periodic else None,
                        "period_leeway": normalize_leeway_spec(spec.get("period_leeway")) if wants_periodic else None,
                        "done": bool(spec.get("done", False)) or str(spec.get("status") or "").strip() == "done",
                        "importance": _normalize_importance(spec.get("importance")),
                        "frozen": bool(spec.get("frozen", False)) or ("leeway_until" not in spec and bool(spec.get("frozen_until"))),
                        "leeway_until": None if wants_periodic else (spec.get("leeway_until") if "leeway_until" in spec else spec.get("frozen_until")),
                        "depends_on": list(spec.get("depends_on") or []),
                        "t3_project_id": spec.get("t3_project_id"),
                        "private": existing.private,
                        "archived_at": existing.archived_at,
                        "rank": rank_val,
                        "created_at": existing.created_at,
                        "metadata": _clean_str_metadata(meta),
                    }
                    target_cls: type[TreeNode] = Folder
                else:
                    promoted_kwargs = {
                        "parent_id": parent_id,
                        "title": title,
                        "description": description,
                        "status": str(spec.get("status") or ""),
                        "importance": _normalize_importance(spec.get("importance")),
                        "tomatoes": _clamp_tomatoes(spec.get("tomatoes")),
                        "frozen": bool(spec.get("frozen", False)),
                        "leeway_until": spec.get("leeway_until") if "leeway_until" in spec else spec.get("frozen_until"),
                        "private": existing.private,
                        "archived_at": existing.archived_at,
                        "rank": rank_val,
                        "created_at": existing.created_at,
                        "metadata": _clean_str_metadata(meta),
                    }
                    target_cls = TaskItem

                if spec.get("new_id"):
                    explicit_id = str(spec["new_id"])
                    if explicit_id in delta_data or self.store.find_one(id=explicit_id) is not None:
                        raise ValueError(f"Item id {explicit_id!r} already exists")
                    promoted_kwargs["id"] = explicit_id
                    new_node = target_cls(**promoted_kwargs)
                    delta_data[existing.id] = Change.delete(existing).asdict()
                    deleted_ids.add(existing.id)
                    delta_data[new_node.id] = Change.create(new_node).asdict()
                    created_node_ids.add(new_node.id)
                    created_parents[new_node.id] = parent_id
                else:
                    promoted_kwargs["id"] = existing.id
                    new_node = target_cls(**promoted_kwargs)
                    delta_data[existing.id] = Change.update(existing, new_node).asdict()
                    updated_parents[existing.id] = parent_id
                continue

            if op in ("move", "update"):
                target_id = str(spec.get("id") or "").strip()
                if not target_id:
                    raise ValueError(f"{op} op requires 'id'")
                if target_id in delta_data:
                    raise ValueError(f"Duplicate mutation for entity {target_id!r} in same suggestion")
                existing = self.store.find_one(id=target_id)
                if not isinstance(existing, (TreeNode, Agent)):
                    raise ValueError(f"Entity {target_id!r} not found")

                if op == "move" and not spec.get("parent_id"):
                    raise ValueError("move op requires 'parent_id'")

                new_parent = (
                    str(spec["parent_id"])
                    if spec.get("parent_id") is not None
                    else existing.parent_id
                )
                parent_changed = new_parent != existing.parent_id
                if parent_changed:
                    validate_parent(
                        new_parent,
                        moving_node_id=existing.id if isinstance(existing, TreeNode) else None,
                        for_agent=isinstance(existing, Agent),
                    )

                updates: dict[str, Any] = {}
                if parent_changed:
                    updates["parent_id"] = new_parent
                if "rank" in spec and spec["rank"] is not None:
                    updates["rank"] = float(spec["rank"])
                elif parent_changed:
                    updates["rank"] = (
                        alloc_agent_rank(new_parent)
                        if isinstance(existing, Agent)
                        else alloc_rank(new_parent)
                    )

                if isinstance(existing, Folder):
                    if "title" in spec and spec["title"] is not None:
                        updates["title"] = str(spec["title"])
                    if "description" in spec or "notes" in spec:
                        desc = spec.get("description") if "description" in spec else spec.get("notes")
                        if desc is not None:
                            updates["description"] = str(desc)
                    if "is_project" in spec and spec["is_project"] is not None:
                        updates["is_project"] = bool(spec["is_project"])
                        if updates["is_project"]:
                            updates["is_periodic"] = False
                            updates["period"] = None
                            updates["period_days"] = None
                            updates["period_anchor"] = None
                            updates["period_leeway"] = None
                    if "is_periodic" in spec and spec["is_periodic"] is not None:
                        updates["is_periodic"] = bool(spec["is_periodic"])
                        if updates["is_periodic"]:
                            updates["is_project"] = False
                        else:
                            updates["period"] = None
                            updates["period_days"] = None
                            updates["period_anchor"] = None
                            updates["period_leeway"] = None
                    if "period" in spec:
                        updates["period"] = normalize_period_spec(spec["period"]) or None
                        if updates["period"]:
                            updates["is_periodic"] = True
                            updates["is_project"] = False
                    if "period_days" in spec:
                        updates["period_days"] = spec["period_days"]
                    if "period_anchor" in spec or "next_due" in spec:
                        updates["period_anchor"] = spec.get("period_anchor") if "period_anchor" in spec else spec.get("next_due")
                    if "period_leeway" in spec:
                        updates["period_leeway"] = normalize_leeway_spec(spec["period_leeway"])
                    if "done" in spec and spec["done"] is not None:
                        updates["done"] = bool(spec["done"])
                    elif "status" in spec and spec["status"] is not None:
                        updates["done"] = str(spec["status"]).strip() == "done"
                    if "importance" in spec:
                        updates["importance"] = _normalize_importance(spec["importance"])
                    if "frozen" in spec and spec["frozen"] is not None:
                        updates["frozen"] = bool(spec["frozen"])
                    if "leeway_until" in spec or "frozen_until" in spec:
                        updates["leeway_until"] = spec["leeway_until"] if "leeway_until" in spec else spec["frozen_until"]
                    if "leeway_since" in spec or "frozen_since" in spec:
                        updates["leeway_since"] = spec["leeway_since"] if "leeway_since" in spec else spec["frozen_since"]
                    if "depends_on" in spec and isinstance(spec["depends_on"], list):
                        updates["depends_on"] = [str(d) for d in spec["depends_on"] if str(d).strip()]
                    if "t3_project_id" in spec:
                        updates["t3_project_id"] = spec["t3_project_id"]
                    if "private" in spec and spec["private"] is not None:
                        updates["private"] = bool(spec["private"])
                    if "archived_at" in spec:
                        updates["archived_at"] = spec["archived_at"]
                    if "metadata" in spec and spec["metadata"] is not None:
                        if not isinstance(spec["metadata"], dict):
                            raise ValueError("metadata must be an object")
                        merge = bool(spec.get("merge_metadata", True))
                        meta = dict(existing.metadata) if merge else {}
                        for mk, mv in spec["metadata"].items():
                            if mv is None:
                                meta.pop(str(mk), None)
                            else:
                                meta[str(mk)] = str(mv)
                        updates["metadata"] = meta
                elif isinstance(existing, TaskItem):
                    if "title" in spec and spec["title"] is not None:
                        updates["title"] = str(spec["title"])
                    if "description" in spec or "notes" in spec:
                        desc = spec.get("description") if "description" in spec else spec.get("notes")
                        if desc is not None:
                            updates["description"] = str(desc)
                    for field_name in (
                        "status",
                        "leeway_until",
                        "leeway_since",
                        "human_assignee",
                        "last_assignee_name",
                        "archived_at",
                    ):
                        if field_name in spec:
                            updates[field_name] = spec[field_name]
                    if "leeway_until" not in spec and "frozen_until" in spec:
                        updates["leeway_until"] = spec["frozen_until"]
                    if "leeway_since" not in spec and "frozen_since" in spec:
                        updates["leeway_since"] = spec["frozen_since"]
                    if "importance" in spec:
                        updates["importance"] = _normalize_importance(spec["importance"])
                    if "tomatoes" in spec and spec["tomatoes"] is not None:
                        updates["tomatoes"] = _clamp_tomatoes(spec["tomatoes"])
                    if "frozen" in spec and spec["frozen"] is not None:
                        updates["frozen"] = bool(spec["frozen"])
                    if "private" in spec and spec["private"] is not None:
                        updates["private"] = bool(spec["private"])
                    if "depends_on" in spec and spec["depends_on"] is not None:
                        updates["depends_on"] = list(spec["depends_on"])
                    if "metadata" in spec and spec["metadata"] is not None:
                        if not isinstance(spec["metadata"], dict):
                            raise ValueError("metadata must be an object")
                        merge = bool(spec.get("merge_metadata", True))
                        meta = dict(existing.metadata) if merge else {}
                        for mk, mv in spec["metadata"].items():
                            if mv is None:
                                meta.pop(str(mk), None)
                            else:
                                meta[str(mk)] = str(mv)
                        updates["metadata"] = meta
                elif isinstance(existing, Note):
                    content = dict(existing.content)
                    content_changed = False
                    if "text" in spec or "title" in spec:
                        raw_text = spec.get("text") if "text" in spec else spec.get("title")
                        if raw_text is not None:
                            s = str(raw_text).strip()
                            if s:
                                content["text"] = s
                            else:
                                content.pop("text", None)
                            content_changed = True
                    if "url" in spec or "uri" in spec:
                        raw_url = spec.get("url") if "url" in spec else spec.get("uri")
                        if raw_url is not None:
                            s = str(raw_url).strip()
                            if s:
                                content["url"] = normalize_resource_uri(
                                    s, local_environment_id=local_environment_id
                                )
                            else:
                                content.pop("url", None)
                            content_changed = True
                    if content_changed:
                        updates["content"] = content
                    if "metadata" in spec and spec["metadata"] is not None:
                        if not isinstance(spec["metadata"], dict):
                            raise ValueError("metadata must be an object")
                        merge = bool(spec.get("merge_metadata", True))
                        meta = dict(existing.metadata) if merge else {}
                        for mk, mv in spec["metadata"].items():
                            if mv is None:
                                meta.pop(str(mk), None)
                            else:
                                meta[str(mk)] = mv
                        updates["metadata"] = meta
                    if "style" in spec and spec["style"] is not None:
                        if not isinstance(spec["style"], dict):
                            raise ValueError("style must be an object")
                        updates["style"] = dict(spec["style"])
                    if updates:
                        updates["modified_at"] = _now_iso()
                else:
                    assert isinstance(existing, Agent)
                    if "name" in spec and spec["name"] is not None:
                        updates["name"] = str(spec["name"])
                    if "pending_dispatch" in spec and spec["pending_dispatch"] is not None:
                        updates["pending_dispatch"] = bool(spec["pending_dispatch"])

                new_entity = attrs.evolve(existing, **updates)
                change = Change.update(existing, new_entity)
                if not change.reverse_component and not change.forward_component:
                    raise ValueError(f"No fields changed for {target_id!r}")
                delta_data[existing.id] = change.asdict()
                if isinstance(existing, TreeNode):
                    updated_parents[existing.id] = new_entity.parent_id
                elif isinstance(existing, Agent):
                    updated_agent_parents[existing.id] = new_entity.parent_id
                    if parent_changed:
                        target_parent_ent = self.store.find_one(id=new_parent)
                        if isinstance(target_parent_ent, TaskItem):
                            if target_parent_ent.human_assignee and target_parent_ent.id not in delta_data:
                                delta_data[target_parent_ent.id] = Change.update(
                                    target_parent_ent,
                                    attrs.evolve(target_parent_ent, human_assignee=None),
                                ).asdict()
                            displace_parent = (
                                self.find_enclosing_folder_id(
                                    target_parent_ent.parent_id, exclude_ids=deleted_ids
                                )
                                or BUFFER_ROOT_ID
                            )
                            for other in self.store.find(type=Agent, parent_id=target_parent_ent.id):
                                if not isinstance(other, Agent) or other.id == existing.id:
                                    continue
                                eff_parent = updated_agent_parents.get(other.id, other.parent_id)
                                if eff_parent != target_parent_ent.id:
                                    continue
                                displaced = attrs.evolve(
                                    other,
                                    parent_id=displace_parent,
                                    pending_dispatch=False,
                                    rank=alloc_agent_rank(displace_parent),
                                )
                                delta_data[other.id] = Change.update(other, displaced).asdict()
                                updated_agent_parents[other.id] = displace_parent
                continue

            if op == "delete":
                target_id = str(spec.get("id") or "").strip()
                if not target_id:
                    raise ValueError("delete op requires 'id'")
                if target_id in deleted_ids:
                    continue
                if target_id in delta_data:
                    raise ValueError(f"Entity {target_id!r} was already mutated in this suggestion")
                existing = self.store.find_one(id=target_id)
                if not isinstance(existing, TreeNode):
                    raise ValueError(f"TreeNode {target_id!r} not found")

                queue: list[TreeNode] = [existing]
                seen_nodes: set[str] = {existing.id}
                to_delete: list[TreeNode] = []
                while queue:
                    cur_node = queue.pop(0)
                    to_delete.append(cur_node)
                    for child in self.store.find(type=TreeNode, parent_id=cur_node.id):
                        if not isinstance(child, TreeNode) or child.id in seen_nodes:
                            continue
                        if child.id in updated_parents and updated_parents[child.id] != cur_node.id:
                            continue
                        seen_nodes.add(child.id)
                        queue.append(child)

                subtree_ids = {n.id for n in to_delete}
                rescue_parent = (
                    self.find_enclosing_folder_id(
                        existing.parent_id, exclude_ids=deleted_ids | subtree_ids
                    )
                    or BUFFER_ROOT_ID
                )
                # Rescue both agents currently under the subtree AND agents moved/rescued into it earlier in this batch
                agents_to_rescue: list[Agent] = []
                seen_rescue_agents: set[str] = set()
                for node in to_delete:
                    for agent in self.store.find(type=Agent, parent_id=node.id):
                        if not isinstance(agent, Agent) or agent.id in seen_rescue_agents:
                            continue
                        eff_parent = updated_agent_parents.get(agent.id, agent.parent_id)
                        if eff_parent in subtree_ids:
                            seen_rescue_agents.add(agent.id)
                            agents_to_rescue.append(agent)
                for aid, eff_parent in list(updated_agent_parents.items()):
                    if eff_parent in subtree_ids and aid not in seen_rescue_agents:
                        orig_agent = self.store.find_one(id=aid)
                        if isinstance(orig_agent, Agent):
                            seen_rescue_agents.add(aid)
                            agents_to_rescue.append(orig_agent)

                for agent in agents_to_rescue:
                    rescued = attrs.evolve(
                        agent,
                        parent_id=rescue_parent,
                        pending_dispatch=False,
                        rank=alloc_agent_rank(rescue_parent),
                    )
                    change = Change.update(agent, rescued)
                    if change.reverse_component or change.forward_component:
                        delta_data[agent.id] = change.asdict()
                    else:
                        delta_data.pop(agent.id, None)
                    updated_agent_parents[agent.id] = rescue_parent

                for ent in to_delete:
                    if ent.id in deleted_ids or ent.id in delta_data:
                        continue
                    delta_data[ent.id] = Change.delete(ent).asdict()
                    deleted_ids.add(ent.id)
                continue

            raise ValueError(
                f"Unsupported tree_ops op {op!r}; expected create, add_note, attach_note, promote, move, update, or delete"
            )

        if not delta_data:
            raise ValueError("tree_items/tree_ops produced an empty delta")
        return delta_data

    def _resolve_suggestion_delta(
        self,
        delta: dict[str, Any] | None,
        tree_items: list[dict[str, Any]] | None,
        tree_ops: list[dict[str, Any]] | None,
        *,
        local_environment_id: str | None = None,
    ) -> dict[str, Any]:
        if delta is not None:
            if not isinstance(delta, dict) or not delta:
                raise ValueError("Suggestion 'delta' must be a non-empty SivKit DeltaData object")
            return delta
        if tree_items or tree_ops:
            return self.build_tree_entity_delta(
                tree_items=tree_items,
                tree_ops=tree_ops,
                local_environment_id=local_environment_id,
            )
        raise ValueError("Suggestion requires 'delta', 'tree_ops', or 'tree_items'")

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
            )
            changes.append(Change.create(agent))
        else:
            updates: dict[str, Any] = {}
            if existing.parent_id != target_parent_id:
                updates["parent_id"] = target_parent_id
                updates["rank"] = next_rank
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
                or UNPLACED_AGENTS_ROOT_ID
            )
            dest_rank = self.next_agent_rank(dest_parent, prepend=True)
            for agent in list(self.store.find(type=Agent, parent_id=target.id)):
                if not isinstance(agent, Agent):
                    continue
                changes.append(
                    Change.update(
                        agent,
                        attrs.evolve(
                            agent,
                            parent_id=dest_parent,
                            pending_dispatch=False,
                            rank=dest_rank,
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
        changes: list[Change] = []
        removed_node_ids: set[str] = set()
        if replace:
            for existing in list(self.store.find(type=Folder)):
                changes.append(Change.delete(existing))
                removed_node_ids.add(existing.id)
            for existing in list(self.store.find(type=TaskItem)):
                changes.append(Change.delete(existing))
                removed_node_ids.add(existing.id)

        imported_nodes: list[TreeNode] = []
        imported_notes: list[Note] = []
        now = _now_iso()

        def walk_nodes(items: list[dict[str, Any]], parent_id: str) -> None:
            for idx, raw in enumerate(items, start=1):
                item_id = raw.get("id")
                raw_meta = dict(raw.get("meta") or raw.get("metadata") or {})
                raw_period = raw.get("period") or str(raw_meta.pop("period", "") or "").strip() or None
                raw_period_days = raw.get("period_days") or str(raw_meta.pop("period-days", "") or "").strip() or None
                raw_period_anchor = (
                    raw.get("period_anchor")
                    or raw.get("next_due")
                    or str(raw_meta.pop("next-due", "") or "").strip()
                    or None
                )
                raw_meta.pop("last-done", None)
                wants_periodic = (
                    raw.get("type_name") == "Periodic"
                    or str(raw_meta.get("kind") or "").lower() == "periodic"
                    or bool(raw.get("is_periodic", False))
                    or bool(normalize_period_spec(raw_period))
                )
                is_folder = (
                    raw.get("type_name") in ("Folder", "Project", "Periodic")
                    or str(raw_meta.get("kind") or "").lower() in ("folder", "project", "periodic")
                    or str(raw_meta.get("container") or "").lower() == "true"
                    or wants_periodic
                )
                raw_meta.pop("kind", None)
                raw_meta.pop("container", None)
                desc = str(raw.get("description") if "description" in raw else raw.get("notes") or "")
                private = bool(raw.get("private", False)) or str(raw_meta.pop("private", "")).strip().lower() == "true"
                archived_raw = raw_meta.pop("archived", None)
                archived_at = (
                    raw.get("archived_at")
                    or str(raw_meta.pop("archived-at", "") or "").strip()
                    or (now if (archived_raw is True or str(archived_raw).strip().lower() == "true") else None)
                )
                entity: TreeNode
                if is_folder:
                    raw_status = str(raw.get("status") if "status" in raw else raw_meta.pop("status", "") or "").strip()
                    done = bool(raw.get("done", False)) or raw_status == "done"
                    raw_imp = raw.get("importance") if "importance" in raw else raw_meta.pop("importance", None)
                    importance = _normalize_importance(raw_imp)
                    leeway_until = (
                        raw.get("leeway_until")
                        or raw.get("frozen_until")
                        or str(raw_meta.pop("frozen-until", "") or "").strip()
                        or None
                    )
                    leeway_since = (
                        raw.get("leeway_since")
                        or raw.get("frozen_since")
                        or str(raw_meta.pop("frozen-since", "") or "").strip()
                        or None
                    )
                    raw_frozen = raw.get("frozen") if "frozen" in raw else raw_meta.pop("frozen", False)
                    frozen = raw_frozen is True or str(raw_frozen).strip().lower() == "true"
                    raw_deps = raw.get("depends_on") if "depends_on" in raw else raw_meta.pop("depends-on", None)
                    if isinstance(raw_deps, list):
                        depends_on = [str(d).strip() for d in raw_deps if str(d).strip()]
                    elif isinstance(raw_deps, str):
                        depends_on = [d.strip() for d in raw_deps.split(",") if d.strip()]
                    else:
                        depends_on = []
                    norm_period = normalize_period_spec(raw_period) or None
                    raw_period_leeway = (
                        raw.get("period_leeway")
                        or str(raw_meta.pop("period-leeway", "") or "").strip()
                        or None
                    )
                    f_kwargs: dict[str, Any] = {
                        "parent_id": parent_id,
                        "title": str(raw.get("title", "")),
                        "description": desc,
                        "is_project": False if wants_periodic else (bool(raw.get("is_project", False)) or raw.get("type_name") == "Project"),
                        "is_periodic": wants_periodic,
                        "period": norm_period or ("1w" if wants_periodic else None),
                        "period_days": raw_period_days if wants_periodic else None,
                        "period_anchor": raw_period_anchor if wants_periodic else None,
                        "period_leeway": normalize_leeway_spec(raw_period_leeway) if wants_periodic else None,
                        "done": done,
                        "importance": importance,
                        "frozen": frozen,
                        "leeway_until": None if wants_periodic else leeway_until,
                        "leeway_since": None if wants_periodic else leeway_since,
                        "depends_on": depends_on,
                        "t3_project_id": raw.get("t3_project_id") or raw_meta.pop("t3-project-id", None),
                        "private": private,
                        "archived_at": archived_at,
                        "rank": float(idx),
                        "metadata": _clean_str_metadata(raw_meta),
                    }
                    if item_id:
                        f_kwargs["id"] = str(item_id)
                    entity = Folder(**f_kwargs)
                else:
                    status = str(raw.get("status") if "status" in raw else raw_meta.pop("status", "") or "").strip()
                    if status == "testing-needed":
                        status = "qa-needed"
                    if status not in ("", "ready", "in-progress", "review-needed", "qa-needed", "done", "rejected"):
                        status = ""
                    raw_imp = raw.get("importance") if "importance" in raw else raw_meta.pop("importance", None)
                    importance = _normalize_importance(raw_imp)
                    leeway_until = (
                        raw.get("leeway_until")
                        or raw.get("frozen_until")
                        or str(raw_meta.pop("frozen-until", "") or "").strip()
                        or None
                    )
                    leeway_since = (
                        raw.get("leeway_since")
                        or raw.get("frozen_since")
                        or str(raw_meta.pop("frozen-since", "") or "").strip()
                        or None
                    )
                    raw_frozen = raw.get("frozen") if "frozen" in raw else raw_meta.pop("frozen", False)
                    frozen = raw_frozen is True or str(raw_frozen).strip().lower() == "true"
                    raw_deps = raw.get("depends_on") if "depends_on" in raw else raw_meta.pop("depends-on", None)
                    if isinstance(raw_deps, list):
                        depends_on = [str(d).strip() for d in raw_deps if str(d).strip()]
                    elif isinstance(raw_deps, str):
                        depends_on = [d.strip() for d in raw_deps.split(",") if d.strip()]
                    else:
                        depends_on = []
                    raw_assignee = str(raw_meta.pop("assignee", "") or "").strip()
                    raw_meta.pop("assignee-title", None)
                    raw_meta.pop("assignee-pending", None)
                    human_assignee = raw.get("human_assignee") or ("user:me" if raw_assignee.lower() == "user:me" else None)

                    raw_tomatoes = raw.get("tomatoes") if "tomatoes" in raw else raw_meta.pop("tomatoes", 0)
                    tomatoes = _clamp_tomatoes(raw_tomatoes)

                    t_kwargs: dict[str, Any] = {
                        "parent_id": parent_id,
                        "title": str(raw.get("title", "")),
                        "description": desc,
                        "status": status,
                        "importance": importance,
                        "tomatoes": tomatoes,
                        "frozen": frozen,
                        "leeway_until": leeway_until,
                        "leeway_since": leeway_since,
                        "depends_on": depends_on,
                        "human_assignee": human_assignee,
                        "private": private,
                        "archived_at": archived_at,
                        "rank": float(idx),
                        "metadata": _clean_str_metadata(raw_meta),
                    }
                    if item_id:
                        t_kwargs["id"] = str(item_id)
                    entity = TaskItem(**t_kwargs)
                imported_nodes.append(entity)
                children = raw.get("children") or []
                if isinstance(children, list) and children:
                    walk_nodes(children, entity.id)

        walk_nodes(payload.get("nodes") or [], TREE_ROOT_ID)
        for idx, raw in enumerate(payload.get("buffer") or [], start=1):
            text = str(raw.get("text") or raw.get("title") or "").strip()
            extra = str(raw.get("notes") or raw.get("description") or "").strip()
            full_text = f"{text}\n\n{extra}" if (text and extra) else (text or extra)
            url = str(raw.get("url") or raw.get("uri") or "").strip()
            content: dict[str, Any] = {}
            if full_text:
                content["text"] = full_text
            if url:
                content["url"] = url
            kwargs: dict[str, Any] = {
                "parent_id": BUFFER_ROOT_ID,
                "content": content,
                "style": dict(raw.get("style") or {}),
                "metadata": dict(raw.get("meta") or raw.get("metadata") or {}),
                "rank": float(idx),
                "created_at": now,
                "modified_at": now,
            }
            if raw.get("id"):
                kwargs["id"] = str(raw["id"])
            imported_notes.append(Note(**kwargs))

        if replace:
            surviving_node_ids = {entity.id for entity in imported_nodes}
            for note in list(self.store.find(type=Note)):
                if isinstance(note, Note) and note.parent_id not in (
                    TREE_ROOT_ID,
                    *surviving_node_ids,
                ):
                    changes.append(Change.delete(note))
            # Rescue any Agent whose parent was removed to BUFFER_ROOT_ID
            rescue_rank = self.next_agent_rank(BUFFER_ROOT_ID, prepend=True)
            for agent in list(self.store.find(type=Agent)):
                if (
                    isinstance(agent, Agent)
                    and agent.parent_id in removed_node_ids
                    and agent.parent_id not in surviving_node_ids
                ):
                    changes.append(
                        Change.update(
                            agent,
                            attrs.evolve(
                                agent,
                                parent_id=BUFFER_ROOT_ID,
                                pending_dispatch=False,
                                rank=rescue_rank,
                            ),
                        )
                    )
                    rescue_rank /= 2.0

        for entity in imported_nodes:
            changes.append(Change.create(entity))
        for note in imported_notes:
            changes.append(Change.create(note))
        if changes:
            self.store.apply_delta(Delta.from_changes(changes))
        return len(imported_nodes) + len(imported_notes)
