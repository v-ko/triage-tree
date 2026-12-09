/**
 * Shared low-level synchronous store & UI-pruning helpers used across `actions/*`
 * without introducing circular imports between domain action modules.
 */
import { Change } from "sivkit/model/Change";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import type { TriageStore } from "../TriageStorage";
import { Agent, T3Thread } from "../model/Agent";
import { Folder } from "../model/Folder";
import { splitNoteTitleAndBody } from "../model/Note";
import { pruneSelection } from "../model/selection";
import { BUFFER_ROOT_ID, type IssueStatus, TaskItem } from "../model/TaskItem";
import {
  advanceReviewAfterMutation,
  captureReviewSnapshot,
  type ReviewMutationSnapshot,
} from "./review";

export function isEffectivelyPrivateInStore(id: string): boolean {
  const store = triage.storage.store;
  let cur = store.getNode(id);
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.isPrivate) return true;
    cur = store.getNode(cur.parentId);
  }
  return false;
}

export function pruneHiddenPrivateUiState(
  state: AppViewState,
  reviewSnap?: ReviewMutationSnapshot
): void {
  if (!state.hidePrivate) return;
  const snap = reviewSnap ?? captureReviewSnapshot(state);
  pruneSelection(state, isEffectivelyPrivateInStore);
  if (state.editingId && isEffectivelyPrivateInStore(state.editingId)) {
    state.editingId = null;
  }
  if (state.linkingDep && isEffectivelyPrivateInStore(state.linkingDep.itemId)) {
    state.linkingDep = null;
  }
  if (state.hoveredDepId && isEffectivelyPrivateInStore(state.hoveredDepId)) {
    state.hoveredDepId = null;
  }
  if (state.reviewMode && snap.prevReviewId && isEffectivelyPrivateInStore(snap.prevReviewId)) {
    advanceReviewAfterMutation(state, snap);
  }
}

export function pendingDispatchChangesForStatus(
  state: AppViewState,
  store: TriageStore,
  itemId: string,
  prevStatus: IssueStatus,
  nextStatus: IssueStatus
): Change[] {
  if (prevStatus === nextStatus) return [];
  const changes: Change[] = [];
  for (const ag of store.agentsOf(itemId)) {
    if (!(ag instanceof T3Thread) || ag.archived) continue;
    const isLocalT3 =
      !ag.environmentId ||
      !state.t3EnvironmentId ||
      ag.environmentId === state.t3EnvironmentId;
    if (!isLocalT3) continue;
    const nextPending =
      nextStatus === "done" || nextStatus === "rejected"
        ? false
        : nextStatus === "in-progress" && ag.isRunning
          ? false
          : true;
    if (ag.pendingDispatch !== nextPending) {
      const updated = ag.copy();
      updated.replace({ pending_dispatch: nextPending });
      changes.push(ag.changeFrom(updated));
    }
  }
  return changes;
}

/**
 * Rescue agents out of a node being converted to a kind that cannot host them
 * (into the nearest surviving enclosing Folder lobby, or Buffer).
 */
export function buildAgentRescueChanges(
  store: TriageStore,
  enclosingParentId: string,
  agentsToRescue: readonly Agent[]
): Change[] {
  if (agentsToRescue.length === 0) return [];
  const rescueParent = store.findEnclosingFolderId(enclosingParentId) ?? BUFFER_ROOT_ID;
  const existingRescue = store.agentsOf(rescueParent);
  let nextRank = existingRescue.length > 0 ? existingRescue[0].rank / 2 : 1;
  const changes: Change[] = [];
  for (const ag of agentsToRescue) {
    const updated = ag.copy();
    updated.replace({ parent_id: rescueParent, pending_dispatch: false, rank: nextRank });
    changes.push(ag.changeFrom(updated));
    nextRank /= 2;
  }
  return changes;
}

/**
 * Return an existing `TaskItem` or promote a `Note` in-place (preserving its exact `id`,
 * `parent_id`, `rank`, `created_at`, `private`, `archived_at`, and `metadata`) into a `TaskItem`.
 */
export function ensureTaskItemInStore(store: TriageStore, id: string): TaskItem | undefined {
  const existing = store.getNode(id);
  if (!existing || existing instanceof Folder) return undefined;
  if (existing instanceof TaskItem) return existing;

  const { title, body } = splitNoteTitleAndBody(existing.text);
  const resolvedTitle = title.trim() || existing.url || "Untitled item";
  let resolvedBody = body;
  if (
    existing.url &&
    resolvedTitle !== existing.url &&
    !resolvedBody.includes(existing.url)
  ) {
    resolvedBody = resolvedBody ? `${resolvedBody}\n\n${existing.url}` : existing.url;
  }
  const cleanMeta: Record<string, string> = {};
  for (const [k, v] of Object.entries(existing.metadata)) {
    if (v !== undefined && v !== null) cleanMeta[k] = String(v);
  }
  const promoted = TaskItem.create(
    existing.parentId,
    resolvedTitle,
    existing.rank,
    {
      id: existing.id,
      created_at: existing.createdAt,
      description: resolvedBody,
      private: existing.isPrivate,
      archived_at: existing.archivedAt,
      metadata: cleanMeta,
    }
  );
  store.updateOne(promoted);
  return store.getItem(id);
}

/**
 * Return a `Folder` or `TaskItem` as-is, or promote a `Note` in-place to `TaskItem`.
 * Used for fields shared by both `TaskItem` and `Folder` (`done`, `frozen`, `importance`, `depends_on`).
 */
export function ensureIssueOrFolderInStore(
  store: TriageStore,
  id: string
): TaskItem | Folder | undefined {
  const existing = store.getNode(id);
  if (!existing) return undefined;
  if (existing instanceof Folder || existing instanceof TaskItem) return existing;
  return ensureTaskItemInStore(store, id);
}
