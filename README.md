# Triage Tree (SivKit App)

A standalone **SivKit** application for tree-based multi-project backlog organization, incoming buffer triage, and focused Review Mode.

## Architecture
- **Backend (`server/triage_tree_server`):** FastAPI + SivKit `InMemoryStore` + `WebSocketSyncService` (`/store/ws`) + write-behind SQLite WAL persistence (`~/triage_tree_data/triage_tree.db` or `TRIAGE_TREE_DATA_DIR`), plus REST endpoints (`POST /api/buffer`, `POST /api/items`, `POST /api/import-prototype`, `GET /api/items`).
- **Frontend (`web-app/`):** React + TypeScript + MobX + SivKit `WebSocketSyncedStore`, `ProjectedViewState`, `registerProjection`, and `@action` mutations.

## Running
```bash
# 1. Editable install in dev_venv
/sync/projects/misli/dev_venv/bin/pip install -e server --no-build-isolation --no-deps

# 2. Build frontend into server/triage_tree_server/_web_app_dist
npm install
npm run build

# 3. Start server (serves both API/WS and built SPA on http://127.0.0.1:4180)
triage-tree
# or with options:
triage-tree --port 4180 --data-dir ~/triage_tree_data
```
