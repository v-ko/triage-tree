# Project Worktree Lock & Next-Action Queue Plan

**Issue:** `6o107z7v` — *Agent+issue status and worktree association can give project-work-lock*

---

## Goals

1. **Deterministic in-app worktree lock per `Project`** — ensure sequential implementation work on each git worktree without OS/git-level locking, solely to govern TriageTree's next-action dispatch and queuing.
2. **Strict separation from the exportable issue model** — keep `TaskItem`, `Folder`, and `Note` completely free of local worktree, lock, and queue fields so the issue tree stays cleanly exportable to external trackers (GitHub / Linear / Jira).
3. **Issue-owned worktree claims with T3 awareness** — every issue under a `Project` (`Folder.is_project = true`) defaults to that project's primary checked-out worktree, can optionally target another worktree (discovered from git/T3 or newly created from TriageTree), and holds the lock across `in-progress`, `review-needed`, and `testing-needed` until released.
4. **Automatic Next-Action Queue** — when a worktree is locked, lock-respecting next-action buttons switch to **`Queue <Action>`**; when the active issue finishes (`done`, `rejected`, `frozen`, or archived/deleted), the backend automatically dispatches the `#1` queued action.
5. **Clear visual state** — `Project` rows show their worktree/branch badge(s), and an SVG arced line links each locked worktree badge to its active issue row.

---

## Domain Model (Local Execution State Only)

`TaskItem`, `Folder`, and `Note` are **not modified**. All local workspace, worktree, lock, and queue state lives in dedicated SivKit entities (same separation as `T3Thread` and `KanbanCard`), plus two read-only T3 runtime fields on `T3Thread`:

```mermaid
classDiagram
    class Folder {
        <<issue model - unchanged>>
        +string id
        +bool is_project
        +string|null t3_project_id
    }

    class TaskItem {
        <<issue model - unchanged>>
        +string id
        +string status
        +bool frozen
        +string|null archived_at
    }

    class T3Thread {
        <<local runtime - +2 read-only T3 fields>>
        +string id
        +string parent_id
        +string|null worktree_path
        +string|null branch
    }

    class ProjectWorkspace {
        <<local entity>>
        +string id  "ws:<project_id>"
        +string parent_id  "project_id"
        +string|null repo_path
        +string|null worktrees_base_dir
    }

    class WorktreeSlot {
        <<local entity>>
        +string id  "wt:<project_id>:primary | wt:<uuid>"
        +string parent_id  "project_id"
        +bool is_primary
        +string|null worktree_path
        +string|null branch
        +string|null active_issue_id
        +string|null locked_at
        +float rank
        +string created_at
    }

    class IssueWorktreeBinding {
        <<local entity - only when non-primary>>
        +string id  "iwb:<issue_id>"
        +string parent_id  "worktree_slot_id"
        +string issue_id
    }

    class QueuedAction {
        <<local entity>>
        +string id
        +string parent_id  "worktree_slot_id"
        +string issue_id
        +string action_kind  "implement|continue|test"
        +string|null agent_id
        +float rank
        +string queued_at
    }

    Folder "1" <-- "0..1" ProjectWorkspace : parent_id
    Folder "1" <-- "0..*" WorktreeSlot : parent_id
    WorktreeSlot "1" <-- "0..*" IssueWorktreeBinding : parent_id
    WorktreeSlot "1" <-- "0..*" QueuedAction : parent_id
    WorktreeSlot "0..1" --> "0..1" TaskItem : active_issue_id
```

### Why this split works cleanly
- **Zero clutter for the default case:** Issues without an `IssueWorktreeBinding` implicitly target their enclosing `Project`'s primary `WorktreeSlot` (`is_primary = true`). No extra DB rows are created when creating normal issues.
- **Strict `Project` scope:** Only `Folder`s with `is_project = true` own `WorktreeSlot`s. Personal/misc folders without `is_project` never lock or queue.
- **Multi-repo `misli` support:** Because your local T3 workspace (`misli`) is an umbrella over 27 tracked git repos, `ProjectWorkspace.repo_path` binds a TriageTree `Project` to its specific git repo (selectable from T3's `tracked_folders` or a path). If `repo_path` is unset, the project still gets a virtual primary `WorktreeSlot` (`main`) plus any T3 thread worktrees, so locking & queuing work immediately with zero setup.
- **Survives agent swaps:** Locking lives on `WorktreeSlot.active_issue_id`, not on the agent. Swapping an implementer agent for a reviewer/tester or fresh continuation agent keeps the lock intact and lets TriageTree spawn the new agent in the exact same worktree.
- **Agent physical worktree guardrail:** `T3Thread` syncs read-only `worktree_path` and `branch` from T3 Code. If an issue targets worktree **A** while its assigned T3 agent physically lives in worktree **B**, TriageTree flags the mismatch instead of silently running in the wrong checkout.

---

## Deterministic Policy

### 1. Action Classification
| Issue state | Next action | Respects lock? | Behavior when worktree is locked by another issue |
|---|---|---|---|
| `Ready` | **Implement** | **Yes** | Button shows **`Queue Implement`**; clicking enqueues instead of dispatching |
| `In progress` | **Continue** | **Yes** | Button shows **`Queue Continue`**; clicking enqueues |
| `Testing needed` | **Test** | **Yes** | Button shows **`Queue Test`**; clicking enqueues |
| `Draft ("")` | **Assess** | No | Stays immediate; appends read-only lock notice to prompt |
| `Frozen / Rejected` | **Plan** | No | Stays immediate; appends read-only lock notice to prompt |
| `Review needed` | **Review** | No | Stays immediate; appends read-only lock notice to prompt |

- **Self-lock exception:** On the issue currently holding `slot.active_issue_id`, `Continue`, `Test`, and `Review` always run immediately (never self-queued, and no read-only warning).
- **Read-only lock notice (only when locked by another issue):** When dispatching `Assess`, `Plan`, or `Review` on an issue whose target worktree is locked by a *different* issue, the prompt appends:
  > `Note: This worktree is currently locked by another in-progress issue ("<active_issue_title>"). Please do not modify repository files or git state while working on this.`
- **Manual escape hatch:** `Shift+click` (or context menu **"Dispatch now (ignore lock)"**) forces immediate dispatch without queuing.
- **Attached docs in dispatch prompt:** Include any attached local documentation/plan file paths (issue `Note` attachments) in the dispatched prompt.

### 2. Lock Claim, Release & Queue Drain
- **Claiming:**
  - Dispatching `Implement`, `Continue`, or `Test` on an unlocked `WorktreeSlot` atomically sets `slot.active_issue_id = issue.id` and `slot.locked_at = now`. On `Implement`, if `issue.status == "ready"`, it also transitions `issue.status = "in-progress"`.
  - Manually changing an issue's status to `in-progress` while its target worktree is free also claims `slot.active_issue_id = issue.id` (never steals an existing lock).
- **Holding:**
  - The lock remains held across `in-progress`, `review-needed`, and `testing-needed`.
- **Releasing:**
  - A backend store watcher (`WorktreeLockService`, using `@action(..., issuer="service")`) releases `slot.active_issue_id` **only** when the active issue transitions to:
    - `status` in `("done", "rejected")`, **or**
    - `frozen == True`, **or**
    - `archived_at` is set, deleted, or reparented outside the `Project`, **or**
    - explicit manual unlock from the worktree badge popover.
- **Auto-draining the queue:**
  - Runs on the **Python backend** (single authority, protected by a per-slot `asyncio.Lock`) so multi-tab sessions never double-dispatch and draining works even if the browser tab closes.
  - On lock release:
    1. Prune any stale `QueuedAction` entries (issue deleted, closed, frozen, archived, or moved out of the project/worktree).
    2. Pop the lowest-`rank` `QueuedAction` for that `WorktreeSlot`.
    3. Verify T3 is connected and the issue has a local `T3Thread` agent whose physical worktree matches (if T3 is offline, keep queued and retry on reconnect; if the agent is missing or mismatched, pause that slot's drain and emit a clear error state rather than silently dropping the entry).
    4. Atomically claim `slot.active_issue_id = entry.issue_id`, flip `ready → in-progress` for `implement`, delete the `QueuedAction`, clear `agent.pending_dispatch`, and send the formatted prompt via `T3BridgeService.send_prompt`.
  - Both immediate user clicks and backend auto-drain go through the same backend dispatch service (`POST /api/items/{id}/dispatch`), so prompt formatting and lock rules live in one place.

---

## Worktree Discovery & Creation

- **Discovery (`WorktreeService`):**
  - When `ProjectWorkspace.repo_path` is set, runs `git -C <repo_path> worktree list --porcelain` (async, read-only) on startup, on manual refresh, and when T3 threads update.
  - Reconciles `WorktreeSlot` entities via service actions: primary worktree gets the live checked-out branch name (e.g. `prototype`, `main`); linked git worktrees appear as additional slots.
  - Also reflects any `T3Thread.worktree_path` attached to issues/lobbies under the `Project`, even if `repo_path` is unset.
- **Creation (`POST /api/projects/{project_id}/worktrees`):**
  - Available from the Project row's worktree popover (`+ New worktree`) or an issue's worktree selector when `repo_path` is bound.
  - Validates branch name with `git check-ref-format --branch`, computes a safe worktree path under `worktrees_base_dir` (defaulting to `<repo_parent>/.worktrees/<repo_name>/<branch_slug>`), runs `git -C <repo_path> worktree add -b <branch> <path> [base_ref]` using `create_subprocess_exec`, and inserts the new `WorktreeSlot`.
  - Optionally binds the new `WorktreeSlot` to the current issue immediately; spawning a new agent on that issue (`AssignNewAgentMenu` → `/api/items/{id}/assign-new-agent`) automatically passes `worktree_path` and `branch` to T3 `thread.create`.

---

## UI & Visual Design

1. **Worktree badges on `Project` rows (`TreeRow.tsx`):**
   - Each `Folder` with `is_project = true` displays compact worktree pill(s) (e.g. `⎇ prototype`, `⎇ feat-lock`), styled cleanly alongside the project row controls.
   - Idle worktree: subtle muted pill.
   - Locked worktree: highlighted pill with active indicator + queued count pill (`+2`) if items are queued.
   - Clicking a worktree badge opens a compact popover showing:
     - Active issue (clickable to reveal/select, plus manual "Release lock" button),
     - Ordered queue list (cancel `×`, move up/down),
     - **`+ New worktree`** inline form (branch name + optional base ref) and refresh button.
2. **Arced line overlay (`WorktreeLinksOverlay.tsx`):**
   - Mounted on `TreePane`'s stage alongside `DependencyArrowsOverlay.tsx` (using `pointer-events: none` SVG).
   - Connects each locked worktree badge (`[data-worktree-badge-id]`) on a visible `Project` row to its active issue row (`.row[data-id]`) with a smooth curved SVG arc.
   - Routes on the right/badge side so it does not collide with `DependencyArrowsOverlay`'s left-gutter dependency arcs.
   - When the active issue is hidden inside a collapsed subfolder, arcs softly to the collapsed ancestor (or stays indicated on the badge with click-to-reveal).
3. **Next-action button & issue worktree selector:**
   - `AgentDispatchButton.tsx`:
     - Unlocked (or self-locked): unchanged (`▶ Implement`, `▶ Continue`, `▶ Test`, …).
     - Locked by another issue & lock-respecting action: **`Queue Implement`** / **`Queue Continue`** / **`Queue Test`** (tooltip shows who holds the lock; `Shift+click` runs immediately).
     - Already queued: **`#1 Queued · Implement ×`** (click `×` cancels).
     - Non-lock-respecting action during a lock (`Assess` / `Plan` / `Review`): stays immediate, with a subtle tooltip note that read-only guidance will be included.
     - Worktree mismatch between issue and assigned T3 agent: shows warning badge & tooltip.
   - Issue `DetailPane.tsx` (and item context menu): compact **Worktree** dropdown listing the enclosing Project's worktrees (defaulting to Primary + `+ New worktree…`) so switching an issue off primary takes two clicks.

---

## Phases of Implementation

Each phase is scoped to a moderate, independently reviewable diff (~200–350 lines of code).

### Phase 1 — Local Worktree/Queue Entities & T3 Worktree Sync (~250 LOC)
- Add Python models (`ProjectWorkspace`, `WorktreeSlot`, `IssueWorktreeBinding`, `QueuedAction`) in `server/triage_tree_server/model/worktree.py` and matching TS models in `web-app/src/model/Worktree.ts` (zero changes to `TaskItem` / `Folder`).
- Add read-only `worktree_path` and `branch` to `T3Thread` (Python + TS) and sync them in `t3_bridge.py` (`derive_t3_thread_state`) and `actions/agents.py`.
- Expose `tracked_folders` in `T3BridgeService._ordered_projects()` / `/api/t3/catalog`, and accept optional `worktree_path` + `branch` in `T3BridgeService.create_thread` and `AssignNewAgentRequest`.
- Wire new entity types into `TriageStore`, `AppViewState`, and `projector.ts`, plus backend serialization/sync tests.

### Phase 2 — Git Worktree Discovery, Creation & Project Repo Binding (~300 LOC)
- Add `server/triage_tree_server/worktree_service.py` + `actions/worktrees.py` (`issuer="service"`): read-only `git worktree list --porcelain` discovery, primary `WorktreeSlot` reconciliation, and validated `git worktree add` creation.
- Add REST endpoints in `endpoints.py`: `PUT /api/projects/{project_id}/workspace`, `GET/POST /api/projects/{project_id}/worktrees`, `POST /api/projects/{project_id}/worktrees/refresh`, and `PUT /api/items/{item_id}/worktree`.
- Add local repo binding selector (from T3 `tracked_folders` or custom path) to Project `DetailPane.tsx` + backend tests against temporary git repos.

### Phase 3 — Lock Engine, Unified Backend Dispatch & Auto-Drain Queue (~350 LOC)
- Add `server/triage_tree_server/worktree_lock.py`: deterministic claim/release logic, store change observer (`done` / `rejected` / `frozen` / archive / delete / reparent → release), stale queue pruning, per-slot `asyncio.Lock` auto-drain, and reconnect retry.
- Move next-action prompt formatting to a shared backend helper (including attached documentation paths and the conditional read-only notice for `Assess` / `Plan` / `Review` when locked by another issue) behind `POST /api/items/{item_id}/dispatch` (`{kind, force}`), plus queue cancel/reorder and manual unlock endpoints.
- Switch frontend `noteActions.dispatchAssignedAgent` to call `/api/items/{id}/dispatch` + compact backend workflow tests for claim → queue → read-only notice → release → auto-drain.

### Phase 4 — Project Worktree Badges, Queue Popover & Next-Action Queue UI (~350 LOC)
- Add worktree/branch pill(s) to `Project` rows (`TreeRow.tsx`) and a compact `WorktreePopover.tsx` (active lock holder jump + release, ordered queue cancel/reorder, `+ New worktree`).
- Update `AgentDispatchButton.tsx` for `Queue <Action>`, `#N Queued · <Action> ×`, `Shift+click` force override, and agent/issue worktree mismatch warning.
- Add the issue Worktree selector in `DetailPane.tsx` and automatically pass the issue's target worktree when spawning a new agent in `AssignNewAgentMenu.tsx`.

### Phase 5 — Arced Worktree Link Overlay & End-to-End Smoke Verification (~220 LOC)
- Add `WorktreeLinksOverlay.tsx` mounted on `TreePane`'s stage to draw smooth SVG arcs between locked worktree badges in `Project` rows and their active issue rows (with scroll/resize/collapse handling).
- Style badges, queued pills, popovers, and arcs in `tree.css` / `panels.css`.
- Add end-to-end coverage in `scripts/smoke.mjs` and verify full backend `pytest`, frontend build, and `npm run smoke`.
