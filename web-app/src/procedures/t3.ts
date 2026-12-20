/**
 * Async procedures for T3 Code thread actions, dispatching, forking, and buffer capture.
 *
 * Each procedure coordinates network/service calls and invokes synchronous `@action`s at
 * every state transition.
 */
import type { AppViewState } from "../AppViewState";
import { appActions } from "../actions/app";
import { type AgentDispatchKind, noteActions, type T3TargetState } from "../actions/notes";
import { treeActions } from "../actions/tree";
import { SERVER_BASE_URL } from "../config";
import { triage } from "../facade";
import { T3Thread } from "../model/Agent";
import { isLocalT3Ref, type T3ThreadRef } from "../model/Note";
import { BUFFER_ROOT_ID, TREE_ROOT_ID } from "../model/TreeNode";
import type { T3StateAction } from "../services/T3Service";

export async function openT3Chat(state: AppViewState, threadId: string): Promise<void> {
  if (!threadId) return;
  try {
    await triage.t3.openChatWindow(threadId);
    if (state.threadOpenTarget === "vii") {
      appActions.setActiveChat(state, {
        target: "vii",
        threadId,
        connected: true,
      });
    }
  } catch (err) {
    const fullMsg = err instanceof Error ? err.message : String(err);
    console.error("[TriageTree] Failed to open chat in Vii:", fullMsg, err);
    const lines = fullMsg
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const summary =
      lines.length > 1
        ? `${lines[0]} — ${lines[lines.length - 1]} (full details in console)`
        : fullMsg;
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: `Could not open chat in Vii: ${summary}` },
      10000
    );
  }
}

export async function openInT3(
  state: AppViewState,
  ref: T3ThreadRef,
  fallbackWebUrl?: string | null
): Promise<void> {
  const envId = ref.environmentId || state.t3EnvironmentId;
  try {
    await triage.t3.openThreadInT3(ref.threadId, envId);
    if (state.threadOpenTarget === "t3") {
      appActions.setActiveChat(state, {
        target: "t3",
        threadId: ref.threadId,
        connected: true,
      });
    }
  } catch {
    if (fallbackWebUrl) {
      window.open(fallbackWebUrl, "_blank", "noopener,noreferrer");
    }
  }
}

/**
 * Unified entry point for opening any T3 thread/agent across the app.
 * Respects the synced UserSettings `thread_open_target` ("vii" | "t3").
 * Remote threads (different T3 environment) always open in T3.
 */
export async function openThread(
  state: AppViewState,
  ref: T3ThreadRef,
  fallbackWebUrl?: string | null
): Promise<void> {
  if (
    state.threadOpenTarget === "vii" &&
    isLocalT3Ref(ref, state.t3EnvironmentId)
  ) {
    await openT3Chat(state, ref.threadId);
    return;
  }
  await openInT3(state, ref, fallbackWebUrl);
}

export async function addBufferNote(state: AppViewState, text: string): Promise<void> {
  const response = await fetch(`${SERVER_BASE_URL}/api/buffer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(`Could not add capture (${response.status}).`);

  const { chain: _chain, ...created } = await response.json();
  triage.recordBufferCapture(created);
  if (created.type_name === "TaskItem") {
    treeActions.revealAndSelect(state, created.id, { focusTree: true });
    const pathChain: string[] = [];
    let cur = state.getTreeNode(created.parent_id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.title) pathChain.unshift(cur.title);
      if (!cur.parentId || cur.parentId === TREE_ROOT_ID || cur.parentId === BUFFER_ROOT_ID) {
        break;
      }
      cur = state.getTreeNode(cur.parentId);
    }
    const dest = pathChain.length > 0 ? pathChain.join(" › ") : "tree";
    noteActions.setStatusBanner(
      state,
      { kind: "info", message: `Added to ${dest}: ${created.title}` },
      2500
    );
  }
}

export async function dispatchAssignedAgent(
  state: AppViewState,
  itemId: string,
  kind: AgentDispatchKind,
  opts?: { force?: boolean }
): Promise<void> {
  const store = triage.storage.store;
  const item = store.getItem(itemId);
  if (!item) return;
  const agent = store.agentsOf(item.id)[0];
  if (!agent || !(agent instanceof T3Thread)) return;

  try {
    const res = await triage.worktrees.dispatchIssue(item.id, kind, Boolean(opts?.force));
    if (res.status === "queued") {
      const holder = res.locked_by_title ? ` (locked by "${res.locked_by_title}")` : "";
      noteActions.setStatusBanner(
        state,
        { kind: "info", message: `Queued ${kind} for "${item.title}"${holder}` },
        4000
      );
    } else if (res.locked_notice) {
      noteActions.setStatusBanner(
        state,
        {
          kind: "info",
          message: `Sent ${kind} with read-only worktree lock reminder`,
        },
        4000
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    noteActions.setStatusBanner(state, { kind: "error", message: msg }, 7000);
    throw err;
  }
}

export async function setT3ThreadState(
  threadId: string,
  stateAction: T3StateAction,
  opts?: { snoozedUntil?: string }
): Promise<void> {
  await triage.t3.updateThreadState(threadId, stateAction, opts);
}

export async function renameT3Agent(
  threadId: string,
  opts: { title?: string; randomName?: boolean }
): Promise<string> {
  const res = await triage.t3.renameThread(threadId, opts);
  return res.title;
}

export async function forkAgentToItem(
  state: AppViewState,
  sourceThreadId: string,
  targetItemId: string
): Promise<void> {
  if (!state.t3Connected) {
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: "Cannot fork agent — not connected to local T3 Code server." },
      5000
    );
    return;
  }
  noteActions.setStatusBanner(state, { kind: "info", message: "Forking agent…" });
  try {
    await triage.t3.forkThread(sourceThreadId, { targetItemId, notify: false });
    noteActions.setStatusBanner(state, null);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    noteActions.setStatusBanner(state, { kind: "error", message: `Fork failed: ${msg}` }, 6000);
  }
}

export async function forkAgentToBuffer(
  state: AppViewState,
  sourceThreadId: string
): Promise<void> {
  if (!state.t3Connected) {
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: "Cannot fork agent — not connected to local T3 Code server." },
      5000
    );
    return;
  }
  noteActions.setStatusBanner(state, { kind: "info", message: "Forking agent…" });
  try {
    await triage.t3.forkThread(sourceThreadId, { addToBuffer: true });
    noteActions.setStatusBanner(state, null);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    noteActions.setStatusBanner(state, { kind: "error", message: `Fork failed: ${msg}` }, 6000);
  }
}

export async function setT3ThreadTargetState(
  state: AppViewState,
  threadId: string,
  target: T3TargetState,
  opts?: { snoozedUntil?: string }
): Promise<void> {
  const agent = state.agentsById.get(threadId);
  if (target === "cancel") {
    await triage.t3.cancelTurn(threadId);
    return;
  }
  if (target === "frozen") {
    if (agent?.settled) {
      await triage.t3.updateThreadState(threadId, "unsettle");
    }
    await triage.t3.updateThreadState(threadId, "snooze", {
      snoozedUntil: opts?.snoozedUntil,
    });
    return;
  }
  if (target === "settled") {
    if (agent?.snoozed) {
      await triage.t3.updateThreadState(threadId, "unsnooze");
    }
    await triage.t3.updateThreadState(threadId, "settle");
    return;
  }
  if (target === "archive" || target === "unarchive") {
    await triage.t3.updateThreadState(threadId, target);
    return;
  }
  if (target === "regular") {
    if (agent?.settled) {
      await triage.t3.updateThreadState(threadId, "unsettle");
    }
    if (agent?.snoozed) {
      await triage.t3.updateThreadState(threadId, "unsnooze");
    }
    await triage.t3.updateThreadState(threadId, "visit");
    return;
  }
  if (target === "done") {
    if (agent?.settled) {
      await triage.t3.updateThreadState(threadId, "unsettle");
    }
    if (agent?.snoozed) {
      await triage.t3.updateThreadState(threadId, "unsnooze");
    }
    await triage.t3.updateThreadState(threadId, "mark_unread");
  }
}
