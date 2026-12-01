import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { TriageStore } from "../TriageStorage";
import {
  isLocalT3Ref,
  normalizeResourceUri,
  Note,
  parseT3ThreadUri,
  sameT3AgentUri,
} from "../model/Note";
import {
  addPeriodIso,
  BUFFER_ROOT_ID,
  computeDerivedNodeStates,
  formatDependsOn,
  formatImportance,
  isArchivedMeta,
  isFrozenMeta,
  isPeriodicDueMeta,
  isPeriodicMeta,
  isPrivateMeta,
  isReviewableItem,
  isSelfAssigneeUri,
  type ItemKind,
  type IssueStatus,
  nextPeriodicDueDate,
  normalizePeriodSpec,
  parseDependsOn,
  parsePeriodDays,
  formatPeriodDays,
  PhaseScale,
  softmaxRescaleImportances,
  TaskItem,
  todayIso,
  TREE_ROOT_ID,
} from "../model/TaskItem";

export type DropPosition = "before" | "into" | "after";

interface StoreRowSummary {
  id: string;
  reviewable: boolean;
}

function getRootMostIds(state: AppViewState, ids: Set<string>): string[] {
  const ordered = state.visibleTreeRows
    .map((r) => r.item.id)
    .filter((id) => ids.has(id));
  return ordered.filter(
    (id) => !ordered.some((other) => other !== id && triage.storage.store.isDescendant(other, id))
  );
}

function getTargetIdsForBulkAction(state: AppViewState, rootMostOnly: boolean): string[] {
  if (state.reviewMode && state.reviewId) return [state.reviewId];
  if (state.selectedIds.size) {
    return rootMostOnly
      ? getRootMostIds(state, state.selectedIds)
      : Array.from(state.selectedIds);
  }
  return state.selectedId ? [state.selectedId] : [];
}

function isEffectivelyPrivateInStore(id: string): boolean {
  const store = triage.storage.store;
  let cur = store.getItem(id);
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (isPrivateMeta(cur.metadata)) return true;
    cur = store.getItem(cur.parentId);
  }
  return false;
}

/**
 * Evaluate visible tree rows & reviewability directly from the live store
 * (projection runs right after root actions finish, so we read the store directly).
 */
function collectStoreTreeRows(
  store: TriageStore,
  hidePrivate: boolean,
  collapsedIds: ReadonlySet<string>
): StoreRowSummary[] {
  const nodesById = new Map<string, TaskItem>();
  const childrenByParent = new Map<string, TaskItem[]>();
  for (const entity of store.find({})) {
    if (!(entity instanceof TaskItem)) continue;
    nodesById.set(entity.id, entity);
    let bucket = childrenByParent.get(entity.parentId);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(entity.parentId, bucket);
    }
    bucket.push(entity);
  }
  for (const [k, list] of childrenByParent.entries()) {
    const sorted = TaskItem.sortByRank(list).filter((item) => !isArchivedMeta(item.metadata));
    childrenByParent.set(
      k,
      hidePrivate ? sorted.filter((item) => !isPrivateMeta(item.metadata)) : sorted
    );
  }

  const derivedMap = computeDerivedNodeStates(nodesById, childrenByParent);
  const rows: StoreRowSummary[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string, ancFrozen: boolean, ancPrivate: boolean) => {
    for (const item of childrenByParent.get(parentId) || []) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      const effPrivate = ancPrivate || isPrivateMeta(item.metadata);
      if (hidePrivate && effPrivate) continue;
      const derived = derivedMap.get(item.id);
      const ownClosed = item.metadata.status === "done" || item.metadata.status === "rejected";
      const effFrozen = !ownClosed && (ancFrozen || Boolean(derived?.frozen ?? isFrozenMeta(item.metadata)));
      const effSettled = !ownClosed && !effFrozen && Boolean(derived?.settled);
      const reviewable =
        !effSettled && isReviewableItem(item.metadata, effFrozen, store.isBlocked(item.id));
      rows.push({ id: item.id, reviewable });
      if (!collapsedIds.has(item.id)) {
        walk(item.id, ancFrozen || isFrozenMeta(item.metadata), effPrivate);
      }
    }
  };
  walk(TREE_ROOT_ID, false, false);
  return rows;
}

function advanceReviewAfterMutation(state: AppViewState, prevRowIdx: number | null): void {
  if (!state.reviewMode) return;
  const rows = collectStoreTreeRows(triage.storage.store, state.hidePrivate, state.collapsedIds);
  const reviewable = rows.filter((r) => r.reviewable);
  if (reviewable.length === 0) {
    state.reviewId = null;
    state.selectedId = null;
    state.selectedIds = new Set();
    state.rangeAnchorId = null;
    state.detailId = null;
    return;
  }
  if (state.reviewId && reviewable.some((r) => r.id === state.reviewId)) {
    state.detailId = state.reviewId;
    return;
  }
  const start = prevRowIdx !== null && prevRowIdx >= 0 ? Math.min(prevRowIdx, rows.length) : 0;
  const next = rows.slice(start).find((r) => r.reviewable) || reviewable[reviewable.length - 1];
  state.reviewId = next.id;
  state.selectedId = next.id;
  state.selectedIds = new Set([next.id]);
  state.rangeAnchorId = next.id;
  state.detailId = next.id;
}

function selectAfterDelete(
  state: AppViewState,
  prevRowIdx: number | null,
  hadDetailOpen: boolean
): void {
  if (state.reviewMode) {
    advanceReviewAfterMutation(state, prevRowIdx);
    return;
  }
  const rows = collectStoreTreeRows(triage.storage.store, state.hidePrivate, state.collapsedIds);
  if (rows.length === 0 || prevRowIdx === null || prevRowIdx < 0) {
    state.selectedId = null;
    state.selectedIds = new Set();
    state.rangeAnchorId = null;
    if (hadDetailOpen) state.detailId = null;
    return;
  }
  const nextIdx = Math.min(prevRowIdx, rows.length - 1);
  const nextId = rows[nextIdx].id;
  state.selectedId = nextId;
  state.selectedIds = new Set([nextId]);
  state.rangeAnchorId = nextId;
  if (hadDetailOpen) state.detailId = nextId;
}

function pruneHiddenPrivateUiState(state: AppViewState, prevRowIdx: number | null = null): void {
  if (!state.hidePrivate) return;
  if (state.detailId && isEffectivelyPrivateInStore(state.detailId)) {
    state.detailId = null;
  }
  if (state.editingId && isEffectivelyPrivateInStore(state.editingId)) {
    state.editingId = null;
  }
  if (state.linkingDep && isEffectivelyPrivateInStore(state.linkingDep.itemId)) {
    state.linkingDep = null;
  }
  if (state.hoveredDepId && isEffectivelyPrivateInStore(state.hoveredDepId)) {
    state.hoveredDepId = null;
  }
  if (state.selectedIds.size) {
    let changed = false;
    const next = new Set<string>();
    for (const id of state.selectedIds) {
      if (isEffectivelyPrivateInStore(id)) changed = true;
      else next.add(id);
    }
    if (changed) state.selectedIds = next;
  }
  if (state.selectedId && isEffectivelyPrivateInStore(state.selectedId)) {
    state.selectedId = state.selectedIds.values().next().value ?? null;
  }
  if (state.rangeAnchorId && isEffectivelyPrivateInStore(state.rangeAnchorId)) {
    state.rangeAnchorId = state.selectedId;
  }
  if (state.reviewMode && state.reviewId && isEffectivelyPrivateInStore(state.reviewId)) {
    advanceReviewAfterMutation(state, prevRowIdx);
  }
}

class TreeActions {
  @action
  addTreeItem(
    state: AppViewState,
    title: string,
    targetId: string | null = null,
    asChild: boolean = false,
    startEditing: boolean = false,
    selectCreated: boolean = true
  ): void {
    const store = triage.storage.store;
    let parentId = TREE_ROOT_ID;
    let insertIdx = -1;

    if (targetId) {
      const target = store.getItem(targetId);
      if (target) {
        if (asChild) {
          parentId = target.id;
          state.collapsedIds.delete(target.id);
          insertIdx = -1;
        } else {
          parentId = target.parentId;
          const siblings = store.childrenOf(parentId);
          const pos = siblings.findIndex((s) => s.id === target.id);
          insertIdx = pos >= 0 ? pos + 1 : -1;
        }
      }
    }

    const siblings = store.childrenOf(parentId);
    const rank = TaskItem.getNewRankAt(siblings, insertIdx);
    const created = TaskItem.create(parentId, title, rank);
    store.insertOne(created);

    if (selectCreated) {
      state.selectedId = created.id;
      state.selectedIds = new Set([created.id]);
      state.rangeAnchorId = created.id;
    }
    if (startEditing) {
      state.editingId = created.id;
    }
  }

  @action
  addBufferItem(_state: AppViewState, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    const store = triage.storage.store;
    const siblings = store.childrenOf(BUFFER_ROOT_ID);
    const rank = TaskItem.getNewRankAt(siblings, 0);
    const created = TaskItem.create(BUFFER_ROOT_ID, clean, rank);
    store.insertOne(created);
  }

  @action
  moveItemsToTree(
    state: AppViewState,
    movingIds: string[],
    targetId: string | null,
    position: DropPosition
  ): void {
    const store = triage.storage.store;
    if (!movingIds.length) return;
    if (
      targetId &&
      (movingIds.includes(targetId) || movingIds.some((id) => store.isDescendant(id, targetId)))
    ) {
      return;
    }

    let destParentId = TREE_ROOT_ID;
    let insertIdx = -1;

    if (targetId) {
      const target = store.getItem(targetId);
      if (target) {
        if (position === "into") {
          destParentId = target.id;
          state.collapsedIds.delete(target.id);
          insertIdx = -1;
        } else {
          destParentId = target.parentId;
          const siblings = store
            .childrenOf(destParentId)
            .filter((s) => !movingIds.includes(s.id));
          const pos = siblings.findIndex((s) => s.id === target.id);
          insertIdx = pos >= 0 ? (position === "before" ? pos : pos + 1) : -1;
        }
      }
    }

    const existingSiblings = store
      .childrenOf(destParentId)
      .filter((s) => !movingIds.includes(s.id));

    const moved: TaskItem[] = [];
    for (const id of movingIds) {
      const item = store.getItem(id);
      if (!item) continue;
      const rank = TaskItem.getNewRankAt(existingSiblings, insertIdx);
      item.replace({ parent_id: destParentId, rank });
      store.updateOne(item);
      existingSiblings.splice(
        insertIdx < 0 || insertIdx > existingSiblings.length ? existingSiblings.length : insertIdx,
        0,
        item
      );
      if (insertIdx >= 0) insertIdx += 1;
      moved.push(item);
    }

    if (moved.length) {
      state.selectedIds = new Set(moved.map((m) => m.id));
      state.selectedId = moved[0].id;
      state.rangeAnchorId = moved[0].id;
    }
  }

  @action
  moveItemsToBuffer(
    state: AppViewState,
    movingIds: string[],
    targetId: string | null,
    position: "before" | "after"
  ): void {
    const store = triage.storage.store;
    if (!movingIds.length) return;
    if (targetId && movingIds.includes(targetId)) return;

    const existing = store
      .childrenOf(BUFFER_ROOT_ID)
      .filter((s) => !movingIds.includes(s.id));
    let insertIdx = -1;
    if (targetId) {
      const pos = existing.findIndex((s) => s.id === targetId);
      if (pos >= 0) insertIdx = position === "before" ? pos : pos + 1;
    }

    for (const id of movingIds) {
      const item = store.getItem(id);
      if (!item) continue;
      const rank = TaskItem.getNewRankAt(existing, insertIdx);
      item.replace({ parent_id: BUFFER_ROOT_ID, rank });
      store.updateOne(item);
      existing.splice(
        insertIdx < 0 || insertIdx > existing.length ? existing.length : insertIdx,
        0,
        item
      );
      if (insertIdx >= 0) insertIdx += 1;
      if (state.selectedIds.has(id)) {
        const next = new Set(state.selectedIds);
        next.delete(id);
        state.selectedIds = next;
      }
      if (state.selectedId === id) state.selectedId = null;
    }
  }

  @action
  renameItem(state: AppViewState, id: string, title: string, stopEditing: boolean = false): void {
    const item = triage.storage.store.getItem(id);
    if (item) {
      item.replace({ title });
      triage.storage.store.updateOne(item);
    }
    if (stopEditing && state.editingId === id) {
      state.editingId = null;
    }
  }

  @action
  startInlineEdit(state: AppViewState, id: string): void {
    state.selectedId = id;
    state.selectedIds = new Set([id]);
    state.rangeAnchorId = id;
    state.editingId = id;
  }

  @action
  finishInlineEdit(state: AppViewState, id: string, rawTitle: string, cancelled: boolean): void {
    if (state.editingId !== id) return;
    state.editingId = null;
    const item = triage.storage.store.getItem(id);
    if (item) {
      const trimmed = rawTitle.trim();
      if ((cancelled && !item.title) || (!trimmed && !item.title)) {
        triage.storage.store.removeSubtree(id);
      } else if (!cancelled) {
        const nextTitle = trimmed || item.title || "Untitled item";
        if (nextTitle !== item.title) {
          item.replace({ title: nextTitle });
          triage.storage.store.updateOne(item);
        }
      }
    }
  }

  @action
  updateNotes(_state: AppViewState, id: string, notes: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    item.replace({ notes });
    triage.storage.store.updateOne(item);
  }

  @action
  toggleCollapsed(state: AppViewState, id: string, force?: boolean): void {
    const isCollapsed = state.collapsedIds.has(id);
    const next = force !== undefined ? force : !isCollapsed;
    if (next === isCollapsed) return;
    if (next) state.collapsedIds.add(id);
    else state.collapsedIds.delete(id);
  }

  @action
  setFreezeState(state: AppViewState, id: string, frozen: boolean, until: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

    const nextMeta = { ...item.metadata };
    const prevUntil = nextMeta["frozen-until"] || "";
    const prevSince = nextMeta["frozen-since"] || "";
    delete nextMeta.frozen;
    delete nextMeta["frozen-until"];
    delete nextMeta["frozen-since"];
    const cleanUntil = until.trim();
    if (frozen || cleanUntil) {
      nextMeta.frozen = "true";
      if (cleanUntil) {
        nextMeta["frozen-until"] = cleanUntil;
        nextMeta["frozen-since"] =
          prevUntil === cleanUntil && prevSince ? prevSince : todayIso();
      }
      delete nextMeta.active;
      delete nextMeta["active-until"];
      delete nextMeta["active-since"];
      delete nextMeta.period;
      delete nextMeta["period-days"];
      delete nextMeta["next-due"];
      delete nextMeta["last-done"];
      delete nextMeta.status;
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  setPeriodicState(
    state: AppViewState,
    id: string,
    period: string,
    nextDue: string,
    periodDays?: string
  ): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

    const nextMeta = { ...item.metadata };
    delete nextMeta.active;
    delete nextMeta["active-until"];
    delete nextMeta["active-since"];

    const norm = normalizePeriodSpec(period);
    if (!norm) {
      delete nextMeta.period;
      delete nextMeta["period-days"];
      delete nextMeta["next-due"];
      delete nextMeta["last-done"];
    } else {
      const cleanDue = nextDue.trim();
      const rawDays = periodDays !== undefined ? periodDays : nextMeta["period-days"];
      const normDays = norm.endsWith("w") ? formatPeriodDays(parsePeriodDays(rawDays)) : "";
      nextMeta.period = norm;
      if (normDays) nextMeta["period-days"] = normDays;
      else delete nextMeta["period-days"];
      nextMeta["next-due"] =
        cleanDue && /^\d{4}-\d{2}-\d{2}$/.test(cleanDue)
          ? cleanDue
          : nextPeriodicDueDate(norm, "", todayIso(), normDays);
      if (!nextMeta["last-done"]) {
        nextMeta["last-done"] = todayIso();
      }
      delete nextMeta.frozen;
      delete nextMeta["frozen-until"];
      delete nextMeta["frozen-since"];
      if (nextMeta.status === "done" || nextMeta.status === "rejected") {
        delete nextMeta.status;
      }
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  completePeriodicOccurrence(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item || !isPeriodicMeta(item.metadata)) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

    const today = todayIso();
    const norm = normalizePeriodSpec(item.metadata.period);
    const nextDue = nextPeriodicDueDate(
      norm,
      item.metadata["next-due"],
      today,
      item.metadata["period-days"]
    );
    const nextMeta = {
      ...item.metadata,
      period: norm,
      "next-due": nextDue,
      "last-done": today,
    };
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  setPhaseScale(state: AppViewState, scale: PhaseScale): void {
    state.phaseScale = scale;
  }

  @action
  setImportance(_state: AppViewState, id: string, value: number): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const clamped = Math.max(0, Math.min(10, Math.round(value * 10) / 10));
    const nextMeta = { ...item.metadata };
    if (clamped > 0) {
      nextMeta.importance = formatImportance(clamped);
    } else {
      delete nextMeta.importance;
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);
  }

  @action
  setImportanceSelected(state: AppViewState, value: number): void {
    const clamped = Math.max(0, Math.min(10, Math.round(value * 10) / 10));
    for (const id of getTargetIdsForBulkAction(state, false)) {
      const item = triage.storage.store.getItem(id);
      if (!item) continue;
      const nextMeta = { ...item.metadata };
      if (clamped > 0) nextMeta.importance = formatImportance(clamped);
      else delete nextMeta.importance;
      item.replace({ metadata: nextMeta });
      triage.storage.store.updateOne(item);
    }
  }

  /**
   * Softmax-rescale importance of focused items (ready / in-progress / periodic,
   * falling back to all non-frozen open items with importance set) so their sum
   * equals `targetSum` (default 10.0).
   */
  @action
  rescaleImportances(state: AppViewState, targetSum: number = 10.0): void {
    const store = triage.storage.store;
    const rows = state.visibleTreeRows;
    const focused = rows.filter(
      (r) =>
        (r.item.isReady || r.item.isInProgress || r.item.isPeriodicSelf) &&
        !r.item.isDone &&
        !r.item.isRejected &&
        r.item.importance > 0
    );
    const pool =
      focused.length > 0
        ? focused
        : rows.filter(
            (r) => !r.effFrozen && !r.item.isDone && !r.item.isRejected && r.item.importance > 0
          );
    if (pool.length === 0) return;

    const rescaled = softmaxRescaleImportances(
      pool.map((r) => ({ id: r.item.id, value: r.item.importance })),
      targetSum
    );
    for (const [id, nextVal] of rescaled.entries()) {
      const item = store.getItem(id);
      if (!item) continue;
      item.replace({ metadata: { ...item.metadata, importance: formatImportance(nextVal) } });
      store.updateOne(item);
    }
  }

  @action
  toggleFreezeItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    this.setFreezeState(state, id, !isFrozenMeta(item.metadata), "");
  }

  @action
  togglePeriodicItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (isPeriodicDueMeta(item.metadata)) {
      this.completePeriodicOccurrence(state, id);
    } else if (isPeriodicMeta(item.metadata)) {
      this.setPeriodicState(state, id, "", "");
    } else {
      this.setPeriodicState(state, id, "2w", addPeriodIso("2w", todayIso()));
    }
  }

  @action
  toggleFreezeSelected(state: AppViewState): void {
    for (const id of getTargetIdsForBulkAction(state, true)) {
      this.toggleFreezeItem(state, id);
    }
  }

  @action
  togglePeriodicSelected(state: AppViewState): void {
    for (const id of getTargetIdsForBulkAction(state, true)) {
      this.togglePeriodicItem(state, id);
    }
  }

  @action
  setPrivateState(state: AppViewState, id: string, isPrivate: boolean): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

    const nextMeta = { ...item.metadata };
    if (isPrivate) nextMeta.private = "true";
    else delete nextMeta.private;
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (isPrivate && state.hidePrivate) {
      pruneHiddenPrivateUiState(state, prevIdx);
    }
  }

  @action
  setItemKind(state: AppViewState, id: string, kind: ItemKind): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;
    const nextMeta = { ...item.metadata };
    delete nextMeta.container;
    if (kind === "project") {
      nextMeta.kind = "project";
    } else {
      delete nextMeta.kind;
      delete nextMeta["t3-project-id"];
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  setProjectT3Id(_state: AppViewState, id: string, t3ProjectId: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const nextMeta = { ...item.metadata };
    const clean = t3ProjectId.trim();
    if (clean) nextMeta["t3-project-id"] = clean;
    else delete nextMeta["t3-project-id"];
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);
  }

  @action
  setIssueStatus(state: AppViewState, id: string, status: IssueStatus): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;
    const nextMeta = { ...item.metadata };
    if (!status) {
      delete nextMeta.status;
    } else {
      nextMeta.status = status;
      delete nextMeta.frozen;
      delete nextMeta["frozen-until"];
      delete nextMeta["frozen-since"];
      if (status === "done" || status === "rejected") {
        delete nextMeta.active;
        delete nextMeta["active-until"];
        delete nextMeta["active-since"];
        if (status === "rejected") {
          delete nextMeta.period;
          delete nextMeta["period-days"];
          delete nextMeta["next-due"];
          delete nextMeta["last-done"];
        }
      }
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  setDoneState(state: AppViewState, id: string, done: boolean): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (done) this.setIssueStatus(state, id, "done");
    else if (item.metadata.status === "done") this.setIssueStatus(state, id, "");
  }

  @action
  setRejectedState(state: AppViewState, id: string, rejected: boolean): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (rejected) this.setIssueStatus(state, id, "rejected");
    else if (item.metadata.status === "rejected") this.setIssueStatus(state, id, "");
  }

  @action
  toggleReadyItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    this.setIssueStatus(state, id, item.metadata.status === "ready" ? "" : "ready");
  }

  @action
  toggleDoneItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (isPeriodicMeta(item.metadata)) {
      this.completePeriodicOccurrence(state, id);
      return;
    }
    this.setIssueStatus(state, id, item.metadata.status === "done" ? "" : "done");
  }

  @action
  toggleRejectItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    this.setIssueStatus(state, id, item.metadata.status === "rejected" ? "" : "rejected");
  }

  @action
  togglePrivateItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    this.setPrivateState(state, id, !isPrivateMeta(item.metadata));
  }

  @action
  togglePrivateSelected(state: AppViewState): void {
    for (const id of getTargetIdsForBulkAction(state, true)) {
      this.togglePrivateItem(state, id);
    }
  }

  @action
  toggleHidePrivate(state: AppViewState, force?: boolean): void {
    const next = force !== undefined ? force : !state.hidePrivate;
    if (next === state.hidePrivate) return;
    const prevIdx =
      state.reviewMode && state.reviewId
        ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
        : null;
    state.hidePrivate = next;
    if (next) {
      pruneHiddenPrivateUiState(state, prevIdx);
    }
  }

  @action
  toggleShowArchive(state: AppViewState, force?: boolean): void {
    state.showArchive = force !== undefined ? force : !state.showArchive;
  }

  @action
  setArchivedState(state: AppViewState, id: string, archived: boolean): void {
    if (archived) {
      this.archiveItems(state, [id]);
      return;
    }
    const store = triage.storage.store;
    const item = store.getItem(id);
    if (!item) return;

    const isArchivedInStore = (itemId: string): boolean => {
      let cur = store.getItem(itemId);
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.id !== id && isArchivedMeta(cur.metadata)) return true;
        cur = store.getItem(cur.parentId);
      }
      return false;
    };

    const changes: Change[] = [];
    const seenChangeIds = new Set<string>();
    const nextMeta = { ...item.metadata };
    delete nextMeta.archived;
    delete nextMeta["archived-at"];

    const uri = nextMeta.assignee || "";
    if (uri && !isSelfAssigneeUri(uri)) {
      const occupiedElsewhere = Array.from(store.find({})).some(
        (ent) =>
          ent instanceof TaskItem &&
          ent.id !== item.id &&
          !isArchivedInStore(ent.id) &&
          Boolean(ent.metadata.assignee) &&
          sameT3AgentUri(ent.metadata.assignee, uri, state.t3EnvironmentId)
      );
      if (occupiedElsewhere) {
        delete nextMeta.assignee;
        delete nextMeta["assignee-title"];
        delete nextMeta["assignee-pending"];
      } else {
        for (const bufNote of store.notesOf(BUFFER_ROOT_ID)) {
          if (
            !seenChangeIds.has(bufNote.id) &&
            bufNote.url &&
            sameT3AgentUri(bufNote.url, uri, state.t3EnvironmentId)
          ) {
            seenChangeIds.add(bufNote.id);
            changes.push(Change.delete(bufNote));
          }
        }
      }
    }

    const updated = item.copy();
    updated.replace({ metadata: nextMeta });
    changes.push(item.changeFrom(updated));
    store.applyDelta(Delta.fromChanges(changes));
  }

  @action
  archiveItems(state: AppViewState, ids: readonly string[]): number {
    const store = triage.storage.store;
    const nowIso = new Date().toISOString();
    const idSet = new Set(ids);
    const changes: Change[] = [];
    const newlyArchivedRootIds = new Set<string>();

    for (const id of idSet) {
      const item = store.getItem(id);
      if (!item || isArchivedMeta(item.metadata)) continue;
      newlyArchivedRootIds.add(item.id);
      const updated = item.copy();
      updated.replace({
        metadata: {
          ...item.metadata,
          archived: "true",
          "archived-at": nowIso,
        },
      });
      changes.push(item.changeFrom(updated));
    }

    if (changes.length === 0) return 0;

    // Helper reflecting post-archive state before applying the delta
    const willBeArchived = (itemId: string): boolean => {
      let cur = store.getItem(itemId);
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (newlyArchivedRootIds.has(cur.id) || isArchivedMeta(cur.metadata)) return true;
        cur = store.getItem(cur.parentId);
      }
      return false;
    };

    // Collect every item newly swept into the archive (including nested descendants)
    const sweptItems: TaskItem[] = [];
    const collectSubtree = (root: TaskItem) => {
      sweptItems.push(root);
      for (const kid of store.childrenOf(root.id)) {
        if (!isArchivedMeta(kid.metadata)) {
          collectSubtree(kid);
        }
      }
    };
    for (const rootId of newlyArchivedRootIds) {
      const root = store.getItem(rootId);
      if (root) collectSubtree(root);
    }

    // Return any swept non-human T3 agents to the Buffer (archive-assigned agents are not occupied)
    const existingBufNotes = store.notesOf(BUFFER_ROOT_ID);
    let nextBufRank = existingBufNotes.length > 0 ? existingBufNotes[0].rank / 2 : 1;
    const returnedUris: string[] = [];

    for (const swept of sweptItems) {
      const rawUri = swept.metadata.assignee || "";
      if (!rawUri || isSelfAssigneeUri(rawUri)) continue;
      const normUri = normalizeResourceUri(rawUri, state.t3EnvironmentId);
      if (!normUri) continue;

      if (returnedUris.some((u) => sameT3AgentUri(u, normUri, state.t3EnvironmentId))) {
        continue;
      }

      const ref = parseT3ThreadUri(normUri);
      const live =
        ref && isLocalT3Ref(ref, state.t3EnvironmentId)
          ? state.t3ThreadsById.get(ref.threadId) ?? null
          : null;
      if (live && (live.settled || live.archived)) continue;

      const stillOccupiedActive = Array.from(store.find({})).some(
        (ent) =>
          ent instanceof TaskItem &&
          !willBeArchived(ent.id) &&
          Boolean(ent.metadata.assignee) &&
          sameT3AgentUri(ent.metadata.assignee, normUri, state.t3EnvironmentId)
      );
      if (stillOccupiedActive) continue;

      const alreadyInBuf = existingBufNotes.some(
        (n) => n.url && sameT3AgentUri(n.url, normUri, state.t3EnvironmentId)
      );
      if (alreadyInBuf) continue;

      const title =
        (live?.title && live.title !== "New thread" ? live.title : "") ||
        swept.metadata["assignee-title"] ||
        live?.title ||
        "";
      const note = Note.create({
        parentId: BUFFER_ROOT_ID,
        rank: nextBufRank,
        text: title,
        url: normUri,
      });
      nextBufRank = nextBufRank / 2;
      returnedUris.push(normUri);
      changes.push(Change.create(note));
    }

    const prevIdx =
      state.reviewMode && state.reviewId
        ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
        : null;

    store.applyDelta(Delta.fromChanges(changes));

    const isArchivedNow = (itemId: string): boolean => {
      let cur = store.getItem(itemId);
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (isArchivedMeta(cur.metadata)) return true;
        cur = store.getItem(cur.parentId);
      }
      return false;
    };

    const nextSelected = new Set(
      Array.from(state.selectedIds).filter((sid) => !isArchivedNow(sid))
    );
    state.selectedIds = nextSelected;
    if (state.selectedId && isArchivedNow(state.selectedId)) {
      state.selectedId = nextSelected.size ? Array.from(nextSelected)[0] : null;
    }
    if (state.rangeAnchorId && isArchivedNow(state.rangeAnchorId)) {
      state.rangeAnchorId = state.selectedId;
    }
    if (state.editingId && isArchivedNow(state.editingId)) {
      state.editingId = null;
    }
    if (state.linkingDep && isArchivedNow(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.detailId && isArchivedNow(state.detailId) && !state.showArchive) {
      state.detailId = null;
    }
    if (state.reviewMode && state.reviewId && isArchivedNow(state.reviewId)) {
      advanceReviewAfterMutation(state, prevIdx);
    }
    return newlyArchivedRootIds.size;
  }

  @action
  setMetaEntry(state: AppViewState, id: string, key: string, value: string): void {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (cleanKey === "frozen") {
      this.setFreezeState(state, id, value !== "false", "");
      return;
    }
    if (cleanKey === "frozen-until") {
      this.setFreezeState(state, id, true, value);
      return;
    }
    if (cleanKey === "period") {
      this.setPeriodicState(state, id, value, item.metadata["next-due"] || "");
      return;
    }
    if (cleanKey === "next-due") {
      this.setPeriodicState(state, id, item.metadata.period || "2w", value);
      return;
    }
    if (cleanKey === "private") {
      this.setPrivateState(state, id, value !== "false");
      return;
    }
    if (cleanKey === "kind") {
      this.setItemKind(state, id, value.trim().toLowerCase() === "project" ? "project" : "issue");
      return;
    }
    if (cleanKey === "archived") {
      this.setArchivedState(state, id, value !== "false");
      return;
    }
    if (cleanKey === "importance") {
      const n = Number.parseFloat(value);
      this.setImportance(state, id, Number.isFinite(n) ? n : 0);
      return;
    }
    item.replace({ metadata: { ...item.metadata, [cleanKey]: value.trim() || "true" } });
    triage.storage.store.updateOne(item);
  }

  @action
  deleteMetaEntry(_state: AppViewState, id: string, key: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const nextMeta = { ...item.metadata };
    delete nextMeta[key];
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);
  }

  @action
  deleteItem(state: AppViewState, id: string): void {
    const prevIdx = state.visibleTreeRows.findIndex((r) => r.item.id === id);
    const hadDetailOpen = state.detailId === id;
    const wasTreeRow = prevIdx >= 0;

    triage.storage.store.removeSubtree(id);
    if (state.detailId === id) state.detailId = null;
    if (state.linkingDep?.itemId === id) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.reviewMode && state.reviewId === id) {
      state.reviewId = null;
    }

    if (wasTreeRow) {
      selectAfterDelete(state, prevIdx, hadDetailOpen);
    }
  }

  @action
  deleteSelectedTreeItems(state: AppViewState): void {
    const ids = getRootMostIds(state, state.selectedIds);
    if (!ids.length) return;
    const firstIdx = state.visibleTreeRows.findIndex((r) => ids.includes(r.item.id));
    const hadDetailOpen = Boolean(state.detailId && ids.includes(state.detailId));

    for (const id of ids) {
      triage.storage.store.removeSubtree(id);
    }
    if (state.linkingDep && ids.includes(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.reviewId && ids.includes(state.reviewId)) {
      state.reviewId = null;
    }
    if (hadDetailOpen) state.detailId = null;

    selectAfterDelete(state, firstIdx >= 0 ? firstIdx : null, hadDetailOpen);
  }

  @action
  addDependency(state: AppViewState, itemId: string, dependsOnId: string): boolean {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    const dep = store.getItem(dependsOnId);
    if (!item || !dep) return false;
    if (store.wouldCreateDepCycle(itemId, dependsOnId)) return false;

    const current = parseDependsOn(item.metadata);
    if (current.includes(dependsOnId)) return true;

    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

    const nextMeta = {
      ...item.metadata,
      "depends-on": formatDependsOn([...current, dependsOnId]),
    };
    item.replace({ metadata: nextMeta });
    store.updateOne(item);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
    }
    return true;
  }

  @action
  removeDependency(_state: AppViewState, itemId: string, dependsOnId: string): void {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    if (!item) return;
    const current = parseDependsOn(item.metadata);
    if (!current.includes(dependsOnId)) return;

    const next = current.filter((id) => id !== dependsOnId);
    const nextMeta = { ...item.metadata };
    if (next.length) nextMeta["depends-on"] = formatDependsOn(next);
    else delete nextMeta["depends-on"];
    item.replace({ metadata: nextMeta });
    store.updateOne(item);
  }

  @action
  startLinkingDep(state: AppViewState, itemId: string, mode: "depends-on" | "blocks"): void {
    state.linkingDep = { itemId, mode };
    state.hoveredDepId = null;
    state.selectedId = itemId;
    state.selectedIds = new Set([itemId]);
    state.rangeAnchorId = itemId;
  }

  @action
  cancelLinkingDep(state: AppViewState): void {
    state.linkingDep = null;
    state.hoveredDepId = null;
  }

  @action
  applyLinkingDep(state: AppViewState, targetId: string, keepOpen: boolean = false): void {
    const link = state.linkingDep;
    if (!link) return;
    if (targetId === link.itemId) {
      if (!keepOpen) {
        state.linkingDep = null;
        state.hoveredDepId = null;
      }
      return;
    }

    const dependentId = link.mode === "depends-on" ? link.itemId : targetId;
    const blockerId = link.mode === "depends-on" ? targetId : link.itemId;
    const dependent = triage.storage.store.getItem(dependentId);
    if (dependent) {
      const existing = parseDependsOn(dependent.metadata);
      if (existing.includes(blockerId)) {
        this.removeDependency(state, dependentId, blockerId);
      } else {
        this.addDependency(state, dependentId, blockerId);
      }
    }

    if (!keepOpen) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
  }

  @action
  setHoveredDepId(state: AppViewState, id: string | null): void {
    state.hoveredDepId = id;
  }

  @action
  jumpToItem(state: AppViewState, id: string): void {
    const store = triage.storage.store;
    const item = store.getItem(id);
    if (!item) return;

    let cur = store.getItem(item.parentId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      state.collapsedIds.delete(cur.id);
      cur = store.getItem(cur.parentId);
    }

    state.selectedId = id;
    state.selectedIds = new Set([id]);
    state.rangeAnchorId = id;
    state.detailId = id;
    state.hoveredDepId = null;
  }

  @action
  clearSelection(state: AppViewState): void {
    state.selectedId = null;
    state.selectedIds = new Set();
    state.rangeAnchorId = null;
    if (!state.reviewMode) state.detailId = null;
    state.hoveredDepId = null;
  }

  @action
  selectSingle(state: AppViewState, id: string, openDetail: boolean): void {
    state.selectedId = id;
    state.selectedIds = new Set([id]);
    state.rangeAnchorId = id;
    if (state.reviewMode) {
      const row = state.visibleTreeRows.find((r) => r.item.id === id);
      if (row && row.reviewable) state.reviewId = id;
    }
    if (openDetail) state.detailId = id;
  }

  @action
  toggleSelect(state: AppViewState, id: string): void {
    const next = new Set(state.selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    state.selectedIds = next;
    state.selectedId = id;
    state.rangeAnchorId = id;
  }

  @action
  selectRange(state: AppViewState, fromId: string, toId: string): void {
    const rows = state.visibleTreeRows;
    const i1 = rows.findIndex((r) => r.item.id === fromId);
    const i2 = rows.findIndex((r) => r.item.id === toId);
    if (i1 < 0 || i2 < 0) return;
    const lo = Math.min(i1, i2);
    const hi = Math.max(i1, i2);
    const next = new Set<string>();
    for (let i = lo; i <= hi; i++) next.add(rows[i].item.id);
    state.selectedIds = next;
    state.selectedId = toId;
  }

  @action
  openDetail(state: AppViewState, id: string): void {
    state.detailId = id;
  }

  @action
  closeDetail(state: AppViewState): void {
    state.detailId = null;
  }

  @action
  toggleBufferCollapsed(state: AppViewState, force?: boolean): void {
    state.bufferCollapsed = force !== undefined ? force : !state.bufferCollapsed;
  }

  @action
  setBufferWidth(state: AppViewState, width: number): void {
    state.bufferWidth = width;
  }

  @action
  setReviewMode(state: AppViewState, on: boolean): void {
    state.reviewMode = on;
    if (on) {
      // Unfold non-frozen branches locally so active/pending items aren't hidden during review
      const store = triage.storage.store;
      const expand = (parentId: string, ancFrozen: boolean, ancPrivate: boolean) => {
        for (const item of store.childrenOf(parentId)) {
          if (isArchivedMeta(item.metadata)) continue;
          const effPrivate = ancPrivate || isPrivateMeta(item.metadata);
          if (state.hidePrivate && effPrivate) continue;
          const effFrozen = ancFrozen || isFrozenMeta(item.metadata);
          if (!effFrozen) {
            state.collapsedIds.delete(item.id);
            expand(item.id, effFrozen, effPrivate);
          }
        }
      };
      expand(TREE_ROOT_ID, false, false);

      // Pick current selection if reviewable, otherwise first reviewable item
      const rows = collectStoreTreeRows(store, state.hidePrivate, state.collapsedIds);
      const selRow = state.selectedId ? rows.find((r) => r.id === state.selectedId) : null;
      if (selRow && selRow.reviewable) {
        state.reviewId = selRow.id;
        state.selectedId = selRow.id;
        state.selectedIds = new Set([selRow.id]);
        state.rangeAnchorId = selRow.id;
        state.detailId = selRow.id;
      } else {
        advanceReviewAfterMutation(state, 0);
      }
    } else {
      state.reviewId = null;
      state.detailId = null;
    }
  }

  @action
  stepReview(state: AppViewState, delta: number): void {
    if (!state.reviewMode) return;
    const rev = state.reviewableRows;
    if (!rev.length) {
      state.reviewId = null;
      state.detailId = null;
      return;
    }
    const curIdx = rev.findIndex((r) => r.item.id === state.reviewId);
    const nextIdx =
      curIdx < 0 ? 0 : Math.max(0, Math.min(rev.length - 1, curIdx + delta));
    const nextId = rev[nextIdx].item.id;
    state.reviewId = nextId;
    state.selectedId = nextId;
    state.selectedIds = new Set([nextId]);
    state.rangeAnchorId = nextId;
    state.detailId = nextId;
  }
}

export const treeActions = new TreeActions();
