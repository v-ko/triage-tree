# Triage Tree (SivKit App)

A standalone **SivKit** application for tree-based multi-project triage, periodic tasks, incoming Buffer processing, delta Suggestions, and live T3 Code agent orchestration.

## Architecture
- **Backend (`server/triage_tree_server`):**
  - FastAPI + SivKit `InMemoryStore` + `StarletteSyncEndpoint` (`/store/ws`) + write-behind SQLite WAL persistence (`~/triage_tree_data/triage_tree.db` or `TRIAGE_TREE_DATA_DIR`).
  - Domain entities: `TaskItem` (issues/folders with `status`, `period`/`next-due`/`last-done`, `frozen`, `depends-on`, single `assignee`), `Note` (Pamet-compatible `content`/`style`/`metadata` for Buffer jottings and URI/T3 notes), `Suggestion` (minimal SivKit delta wrapper), and `KanbanColumn`/`KanbanCard`.
  - Live T3 Code bridge (`T3BridgeService`): streams thread states, catalogs, and `@misli/chat-ui` projections, supports thread state transitions, thread creation with Bulgarian names, renaming, and assignment prompts.
  - REST endpoints: `/api/tree`, `/api/items`, `/api/items/{id}/assign`, `/api/items/{id}/assign-new-agent`, `/api/buffer`, `/api/notes`, `/api/suggestions`, `/api/t3/*`.
- **Frontend (`web-app/`):** React + TypeScript + MobX + SivKit `WebSocketSyncedStore`, `TreePane`/`TreeRow`, `BufferPane`/`SuggestionViews`, `DetailPane`/`PeriodicControl`, `AgentChatPill`, `AssignNewAgentMenu`, standalone `/chat` (`@misli/chat-ui`) route hosted in the `triage-tree-chat` PySide6/QML desktop window, and cross-pane `LinkOverlay`.
- **MCP Server:** Built-in Streamable HTTP endpoint at `http://127.0.0.1:4180/mcp` plus optional stdio CLI `triage-tree-mcp`. Tools: `triage_get_tree`, `triage_list_suggestions`, `triage_add_suggestions`, `triage_edit_suggestion`, `triage_remove_suggestions`, `triage_attach_note`, `triage_list_notes`, `triage_assign_issue`, `triage_set_issue_status`.

## Running
```bash
# 1. Editable install in dev_venv (includes `[desktop]` PySide6>=6.9 for the standalone Chat window)
/sync/projects/misli/dev_venv/bin/pip install -e 'server[desktop]' --no-build-isolation --no-deps

# 2. Build frontend into server/triage_tree_server/_web_app_dist
npm install
npm run build

# 3. Start server (serves both API/WS and built SPA on http://127.0.0.1:4180)
triage-tree
# or with options:
triage-tree --port 4180 --data-dir ~/triage_tree_data

# 4. Run backend tests
/sync/projects/misli/dev_venv/bin/pytest server/tests -v

# 5. Run end-to-end smoke test (isolated server + fake T3 + headless Chromium)
npm run smoke
```
