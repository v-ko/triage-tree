# Guided Code Review — Phase 1: Core Entities & SQLite Migration

## Overview
Phase 1 introduces the new domain model hierarchy in Python (plus the new TypeScript entity definitions for `TreeNode`, `Project`, and `Agent`/`T3Thread`), replaces legacy untyped metadata storage on `TaskItem` with typed top-level fields, adds an idempotent one-shot SQLite startup migration, and updates `StorageService` and REST endpoints to use `Project` lobbies, `T3Thread` placement, and same-ID `Note → TaskItem` promotion.

## Walkthrough

### 1. New Entity Hierarchy (Python & TypeScript)
- **[tree_node.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/model/tree_node.py)** & **[TreeNode.ts](file:///sync/projects/misli/triage-tree/web-app/src/model/TreeNode.ts)** — Minimal `@entity_type` base (`rank`, `created_at`) shared by `Project`, `TaskItem`, and `Note`. Folding state (`collapsed`) is removed from the persisted entity model.
- **[project.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/model/project.py)** & **[Project.ts](file:///sync/projects/misli/triage-tree/web-app/src/model/Project.ts)** — First-class `Project(TreeNode)` with `title`, `description`, `t3_project_id`, `private`, `archived_at`, and `metadata`. Serves as a tree container and multi-agent lobby (`0..N` `Agent` children).
- **[task_item.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/model/task_item.py)** — Typed `TaskItem(TreeNode)` replacing `notes`/`collapsed`/untyped metadata bags with `description`, `status`, `importance`, `frozen`, `frozen_until`, `frozen_since`, `period`, `period_days`, `next_due`, `last_done`, `depends_on`, `human_assignee`, `last_assignee_name`, `private`, `archived_at`, `external_ref`, and `metadata`.
- **[note.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/model/note.py)** — `Note(TreeNode)` now inherits `TreeNode` (`created_at`, `modified_at`, `private`, `archived_at`) while preserving Pamet-aligned `content`/`style`/`metadata`.
- **[agent.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/model/agent.py)** & **[Agent.ts](file:///sync/projects/misli/triage-tree/web-app/src/model/Agent.ts)** — First-class `Agent(Entity)` base + `T3Thread(Agent)` living in the SivKit store (`id == thread_id`), with `parent_id` as the single source of truth for placement (`__unplaced_agents__`, `__buffer_root__`, `<Project.id>`, `<TaskItem.id>`).

### 2. One-Shot Idempotent SQLite Migration
- **[sqlite_persistence.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/sqlite_persistence.py)** — `_migrate_legacy_rows` converts legacy rows on startup:
  - `ResourceNote` → `Note` → `T3Thread` (when URL is a T3 thread URI).
  - Buffer `TaskItem` → `Note`.
  - Legacy `TaskItem` (`notes`/`collapsed`) → `Project` (when `kind=project` or `container=true`) or typed `TaskItem`, spawning a live `T3Thread` only for non-effectively-archived assignees and preserving `last_assignee_name` on archived issues.
  - Legacy `Note` (`created`/`modified`) → `T3Thread` (if T3 URI, remapping `TREE_ROOT_ID` to `BUFFER_ROOT_ID`) or `Note(TreeNode)` (`created_at`/`modified_at`), leaving newly created bookmark `Note`s untouched on subsequent restarts.

### 3. Storage Service & REST API
- **[storage_service.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/storage_service.py)** — Unified `TreeNode` sibling ranking, `find_enclosing_project_id`, `add_project`, `move_agent`, updated `assign_item` (fixing the misplaced `@action` decorator; enforcing 1 agent per `TaskItem` with displacement to enclosing `Project` lobby or Buffer, and `0..N` lobby agents on `Project`), same-ID `Change.update` on `promote` (undoable via `delta.reversed()`), and automatic `Agent` rescue to the nearest surviving enclosing `Project` lobby (or Buffer) when a subtree is deleted.
- **[endpoints.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/endpoints.py)** — Added `/api/projects`, `/api/agents`, and `/api/agents/{agent_id}/move`; updated `/api/health`, `/api/items`, `/api/items/{id}/assign`, `/api/items/{id}/assign-new-agent`, `/api/t3/threads/{id}/rename`, and `/api/t3/threads/{id}/fork` to use `Project`, typed `TaskItem`, and `T3Thread`.

### 4. Tests
- **[test_storage_and_api.py](file:///sync/projects/misli/triage-tree/server/tests/test_storage_and_api.py)** & **[test_resource_notes_and_t3.py](file:///sync/projects/misli/triage-tree/server/tests/test_resource_notes_and_t3.py)** — Cover legacy SQLite migration + idempotency, same-ID `Note → TaskItem` promotion + undo round-trip, `Agent` rescue to `Project` lobby on subtree delete, `Project` multi-agent lobby + issue displacement, and T3 bridge commands.

## Verification
- `/sync/projects/misli/dev_venv/bin/pytest server/tests -v` — 5 passed.
- `npm run build` — TypeScript + Vite production build green.

## Suggested Commit Message
```text
Refactor domain model entities and add Phase 1 SQLite migration

- Add TreeNode, Project, Agent, and T3Thread entities (Python + TS)
- Replace untyped TaskItem metadata with typed fields and align Note(TreeNode)
- Add idempotent startup SQLite migration for legacy TaskItem, Note, and ResourceNote rows
- Update StorageService and REST endpoints for Project lobbies, Agent placement, same-ID promotion, and agent rescue on delete
```
