import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { AnyTreeNode, TriageStore } from "../TriageStorage";
import { Folder } from "../model/Folder";
import { Note } from "../model/Note";
import {
  computeReviewAgenda,
  folderReviewStatus,
  isFolderPeriodicSelf,
  resolveReconciledReviewId,
  resolveSteppedReviewId,
  type ReviewAgendaResult,
  type ReviewTreeNodeInput,
} from "../model/reviewSession";
import { clearSelectionState, setSingleSelection } from "../model/selection";
import { type IssueStatus, type ItemKind, TaskItem, TREE_ROOT_ID } from "../model/TaskItem";
import { TreeNode } from "../model/TreeNode";

export interface ReviewMutationSnapshot {
  prevRowIds: string[];
  prevReviewId: string | null;
  wasSelectedOnReview: boolean;
  hadDetailOpen: boolean;
}

/** Capture pre-mutation row order and bookmark/selection coupling before a store or visibility change. */
export function captureReviewSnapshot(state: AppViewState): ReviewMutationSnapshot {
  const prevReviewId = state.reviewMode ? state.reviewId : null;
  return {
    prevRowIds: state.visibleTreeRows.map((r) => r.item.id),
    prevReviewId,
    wasSelectedOnReview: Boolean(
      prevReviewId && state.selectedId === prevReviewId && state.selectedIds.size === 1
    ),
    hadDetailOpen: state.detailOpen,
  };
}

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
        status:
          node instanceof TaskItem
            ? node.status
            : node instanceof Folder
              ? folderReviewStatus(node.done)
              : ("" as IssueStatus),
        importance: node instanceof TaskItem || node instanceof Folder ? node.importance : null,
        isFrozenSelf: !(node instanceof Note) && node.frozen,
        leewayUntil: !(node instanceof Note) ? node.leewayUntil : null,
        isPeriodicSelf:
          node instanceof Folder && isFolderPeriodicSelf(node.isPeriodic, node.period),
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
  snapshot: ReviewMutationSnapshot,
  opts?: { syncSelection?: "always" | "ifOnReview" }
): void {
  if (!state.reviewMode) return;
  const agenda = collectStoreReviewAgenda(
    triage.storage.store,
    state.hidePrivate,
    state.collapsedIds,
    new Set(state.reviewSessionIds)
  );
  const nextReviewId = resolveReconciledReviewId(
    agenda,
    snapshot.prevReviewId,
    snapshot.prevRowIds
  );
  state.reviewId = nextReviewId;

  const shouldSyncSelection =
    opts?.syncSelection === "always" ||
    (snapshot.wasSelectedOnReview && nextReviewId !== snapshot.prevReviewId);
  if (shouldSyncSelection) {
    if (nextReviewId) {
      setSingleSelection(state, nextReviewId, { openDetail: snapshot.hadDetailOpen });
    } else {
      clearSelectionState(state);
    }
  }
}

/** Reconcile Review Mode cursor against the live store after external/bulk writes (suggestions, undo/redo). */
export function reconcileReviewSelection(
  state: AppViewState,
  snapshot?: ReviewMutationSnapshot
): void {
  if (!state.reviewMode) return;
  advanceReviewAfterMutation(state, snapshot ?? captureReviewSnapshot(state), {
    syncSelection: "ifOnReview",
  });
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
      advanceReviewAfterMutation(
        state,
        {
          prevRowIds: [],
          prevReviewId: null,
          wasSelectedOnReview: false,
          hadDetailOpen: false,
        },
        { syncSelection: "always" }
      );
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
      return;
    }
    state.reviewId = nextId;
    setSingleSelection(state, nextId);
  }
}

export const reviewActions = new ReviewActions();
