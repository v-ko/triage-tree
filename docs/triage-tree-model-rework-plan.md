# TriageTree Domain Model Rework Plan

**Issue:** `2f87c5f9` — *Rework domain model (TreeNode, Project, Note-first issues, Agent/T3Thread entities + service sync)*

## Goals

1. **Clean, semantic SivKit entity hierarchy** — stop overloading `TaskItem` + flat string `metadata` for projects, notes, and agent assignments.
2. **Note-first creation** — quick ideas in both the Buffer and the Tree start as lightweight `Note` entities and only promote to `TaskItem` (issue) when issue semantics are added, keeping future external issue-tracker integrations (GitHub/Linear/Jira) clean.
3. **Projects as multi-agent lobbies** — a distinct `Project` entity holds `0..N` idle/parked agents; archiving or deleting an issue returns its agent to the enclosing Project's lobby (or Buffer if none).
4. **SivKit-native Agent / T3 integration** — replace the ephemeral `/ws/t3/state` cache with persistent `T3Thread(Agent)` entities living in the SivKit store, synchronized via `@action(..., issuer="service")` actions (matching `sivkit/README.md` and `vii-assistant/assistant/actions/agents.py`).
5. **No backwards-compatibility baggage** — clean schema-on-write top-level fields (strict Python ↔ TypeScript parity, `null` for unset) with a one-shot SQLite startup migration.

---

## Target Entity Model

```mermaid
classDiagram
    class Entity {
        <<sivkit>>
        +string id
        +string parent_id
    }

    class TreeNode {
        <<abstract base>>
        +float rank
        +string created_at
    }

    class Project {
        +string title
        +string description
        +string|null t3_project_id
        +bool private
        +string|null archived_at
        +dict metadata
    }

    class TaskItem {
        +string title
        +string description
        +string status  "''|ready|in-progress|done|rejected"
        +float importance
        +bool frozen
        +string|null frozen_until
        +string|null frozen_since
        +string|null period
        +string|null period_days
        +string|null next_due
        +string|null last_done
        +list~string~ depends_on
        +string|null human_assignee
        +string|null last_assignee_name
        +bool private
        +string|null archived_at
        +dict|null external_ref
        +dict metadata
    }

    class Note {
        +dict content  "text?, url?"
        +dict style  "color_role?, background_color_role?"
        +dict metadata
        +string modified_at
    }

    class Agent {
        <<abstract base>>
        +string name
        +string display_state  "regular|done|frozen|settled|running|waiting|error"
        +bool pending_dispatch
        +float rank
        +dict metadata
        +string created_at
    }

    class T3Thread {
        +string id  "== T3 thread_id (persistent)"
        +string environment_id
        +string|null t3_project_id
        +string raw_status
        +bool settled
        +bool unread
        +bool archived
        +bool is_subagent
        +bool is_running
        +string|null snoozed_until
        +dict|null pending_request
        +string updated_at
    }

    class Suggestion {
        +string delta_json
        +string note
        +float rank
        +string created_at
    }

    Entity <|-- TreeNode
    Entity <|-- Agent
    Entity <|-- Suggestion
    TreeNode <|-- Project
    TreeNode <|-- TaskItem
    TreeNode <|-- Note
    Agent <|-- T3Thread

    Project "0..1" <-- "*" Project : parent_id
    Project "0..1" <-- "*" TaskItem : parent_id
    Project "0..1" <-- "*" Note : parent_id
    Project "0..1" <-- "*" Agent : parent_id (lobby, 0..N)
    TaskItem "0..1" <-- "0..1" Agent : parent_id (active assignment)
    TaskItem "0..1" <-- "*" TaskItem : parent_id
    TaskItem "0..1" <-- "*" Note : parent_id
```

---

## Key Architectural Decisions

### 1. `TreeNode` as a minimal non-registered base class
- Holds only `(rank, created_at)` + shared sibling ordering helpers (`sort_by_rank`, `get_new_rank_at`).
- Tree folding (`collapsedIds`) stays in local UI state (`UiStatePersistence`), so `Note` in Buffer/Suggestions never carries meaningless tree-UI fields while still getting uniform sibling ranking.
- `Project`, `TaskItem`, and `Note` all inherit `TreeNode`, so tree traversal, drag/drop, and sibling ordering treat them uniformly.

### 2. Note-first creation & auto-promotion to `TaskItem`
- Creating a quick item in Buffer, Tree, or Suggestions creates a `Note` (`content.text` + optional `content.url`), staying close to Pamet's `Note` shape (`content`, `style`, `metadata`) without taking a dependency on Pamet's 2D canvas `geometry`.
- In the Tree, a `Note` renders with the same row UI (first line as title, rest as body in `DetailPane`, untriaged yellow dot, nesting, drag/drop).
- Applying any issue capability (status `ready`/`done`/`rejected`, freeze, importance, periodic schedule, dependency, agent assignment, or explicit "Convert to Issue") runs an atomic **`Change.update` keeping the exact same `id`**: SivKit's `change_from` / `transformed_entity` diffs `type_name` and removes old-type fields while adding new-type fields (so children's `parent_id`, `depends_on`, `Agent.parent_id`, selection, and undo all stay intact with zero reference rewriting!). `mainProjection` simply evicts the old view-state map entry when an entity's class changes.
- External issue-tracker adapters (future GitHub/Linear/Jira sync) only sync `TaskItem`s (via `external_ref`), so rough `Note` thoughts never spam external trackers.

### 3. `Agent` base + `T3Thread` in the SivKit store via Service Actions
- `Agent` placement is purely `agent.parent_id`:
  - `UNPLACED_ROOT_ID` (`"__unplaced_agents__"`): live on T3 server, not yet pulled into TriageTree (replaces `unattachedT3Threads`).
  - `BUFFER_ROOT_ID` (`"__buffer_root__"`): sitting in Buffer (global lobby).
  - `<project.id>`: parked in that Project's lobby (`0..N` agents per Project).
  - `<task_item.id>`: actively assigned to that Issue (`0..1` agent per Issue).
- Because `parent_id` is single-valued, an agent can never be in two places at once.
- **Persistent IDs:** `T3Thread.id` is the T3 `thread_id`; `t3-thread://v2/<env>/<id>` and `t3code://threads/<env>/<id>` are computed properties.
- **Service-action sync (`issuer="service"`):**
  - `T3SyncAdapter` listens to T3 Code's shell snapshot/events and calls `sync_t3_threads`, `upsert_t3_thread`, and `remove_t3_thread` (`@action(..., issuer="service")`).
  - Updates preserve TriageTree-owned fields (`parent_id`, `rank`, `pending_dispatch`, `metadata`) while refreshing T3-owned runtime fields (`name`, `display_state`, `settled`, `snoozed_until`, `pending_request`, etc.).
  - Unplaced `is_subagent`, `archived`, and already-`settled` threads are skipped during sync so SQLite stays lean; any thread already placed in Buffer/Project/Issue stays synced.
  - Eliminates the separate `/ws/t3/state` WebSocket — agent state flows straight through SivKit's existing `StarletteSyncEndpoint` + `mainProjection`.
- **Archive / Delete / Displacement lifecycle:**
  - Archiving an issue records `last_assignee_name` on the `TaskItem` for history and moves its `Agent.parent_id` to the nearest non-archived ancestor `Project` (or `BUFFER_ROOT_ID`).
  - Deleting an issue/subtree rescues all contained `Agent`s to the nearest surviving ancestor `Project` (or `BUFFER_ROOT_ID`).
  - Dropping Agent B onto an issue held by Agent A moves Agent A back to the enclosing Project lobby (or Buffer).
- **Human self-assignment (`user:me`):** Stays on `TaskItem.human_assignee` since a human can concurrently own multiple issues and does not occupy a single-parent lobby slot.

### 4. Compatibility with future issue-tracker & `vii-assistant` integrations
- **External trackers (GitHub / Linear / Jira):** `Project` maps cleanly to Tracker Project/Repo; `TaskItem` maps 1:1 to Issue with typed `title`, `description`, `status`, `depends_on`, and `external_ref`; `Note` stays local until promoted.
- **`vii-assistant` merge:** `T3Thread` joins cleanly with `vii`'s `AgentSession` by thread ID (`t3:<thread_id>`), and adding `ViiAgent(Agent)` or `AhpAgent(Agent)` later slots right under the `Agent` base class.

---

## Phases of Implementation

### Phase 1 — Entity Models (`TreeNode`, `Project`, `TaskItem`, `Note`, `Agent`, `T3Thread`) & SQLite Migration
- Add Python models in `server/triage_tree_server/model/` (`tree_node.py`, `project.py`, `task_item.py`, `note.py`, `agent.py`) and matching TypeScript models in `web-app/src/model/` with strict schema-on-write top-level fields.
- Add startup SQLite migration in `sqlite_persistence.py` converting legacy `TaskItem(kind=project)` → `Project`, stringly-typed `TaskItem.metadata` → typed `TaskItem` fields, and T3 `Note`s / active `metadata.assignee` → `T3Thread` entities.
- Update `StorageService` CRUD helpers and backend persistence/migration tests.

### Phase 2 — `T3SyncAdapter` Service Actions & Removal of `/ws/t3/state`
- Add `server/triage_tree_server/actions/agents.py` (`sync_t3_threads`, `upsert_t3_thread`, `remove_t3_thread` with `issuer="service"`).
- Refactor `T3BridgeService` to update `StorageService.store` through those service actions instead of broadcasting a parallel `/ws/t3/state` WebSocket.
- Update `/api/items/{id}/assign`, `/api/items/{id}/assign-new-agent`, `/api/t3/threads/{id}/rename`, and MCP tools to operate on `T3Thread` entities; update backend tests.

### Phase 3 — Project Lobbies, Unified `Agent` Placement & Store-Driven Agent UI
- Project `Project`, `TaskItem`, `Note`, and `T3Thread` in `projector.ts` and `AppViewState.ts` (removing `T3Service`'s separate state WebSocket and `t3ThreadsById`).
- Implement unified `moveAgent` / `rescueAgentsToLobby` actions for Buffer ↔ Project lobby (`0..N` inline pills on Project rows) ↔ Issue (`0..1`), plus archive/delete rescue and `+N` pull into bound Project lobbies.
- Update `TreeRow`, `DetailPane`, `BufferPane`, `ChatPane`, `ArchiveSection`, `AssignNewAgentMenu`, and `AgentDispatchButton`.

### Phase 4 — Note-First Tree Creation & Auto-Promotion (`Note` → `TaskItem`)
- Switch tree creation (`Enter`, `Tab`, inline `+ Add…`) to create `Note(TreeNode)` by default and render tree `Note`s seamlessly alongside `TaskItem`s in `TreePane` and `DetailPane`.
- Add atomic same-ID `promoteNoteToTaskItem` / `convertNodeKind` actions (`store.updateOne(converted)` via `Change.update`) triggered automatically whenever any issue attribute (status, freeze, importance, period, dependency, agent) is applied to a `Note`, preserving `id`, children, dependencies, and undo seamlessly.
- Update `Suggestion` inspection (`Suggestion.ts`, `SuggestionViews.tsx`) and MCP `tree_ops` for `Project`, `Note`, `TaskItem`, and `T3Thread`.
