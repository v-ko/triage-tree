/**
 * Pure Review Mode agenda model and cursor navigation.
 *
 * Architectural separation:
 * - **Selection** (`selectedId` / `selectedIds` / `rangeAnchorId`) is the sole target of all
 *   user actions (Delete, Copy, Paste, rating hotkeys, freeze/hot/private/dep linking).
 * - **Review Session** (`reviewMode`, `reviewId`, `reviewSessionIds`) is an agenda overlay on
 *   top of the tree. `reviewId` is the agenda bookmark; entering Review, stepping (`Space`,
 *   `↑`/`↓`, Prev/Next), or clicking a session row moves both `reviewId` and Selection.
 *   Clicking a dimmed/non-session row moves only Selection, leaving `reviewId` parked.
 */

import {
  isPeriodicTask,
  isReviewableNode,
  isReviewEligibleIgnoringImportance,
  normalizeImportance,
  type IssueStatus,
  type ItemKind,
} from "./taskLogic.ts";

/** Shared Folder -> IssueStatus normalization used by both store and view adapters. */
export function folderReviewStatus(done: boolean): IssueStatus {
  return done ? "done" : "";
}

/** Shared Folder periodic check used by both store and view adapters. */
export function isFolderPeriodicSelf(isPeriodic: boolean, period: string | null | undefined): boolean {
  return Boolean(isPeriodic) || isPeriodicTask({ period: period ?? null });
}

export interface ReviewTreeNodeInput {
  id: string;
  nodeKind: ItemKind;
  status: IssueStatus;
  importance: number | null;
  isFrozenSelf: boolean;
  leewayUntil: string | null;
  isPeriodicSelf: boolean;
  isArchivedSelf: boolean;
  isPrivateSelf: boolean;
  metadata: Record<string, unknown>;
}

export interface ReviewAgendaRow {
  id: string;
  /** True iff the node is currently unrated and eligible for Review. */
  reviewable: boolean;
  /** True iff the node belongs to the active Review session (currently reviewable, or rated during this session). */
  inSession: boolean;
}

export interface ReviewAgendaResult {
  /** Tree rows in visual traversal order. */
  rows: ReviewAgendaRow[];
  /** Currently unrated review-eligible node IDs. */
  reviewableIds: Set<string>;
  /** Active Review session node IDs (equals `reviewableIds` when `sessionIds` is empty). */
  sessionIds: Set<string>;
}

export interface ComputeReviewAgendaOptions {
  hidePrivate: boolean;
  /** When provided, stops descending into collapsed nodes (used for visible-tree order). */
  collapsedIds?: ReadonlySet<string>;
  /** IDs recorded in the current Review session (so explicitly rated items remain revisitable via ↑/↓). */
  sessionIds?: ReadonlySet<string>;
}

/**
 * Single source of truth for Review Mode eligibility & session membership.
 * Shared by both `AppViewState` computeds and synchronous store-level mutations.
 */
export function computeReviewAgenda<T extends ReviewTreeNodeInput>(
  childrenByParent: ReadonlyMap<string, readonly T[]>,
  rootId: string,
  opts: ComputeReviewAgendaOptions
): ReviewAgendaResult {
  const { hidePrivate, collapsedIds, sessionIds } = opts;
  const hasSession = Boolean(sessionIds && sessionIds.size > 0);
  const rows: ReviewAgendaRow[] = [];
  const reviewableIds = new Set<string>();
  const activeSessionIds = new Set<string>();
  const visited = new Set<string>();

  const walk = (
    parentId: string,
    ancestorTimedFreeze: boolean,
    ancestorRatedImportance: number | null
  ) => {
    const children = childrenByParent.get(parentId) || [];
    for (const node of children) {
      if (visited.has(node.id)) continue;
      if (node.isArchivedSelf || (hidePrivate && node.isPrivateSelf)) continue;
      visited.add(node.id);

      const visibleKids = (childrenByParent.get(node.id) || []).filter(
        (k) => !k.isArchivedSelf && !(hidePrivate && k.isPrivateSelf)
      );
      const isBarePeriodicHost = node.isPeriodicSelf && visibleKids.length === 0;
      const hasTimedFreeze =
        ancestorTimedFreeze || (node.isFrozenSelf && Boolean((node.leewayUntil || "").trim()));
      const ownImp = normalizeImportance(node.importance);

      const summary = {
        nodeKind: node.nodeKind,
        status: node.status,
        importance: ownImp,
        inheritedImportance: ancestorRatedImportance,
        metadata: node.metadata,
        isBarePeriodicHost,
      };

      const reviewable = isReviewableNode(summary, hasTimedFreeze);
      const inheritedOnly = ownImp === null && ancestorRatedImportance !== null;
      const inSession =
        reviewable ||
        (hasSession &&
          !inheritedOnly &&
          sessionIds!.has(node.id) &&
          isReviewEligibleIgnoringImportance(summary, hasTimedFreeze));

      if (reviewable) reviewableIds.add(node.id);
      if (inSession) activeSessionIds.add(node.id);
      rows.push({ id: node.id, reviewable, inSession });

      if (!collapsedIds || !collapsedIds.has(node.id)) {
        const nextAncRated = ownImp !== null ? ownImp : ancestorRatedImportance;
        walk(node.id, hasTimedFreeze, nextAncRated);
      }
    }
  };

  walk(rootId, false, null);
  return { rows, reviewableIds, sessionIds: activeSessionIds };
}

/**
 * Reconcile the Review agenda bookmark (`reviewId`) after a store or visibility change.
 * Preserves `currentReviewId` if it is still in `agenda.sessionIds`; otherwise resolves
 * the first surviving eligible successor after `currentReviewId` in `prevRowIds` (or the
 * nearest surviving eligible predecessor, falling back to the first session row).
 */
export function resolveReconciledReviewId(
  agenda: ReviewAgendaResult,
  currentReviewId: string | null,
  prevRowIds: readonly string[] = []
): string | null {
  const sessionRows = agenda.rows.filter((r) => r.inSession);
  if (sessionRows.length === 0) return null;
  if (currentReviewId && agenda.sessionIds.has(currentReviewId)) {
    return currentReviewId;
  }
  if (currentReviewId) {
    const prevIdx = prevRowIds.indexOf(currentReviewId);
    if (prevIdx >= 0) {
      for (let i = prevIdx + 1; i < prevRowIds.length; i++) {
        if (agenda.sessionIds.has(prevRowIds[i])) {
          return prevRowIds[i];
        }
      }
      for (let i = prevIdx - 1; i >= 0; i--) {
        if (agenda.sessionIds.has(prevRowIds[i])) {
          return prevRowIds[i];
        }
      }
    }
  }
  return sessionRows[0].id;
}

/**
 * Resolve the nearest surviving tree row after removing `anchorRowId` (and possibly other rows),
 * scanning forward from `anchorRowId` in `prevRowIds` first, then backward.
 */
export function resolveSurvivingNeighborId(
  survivingRowIds: readonly string[],
  prevRowIds: readonly string[],
  anchorRowId: string | null
): string | null {
  if (survivingRowIds.length === 0) return null;
  const survivingSet = new Set(survivingRowIds);
  if (anchorRowId) {
    const prevIdx = prevRowIds.indexOf(anchorRowId);
    if (prevIdx >= 0) {
      for (let i = prevIdx + 1; i < prevRowIds.length; i++) {
        if (survivingSet.has(prevRowIds[i])) return prevRowIds[i];
      }
      for (let i = prevIdx - 1; i >= 0; i--) {
        if (survivingSet.has(prevRowIds[i])) return prevRowIds[i];
      }
    }
  }
  return survivingRowIds[0];
}

/**
 * Resolve the next Review agenda bookmark when stepping by `delta` (`+1` / `-1`).
 */
export function resolveSteppedReviewId(
  visibleRowIds: readonly string[],
  sessionIds: ReadonlySet<string>,
  currentReviewId: string | null,
  delta: number
): string | null {
  const sessionRows = visibleRowIds.filter((id) => sessionIds.has(id));
  if (sessionRows.length === 0) return null;

  const curIdx = currentReviewId ? sessionRows.indexOf(currentReviewId) : -1;
  if (curIdx >= 0) {
    const nextIdx = Math.max(0, Math.min(sessionRows.length - 1, curIdx + delta));
    return sessionRows[nextIdx];
  }
  if (currentReviewId) {
    const visIdx = visibleRowIds.indexOf(currentReviewId);
    if (visIdx >= 0 && delta > 0) {
      const after = visibleRowIds.slice(visIdx + 1).find((id) => sessionIds.has(id));
      return after ?? sessionRows[sessionRows.length - 1];
    }
    if (visIdx >= 0 && delta < 0) {
      const before = [...visibleRowIds.slice(0, visIdx)]
        .reverse()
        .find((id) => sessionIds.has(id));
      return before ?? sessionRows[0];
    }
  }
  return sessionRows[0];
}
