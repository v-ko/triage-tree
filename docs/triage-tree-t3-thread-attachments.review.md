# Triage Tree — T3 Thread Attachments & Inline Split Chat View

Guided code review covering the lightweight URI attachment entity (`ResourceNote`), T3 thread URI schema, live T3 Code bridge (`T3BridgeService`), TreePane note rendering & state controls, and the inline split `@misli/chat-ui` view in `/sync/projects/misli/triage-tree`.

---

## 1. `ResourceNote` Entity & T3 URI Schema

* **Python entity:** [resource_note.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/model/resource_note.py) — SivKit `@entity_type` `ResourceNote(Entity)` carrying only `parent_id`, `uri`, `title`, `notes`, `rank`, and `created_at` (zero issue/triage attributes; excluded from Review Mode and container rollup by construction).
* **TypeScript twin + URI helpers:** [ResourceNote.ts](file:///sync/projects/misli/triage-tree/web-app/src/model/ResourceNote.ts) and [t3_uri.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/t3_uri.py) — canonical schema `t3-thread://v2/<environmentId>/<threadId>`, accepting shorthands (`t3://thread/<id>`, `t3-thread://<id>`, `https://app.t3.codes/threads/<env>/<id>`) with safe non-throwing percent decoding and segment encoding on both sides, plus `isLocalT3Ref` environment matching.
* **Storage, REST & MCP:**
  * [storage_service.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/storage_service.py) — `list_notes`, `add_note`, `update_note`, `remove_note`, `get_ancestor_chain`, `attachments` in `get_tree_summary()`, and atomic orphan note cleanup on `import_prototype_json(..., replace=True)`.
  * [endpoints.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/endpoints.py) — `GET/POST /api/notes`, `PATCH/DELETE /api/notes/{note_id}` (returning `chain: list[str]`).
  * [mcp_server.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/mcp_server.py) — `triage_attach_note` and `triage_list_notes` MCP tools.

---

## 2. Live T3 Code Bridge (`T3BridgeService`)

* [t3_bridge.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/t3_bridge.py) reuses `vii-assistant`'s `T3Connection`, `T3TokenProvider`, `find_local_t3_server`, `map_projection_to_entities`, and delta updater directly from `dev_venv` (with a separate `~/.config/triage-tree/t3-session.json` token cache and graceful degradation if T3 isn't running).
* **State mapping (`derive_t3_thread_state`):**
  * `settled` (`settledAt != null`) → green check
  * `waiting` (`pendingRuntimeRequest` / `status == "waiting"`) → approval indicator
  * `running` → live pulse
  * `error` (`status == "failed"`) → error badge (takes precedence over unread, while keeping `unread` tracked independently)
  * `done` (`latestRunCompletedAt > lastVisitedAt`, not settled/running/waiting/failed) → maps to read (`thread.visit` clears it to `regular`)
  * `regular` → no tag
* **Write-back & interactive commands:** `thread.settle`, `thread.unsettle` (`reason: "user"`), `thread.visit` (clamping `visitedAt` to `max(now, latestRunCompletedAt)`), `thread.mark-unread`, `thread.archive`, `thread.unarchive`, `message.dispatch`, `run.interrupt`, and `runtime-request.respond`.
* **Security & endpoints ([endpoints.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/endpoints.py), [server.py](file:///sync/projects/misli/triage-tree/server/triage_tree_server/server.py)):**
  * Loopback `Host` and `Origin` validation enforced on all `/api/t3/*` REST routes and before `websocket.accept()` on `/ws/t3/state` and `/ws/t3/chat/{thread_id}`.
  * `/ws/t3/chat/{thread_id}` streams `@misli/chat-ui`-ready `ChatMessage[]` snapshots and live updates.

---

## 3. Tree Display, Controls & Inline Split `@misli/chat-ui` View

* **Store & MobX projection:** [TriageStorage.ts](file:///sync/projects/misli/triage-tree/web-app/src/TriageStorage.ts) (cascading note deletion in `removeSubtree`), [AppViewState.ts](file:///sync/projects/misli/triage-tree/web-app/src/AppViewState.ts) (`ResourceNoteViewState`, `notesByParentId`, `activeChatThreadId` derived live from `activeChatNote?.t3Ref`), [projector.ts](file:///sync/projects/misli/triage-tree/web-app/src/actions/projector.ts), [T3Service.ts](file:///sync/projects/misli/triage-tree/web-app/src/services/T3Service.ts), [notes.ts](file:///sync/projects/misli/triage-tree/web-app/src/actions/notes.ts).
* **Tree rows ([ResourceNoteRow.tsx](file:///sync/projects/misli/triage-tree/web-app/src/components/ResourceNoteRow.tsx), [TreePane.tsx](file:///sync/projects/misli/triage-tree/web-app/src/components/TreePane.tsx), [tree.css](file:///sync/projects/misli/triage-tree/web-app/src/styles/tree.css)):**
  * Rendered directly beneath their parent `TaskItem` (when expanded) with no Phase/Importance cells and excluded from `visibleTreeRows` / Review Mode / container rollup.
  * Clicking a local T3 attachment's text opens the inline split chat pane (and marks `"done"`/unread threads visited via `thread.visit`); remote-environment T3 attachments show a `Remote` badge and open in T3 Code; `file://` opens `DocumentPane`.
  * Inline state badges + hover actions (settle/unsettle green check, mark read/unread, open in T3, detach) + drag-to-reparent onto any `TaskItem`, plus quick manual attach in [DetailPane.tsx](file:///sync/projects/misli/triage-tree/web-app/src/components/DetailPane.tsx).
* **Inline split chat pane ([ChatPane.tsx](file:///sync/projects/misli/triage-tree/web-app/src/components/ChatPane.tsx), [App.tsx](file:///sync/projects/misli/triage-tree/web-app/src/App.tsx), [panels.css](file:///sync/projects/misli/triage-tree/web-app/src/styles/panels.css)):**
  * Resizable split section inside `.main` (persisted `chatWidth`, keyed by derived `activeChatThreadId`) using `@misli/chat-ui` aliased directly from `../chat-ui/src` ([vite.config.ts](file:///sync/projects/misli/triage-tree/web-app/vite.config.ts), [tsconfig.json](file:///sync/projects/misli/triage-tree/tsconfig.json)).
  * Reconnects automatically on T3 bridge recovery, gates composer send/cancel on a fresh stream snapshot (`streamReady`), respects shell's explicit `pending_request: null`, and surfaces inline Approve/Decline controls for pending permissions.

---

## Verification & Peer Review

* **Codex `gpt-6.2-sol` peer review:** 8 findings (1 P1, 5 P2, 2 P3) — all fixed:
  * P1: Added loopback `Host` + `Origin` validation on `/api/t3/*` and before `websocket.accept()` on `/ws/t3/*`.
  * P2: Derived `activeChatThreadId` directly from `activeChatNote?.t3Ref` + local environment check; reconnected `ChatPane` on `t3Connected` recovery and gated composer on `streamReady`; fixed `pending_request: null` fallback; unified non-throwing percent decoding & segment encoding in Py/TS; cleaned orphaned notes during `import_prototype_json(..., replace=True)`.
  * P3: Prioritized `error` over `done` while keeping `unread` independent; bounded WebSocket reads and expanded workflow test coverage.
* **Automated tests & build:**
  * `npm run --prefix /sync/projects/misli/triage-tree build` (`tsc --noEmit && vite build`) — **passed**
  * `/sync/projects/misli/dev_venv/bin/pytest -v /sync/projects/misli/triage-tree/server/tests/` — **4/4 passed** (including fake Effect RPC T3 server workflow test)
  * Live read-only smoke test against local T3 Code v0.1.12 — connected cleanly (`62` threads hydrated, live `/ws/t3/chat/{thread_id}` projected `20` `@misli/chat-ui` messages).

---

## Suggested Commit Message

```
Add T3 thread ResourceNote attachments, live state controls, and split chat view

- Add lightweight URI-backed ResourceNote entity (Python + TS), canonical
  t3-thread://v2/<envId>/<threadId> URI normalization, /api/notes CRUD with
  ancestor chain, MCP attach/list tools, and orphan cleanup on subtree/replace deletes.
- Add T3BridgeService reusing vii-assistant's T3Connection and t3_mapper for live
  shell thread state (/ws/t3/state), state write-back (settle/unsettle/visit/
  mark_unread), and on-demand @misli/chat-ui trajectory streaming (/ws/t3/chat/{id})
  with loopback Host/Origin enforcement.
- Render ResourceNote attachments under parent TaskItems in TreePane (excluded from
  Review Mode and container rollup) with live state badges, hover controls, drag-to-
  reparent, and an inline resizable @misli/chat-ui split pane on click.
```
