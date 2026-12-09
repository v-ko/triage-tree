import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { AnyTreeNode, TriageStore } from "../TriageStorage";
import { Folder } from "../model/Folder";
import { Note } from "../model/Note";
import {
  computeReviewAgenda,
  resolveReconciledReviewId,
  resolveSteppedReviewId,
  type ReviewAgendaResult,
  type ReviewTreeNodeInput,
} from "../model/reviewSession";
import { clearSelectionState, setSingleSelection } from "../model/selection";
import { type IssueStatus, type ItemKind, TaskItem, TREE_ROOT_ID } from "../model/TaskItem";
import { TreeNode } from "../model/TreeNode";

/** Build a live store-backed Review agenda using the exact same pure rules as `AppViewState`. */
export function collectStoreReviewAgenda(
  store: TriageStore,
  hidePrivate: boolean,
  collapsedIds: ReadonlySet<string>,
  sessionIds: ReadonlySet<string> = new Set()
): ReviewAgendaResult {
  const rawByParent = new Map<string, AnyTreeNode[]>();

  for (const entity of store.find({})) {
    if (
      !(entity instanceof Folder) &&
      !(entity instanceof TaskItem) &&
      !(entity instanceof Note && !entity.url)
    ) {
      continue;
    }
    if (entity.archivedAt || (hidePrivate && entity.isPrivate)) continue;
    let bucket = rawByParent.get(entity.parentId);
    if (!bucket) {
      bucket = [];
      rawByParent.set(entity.parentId, bucket);
    }
    bucket.push(entity);
  }

  const childrenByParent = new Map<string, ReviewTreeNodeInput[]>();
  for (const [parentId, kids] of rawByParent.entries()) {
    childrenByParent.set(
      parentId,
      TreeNode.sortByRank(kids).map((node) => ({
        id: node.id,
        nodeKind: (node instanceof Folder
          ? "folder"
          : node instanceof TaskItem
            ? "issue"
            : "note") as ItemKind,
        status: node instanceof TaskItem ? node.status : ("" as IssueStatus),
        importance: node instanceof TaskItem || node instanceof Folder ? node.importance : null,
        isFrozenSelf: !(node instanceof Note) && node.frozen,
        leewayUntil: !(node instanceof Note) ? node.leewayUntil : null,
        isPeriodicSelf: node instanceof Folder && node.isPeriodic,
        isArchivedSelf: Boolean(node.archivedAt),
        isPrivateSelf: node.isPrivate,
        metadata: node.metadata,
      }))
    );
  }

  return computeReviewAgenda(childrenByParent, TREE_ROOT_ID, {
    hidePrivate,
    collapsedIds,
    sessionIds,
  });
}

export function advanceReviewAfterMutation(
  state: AppViewState,
  prevRowIdx: number | null,
  opts?: { syncSelection?: "always" | "ifOnReview" }
): void {
  if (!state.reviewMode) return;
  const prevReviewId = state.reviewId;
  const wasSelectedOnReview = Boolean(
    prevReviewId && state.selectedId === prevReviewId && state.selectedIds.size === 1
  );
  const agenda = collectStoreReviewAgenda(
    triage.storage.store,
    state.hidePrivate,
    state.collapsedIds,
    new Set(state.reviewSessionIds)
  );
  const nextReviewId = resolveReconciledReviewId(agenda, prevReviewId, prevRowIdx);
  state.reviewId = nextReviewId;

  const shouldSyncSelection =
    opts?.syncSelection === "always" ||
    wasSelectedOnReview ||
    state.selectedIds.size === 0;
  if (shouldSyncSelection) {
    if (nextReviewId) {
      setSingleSelection(state, nextReviewId);
    } else {
      clearSelectionState(state);
    }
  }
}

/** Reconcile Review Mode cursor against the live store after external/bulk writes (suggestions, undo/redo). */
export function reconcileReviewSelection(state: AppViewState): void {
  if (!state.reviewMode) return;
  const prevIdx = state.reviewId
    ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
    : 0;
  advanceReviewAfterMutation(state, prevIdx >= 0 ? prevIdx : 0, { syncSelection: "ifOnReview" });
}

class ReviewActions {
  @action
  setReviewMode(state: AppViewState, on: boolean): void {
    state.reviewMode = on;
    state.reviewId = null;
    state.reviewSessionIds = [];
    state.detailOpen = false;
    if (on) {
      const store = triage.storage.store;
      const expand = (parentId: string) => {
        for (const node of store.treeChildrenOf(parentId)) {
          if (node.archivedAt || (state.hidePrivate && node.isPrivate)) continue;
          if (node instanceof Note && node.url) continue;
          if (!(node instanceof Note) && node.frozen && node.leewayUntil) continue;
          state.collapsedIds.delete(node.id);
          expand(node.id);
        }
      };
      expand(TREE_ROOT_ID);

      const initialAgenda = collectStoreReviewAgenda(store, state.hidePrivate, state.collapsedIds);
      state.reviewSessionIds = initialAgenda.rows.filter((r) => r.reviewable).map((r) => r.id);
      advanceReviewAfterMutation(state, 0, { syncSelection: "always" });
    }
  }

  @action
  stepReview(state: AppViewState, delta: number): void {
    if (!state.reviewMode) return;
    const nextId = resolveSteppedReviewId(
      state.visibleTreeRows.map((r) => r.item.id),
      state.reviewSessionItemIds,
      state.reviewId,
      delta
    );
    if (!nextId) {
      state.reviewId = null;
      clearSelectionState(state);
      return;
    }
    state.reviewId = nextId;
    setSingleSelection(state, nextId);
  }
}

export const reviewActions = new ReviewActions();
