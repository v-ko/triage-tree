import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import {
  addDaysIso,
  BUFFER_ROOT_ID,
  formatDependsOn,
  isActiveMeta,
  isActiveRipenedMeta,
  isFrozenMeta,
  isFrozenRipenedMeta,
  isPrivateMeta,
  isReviewableItem,
  parseDependsOn,
  TaskItem,
  TREE_ROOT_ID,
} from "../model/TaskItem";

export type DropPosition = "before" | "into" | "after";

function getRootMostIds(state: AppViewState, ids: Set<string>): string[] {
  const ordered = state.visibleTreeRows
    .map((r) => r.item.id)
    .filter((id) => ids.has(id));
  return ordered.filter(
    (id) => !ordered.some((other) => other !== id && triage.storage.store.isDescendant(other, id))
  );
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
    const first = state.selectedIds.values().next().value ?? null;
    state.selectedId = first;
  }
  if (state.rangeAnchorId && isEffectivelyPrivateInStore(state.rangeAnchorId)) {
    state.rangeAnchorId = state.selectedId;
  }
  if (state.reviewMode && state.reviewId && isEffectivelyPrivateInStore(state.reviewId)) {
    advanceReviewAfterMutation(state, prevRowIdx);
  }
}

function advanceReviewAfterMutation(state: AppViewState, prevRowIdx: number | null): void {
  if (!state.reviewMode) return;
  // Re-evaluate directly from the live store because projection runs right after this root action
  const store = triage.storage.store;
  const rows: { id: string; reviewable: boolean }[] = [];
  const walk = (parentId: string, ancFrozen: boolean, ancPrivate: boolean) => {
    for (const item of store.childrenOf(parentId)) {
      const effPrivate = ancPrivate || isPrivateMeta(item.metadata);
      if (state.hidePrivate && effPrivate) continue;
      const effFrozen = ancFrozen || isFrozenMeta(item.metadata);
      const reviewable = isReviewableItem(item.metadata, effFrozen, store.isBlocked(item.id));
      rows.push({ id: item.id, reviewable });
      if (!item.collapsed) walk(item.id, effFrozen, effPrivate);
    }
  };
  walk(TREE_ROOT_ID, false, false);

  const reviewable = rows.filter((r) => r.reviewable);
  if (reviewable.length === 0) {
    state.reviewId = null;
    state.detailId = null;
    return;
  }
  if (state.reviewId && reviewable.some((r) => r.id === state.reviewId)) {
    state.detailId = state.reviewId;
    return;
  }
  const start = prevRowIdx !== null && prevRowIdx >= 0 ? prevRowIdx : 0;
  const next = rows.slice(start).find((r) => r.reviewable) || reviewable[reviewable.length - 1];
  state.reviewId = next.id;
  state.selectedId = next.id;
  state.selectedIds = new Set([next.id]);
  state.rangeAnchorId = next.id;
  state.detailId = next.id;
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
          if (target.collapsed) {
            target.replace({ collapsed: false });
            store.updateOne(target);
          }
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
          if (target.collapsed) {
            target.replace({ collapsed: false });
            store.updateOne(target);
          }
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
  toggleCollapsed(_state: AppViewState, id: string, force?: boolean): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const next = force !== undefined ? force : !item.collapsed;
    if (next === item.collapsed) return;
    item.replace({ collapsed: next });
    triage.storage.store.updateOne(item);
  }

  @action
  setFreezeState(state: AppViewState, id: string, frozen: boolean, until: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === id)
      : null;

    const nextMeta = { ...item.metadata };
    delete nextMeta.frozen;
    delete nextMeta["frozen-until"];
    const cleanUntil = until.trim();
    if (frozen || cleanUntil) {
      nextMeta.frozen = "true";
      if (cleanUntil) nextMeta["frozen-until"] = cleanUntil;
      delete nextMeta.active;
      delete nextMeta["active-until"];
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode && state.reviewId === id && isFrozenMeta(nextMeta) && !isFrozenRipenedMeta(nextMeta)) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  setActiveState(state: AppViewState, id: string, active: boolean, until: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === id)
      : null;

    const nextMeta = { ...item.metadata };
    delete nextMeta.active;
    delete nextMeta["active-until"];
    const cleanUntil = until.trim();
    if (active || cleanUntil) {
      nextMeta.active = "true";
      nextMeta["active-until"] = cleanUntil || addDaysIso(14);
      delete nextMeta.frozen;
      delete nextMeta["frozen-until"];
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (state.reviewMode && state.reviewId === id && isActiveMeta(nextMeta) && !isActiveRipenedMeta(nextMeta)) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  toggleFreezeItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (isFrozenMeta(item.metadata)) {
      this.setFreezeState(state, id, false, "");
    } else {
      this.setFreezeState(state, id, true, "");
    }
  }

  @action
  toggleActiveItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    if (isActiveMeta(item.metadata) && !isActiveRipenedMeta(item.metadata)) {
      this.setActiveState(state, id, false, "");
    } else {
      this.setActiveState(state, id, true, addDaysIso(14));
    }
  }

  @action
  toggleFreezeSelected(state: AppViewState): void {
    const ids =
      state.reviewMode && state.reviewId
        ? [state.reviewId]
        : state.selectedIds.size
          ? getRootMostIds(state, state.selectedIds)
          : state.selectedId
            ? [state.selectedId]
            : [];
    for (const id of ids) this.toggleFreezeItem(state, id);
  }

  @action
  toggleActiveSelected(state: AppViewState): void {
    const ids =
      state.reviewMode && state.reviewId
        ? [state.reviewId]
        : state.selectedIds.size
          ? getRootMostIds(state, state.selectedIds)
          : state.selectedId
            ? [state.selectedId]
            : [];
    for (const id of ids) this.toggleActiveItem(state, id);
  }

  @action
  setPrivateState(state: AppViewState, id: string, isPrivate: boolean): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === id)
      : null;

    const nextMeta = { ...item.metadata };
    if (isPrivate) {
      nextMeta.private = "true";
    } else {
      delete nextMeta.private;
    }
    item.replace({ metadata: nextMeta });
    triage.storage.store.updateOne(item);

    if (isPrivate && state.hidePrivate) {
      pruneHiddenPrivateUiState(state, prevIdx);
    }
  }

  @action
  togglePrivateItem(state: AppViewState, id: string): void {
    const item = triage.storage.store.getItem(id);
    if (!item) return;
    this.setPrivateState(state, id, !isPrivateMeta(item.metadata));
  }

  @action
  togglePrivateSelected(state: AppViewState): void {
    const ids =
      state.reviewMode && state.reviewId
        ? [state.reviewId]
        : state.selectedIds.size
          ? getRootMostIds(state, state.selectedIds)
          : state.selectedId
            ? [state.selectedId]
            : [];
    for (const id of ids) this.togglePrivateItem(state, id);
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
    try {
      window.localStorage.setItem("triage-tree:hidePrivate", next ? "true" : "false");
    } catch {
      // Ignore storage errors (e.g. private browsing)
    }
    if (next) {
      pruneHiddenPrivateUiState(state, prevIdx);
    }
  }

  @action
  setMetaEntry(state: AppViewState, id: string, key: string, value: string): void {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    if (cleanKey === "frozen") {
      this.setFreezeState(state, id, value !== "false", "");
      return;
    }
    if (cleanKey === "frozen-until") {
      this.setFreezeState(state, id, true, value);
      return;
    }
    if (cleanKey === "active") {
      this.setActiveState(state, id, value !== "false", addDaysIso(14));
      return;
    }
    if (cleanKey === "active-until") {
      this.setActiveState(state, id, true, value);
      return;
    }
    if (cleanKey === "private") {
      this.setPrivateState(state, id, value !== "false");
      return;
    }
    const item = triage.storage.store.getItem(id);
    if (!item) return;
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
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === id)
      : null;
    triage.storage.store.removeSubtree(id);
    if (state.detailId === id) state.detailId = null;
    if (state.linkingDep?.itemId === id) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.reviewMode && state.reviewId === id) {
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  deleteSelectedTreeItems(state: AppViewState): void {
    const ids = getRootMostIds(state, state.selectedIds);
    for (const id of ids) {
      triage.storage.store.removeSubtree(id);
    }
    if (state.linkingDep && ids.includes(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    state.selectedIds = new Set();
    state.selectedId = null;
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
      ? state.visibleTreeRows.findIndex((r) => r.item.id === itemId)
      : null;

    const nextMeta = {
      ...item.metadata,
      "depends-on": formatDependsOn([...current, dependsOnId]),
    };
    item.replace({ metadata: nextMeta });
    store.updateOne(item);

    if (state.reviewMode && state.reviewId === itemId && store.isBlocked(itemId)) {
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
    if (next.length) {
      nextMeta["depends-on"] = formatDependsOn(next);
    } else {
      delete nextMeta["depends-on"];
    }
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

    // Expand collapsed ancestors so the target row is visible in the tree
    let cur = store.getItem(item.parentId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.collapsed) {
        cur.replace({ collapsed: false });
        store.updateOne(cur);
      }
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
      // Unfold non-frozen branches so active items aren't hidden during review
      const store = triage.storage.store;
      const expand = (parentId: string, ancFrozen: boolean, ancPrivate: boolean) => {
        for (const item of store.childrenOf(parentId)) {
          const effPrivate = ancPrivate || isPrivateMeta(item.metadata);
          if (state.hidePrivate && effPrivate) continue;
          const effFrozen = ancFrozen || isFrozenMeta(item.metadata);
          if (!effFrozen) {
            if (item.collapsed) {
              item.replace({ collapsed: false });
              store.updateOne(item);
            }
            expand(item.id, effFrozen, effPrivate);
          }
        }
      };
      expand(TREE_ROOT_ID, false, false);

      // Pick current selection if reviewable, otherwise first reviewable item
      const rows = state.visibleTreeRows;
      const selRow = state.selectedId ? rows.find((r) => r.item.id === state.selectedId) : null;
      if (selRow && selRow.reviewable) {
        state.reviewId = selRow.item.id;
        state.detailId = selRow.item.id;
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
