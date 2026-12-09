import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState, type ImportancePreviewState } from "../AppViewState";
import { triage } from "../facade";
import { AnyTreeNode } from "../TriageStorage";
import { Folder } from "../model/Folder";
import {
  joinNoteTitleAndBody,
  Note,
  splitNoteTitleAndBody,
} from "../model/Note";
import type { PriorityFormulaId } from "../model/priorityScore";
import {
  clearSelectionState,
  pruneSelection,
  selectRangeInOrder,
  setMultiSelection,
  setSingleSelection,
  toggleSelectionItem,
} from "../model/selection";
import {
  addDaysIso,
  BUFFER_ROOT_ID,
  clampTomatoes,
  formatPeriodDays,
  isFrozenTask,
  type IssueStatus,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  parsePeriodDays,
  PriorityHorizon,
  TaskItem,
  todayIso,
  TREE_ROOT_ID,
} from "../model/TaskItem";
import { resolveSurvivingNeighborId } from "../model/reviewSession";
import { TreeNode } from "../model/TreeNode";
import { archiveActions } from "./archive";
import { dependencyActions } from "./dependencies";
import { type DetailDraft, detailActions, type EditableItemKind } from "./detail";
import { periodicActions } from "./periodic";
import { priorityActions } from "./priority";
import {
  advanceReviewAfterMutation,
  captureReviewSnapshot,
  collectStoreReviewAgenda,
  reconcileReviewSelection,
  reviewActions,
} from "./review";
import {
  ensureIssueOrFolderInStore,
  ensureTaskItemInStore,
  pendingDispatchChangesForStatus,
  pruneHiddenPrivateUiState,
} from "./treeHelpers";

export {
  captureReviewSnapshot,
  ensureIssueOrFolderInStore,
  ensureTaskItemInStore,
  reconcileReviewSelection,
  type DetailDraft,
  type EditableItemKind,
};

export type DropPosition = "before" | "into" | "after";

function getRootMostIds(state: AppViewState, ids: Set<string>): string[] {
  const ordered = state.visibleTreeRows
    .map((r) => r.item.id)
    .filter((id) => ids.has(id));
  return ordered.filter(
    (id) => !ordered.some((other) => other !== id && triage.storage.store.isDescendant(other, id))
  );
}

function getTargetIdsForBulkAction(state: AppViewState, rootMostOnly: boolean): string[] {
  if (state.selectedIds.size) {
    return rootMostOnly
      ? getRootMostIds(state, state.selectedIds)
      : Array.from(state.selectedIds);
  }
  return state.selectedId ? [state.selectedId] : [];
}

function selectSurvivingTreeNeighbor(
  state: AppViewState,
  prevRowIds: readonly string[],
  anchorRowId: string | null,
  hadDetailOpen: boolean
): void {
  const agenda = collectStoreReviewAgenda(
    triage.storage.store,
    state.hidePrivate,
    state.collapsedIds
  );
  const nextId = resolveSurvivingNeighborId(
    agenda.rows.map((r) => r.id),
    prevRowIds,
    anchorRowId
  );
  if (!nextId) {
    clearSelectionState(state);
    return;
  }
  setSingleSelection(state, nextId, { openDetail: hadDetailOpen });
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
      const target = store.getNode(targetId);
      if (target) {
        if (asChild) {
          parentId = target.id;
          state.collapsedIds.delete(target.id);
          insertIdx = -1;
        } else {
          parentId = target.parentId;
          const siblings = store.treeChildrenOf(parentId).filter((s) => !(s instanceof Note && s.url));
          const pos = siblings.findIndex((s) => s.id === target.id);
          insertIdx = pos >= 0 ? pos + 1 : -1;
        }
      }
    }

    const siblings = store.treeChildrenOf(parentId).filter((s) => !(s instanceof Note && s.url));
    const rank = TreeNode.getNewRankAt(siblings, insertIdx);
    const created = Note.create({ parentId, rank, text: title });
    store.insertOne(created);

    if (selectCreated) {
      setSingleSelection(state, created.id);
    }
    if (startEditing) {
      state.editingId = created.id;
    }
  }

  @action
  pasteNotesAsChildren(
    state: AppViewState,
    texts: string[],
    targetParentId: string | null = null
  ): Note[] {
    const cleanTexts = texts.map((t) => t.trim()).filter((t) => t.length > 0);
    if (cleanTexts.length === 0) return [];

    const store = triage.storage.store;
    let parentId = TREE_ROOT_ID;
    if (targetParentId) {
      const target = store.getNode(targetParentId);
      if (target && target.parentId !== BUFFER_ROOT_ID && !target.archivedAt) {
        parentId = target.id;
        state.collapsedIds.delete(target.id);
      }
    }

    const siblings: Array<{ rank: number }> = store
      .treeChildrenOf(parentId)
      .filter((s) => !(s instanceof Note && s.url));

    const changes: Change[] = [];
    const created: Note[] = [];
    for (const text of cleanTexts) {
      const rank = TreeNode.getNewRankAt(siblings, siblings.length);
      const note = Note.create({ parentId, rank, text });
      changes.push(Change.create(note));
      siblings.push(note);
      created.push(note);
    }

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
      setMultiSelection(
        state,
        created.map((c) => c.id)
      );
    }
    return created;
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
      const target = store.getNode(targetId);
      if (target) {
        if (position === "into") {
          destParentId = target.id;
          state.collapsedIds.delete(target.id);
          insertIdx = -1;
        } else {
          destParentId = target.parentId;
          const siblings = store
            .treeChildrenOf(destParentId)
            .filter((s) => !movingIds.includes(s.id) && !(s instanceof Note && s.url));
          const pos = siblings.findIndex((s) => s.id === target.id);
          insertIdx = pos >= 0 ? (position === "before" ? pos : pos + 1) : -1;
        }
      }
    }

    const existingSiblings = store
      .treeChildrenOf(destParentId)
      .filter((s) => !movingIds.includes(s.id) && !(s instanceof Note && s.url));

    const moved: AnyTreeNode[] = [];
    for (const id of movingIds) {
      const node = store.getNode(id);
      if (!node) continue;
      const rank = TreeNode.getNewRankAt(existingSiblings, insertIdx);
      if (node instanceof Note) {
        node.replace({ parent_id: destParentId, rank, modified_at: new Date().toISOString() });
      } else {
        node.replace({ parent_id: destParentId, rank });
      }
      store.updateOne(node);
      existingSiblings.splice(
        insertIdx < 0 || insertIdx > existingSiblings.length ? existingSiblings.length : insertIdx,
        0,
        node
      );
      if (insertIdx >= 0) insertIdx += 1;
      moved.push(node);
    }

    if (moved.length) {
      setMultiSelection(
        state,
        moved.map((m) => m.id)
      );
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
      .treeChildrenOf(BUFFER_ROOT_ID)
      .filter((s) => !movingIds.includes(s.id));
    let insertIdx = -1;
    if (targetId) {
      const pos = existing.findIndex((s) => s.id === targetId);
      if (pos >= 0) insertIdx = position === "before" ? pos : pos + 1;
    }

    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;
    const movedIds = new Set<string>();
    for (const id of movingIds) {
      const node = store.getNode(id);
      if (!node) continue;
      const rank = TreeNode.getNewRankAt(existing, insertIdx);
      if (node instanceof Note) {
        node.replace({ parent_id: BUFFER_ROOT_ID, rank, modified_at: new Date().toISOString() });
      } else {
        node.replace({ parent_id: BUFFER_ROOT_ID, rank });
      }
      store.updateOne(node);
      existing.splice(
        insertIdx < 0 || insertIdx > existing.length ? existing.length : insertIdx,
        0,
        node
      );
      if (insertIdx >= 0) insertIdx += 1;
      movedIds.add(id);
    }
    if (movedIds.size > 0) {
      pruneSelection(
        state,
        (sid) =>
          movedIds.has(sid) || Array.from(movedIds).some((mid) => store.isDescendant(mid, sid))
      );
      if (reviewSnap) {
        advanceReviewAfterMutation(state, reviewSnap);
      }
    }
  }

  @action
  renameItem(state: AppViewState, id: string, title: string, stopEditing: boolean = false): void {
    const node = triage.storage.store.getNode(id);
    if (node) {
      if (node instanceof Note) {
        const { body } = splitNoteTitleAndBody(node.text);
        const nextText = joinNoteTitleAndBody(title, body);
        const nextContent = { ...node.content };
        if (nextText) nextContent.text = nextText;
        else delete nextContent.text;
        node.replace({ content: nextContent, modified_at: new Date().toISOString() });
      } else {
        node.replace({ title });
      }
      triage.storage.store.updateOne(node);
    }
    if (stopEditing && state.editingId === id) {
      state.editingId = null;
    }
  }

  @action
  startInlineEdit(state: AppViewState, id: string): void {
    setSingleSelection(state, id);
    state.editingId = id;
  }

  @action
  finishInlineEdit(state: AppViewState, id: string, rawTitle: string, cancelled: boolean): void {
    if (state.editingId !== id) return;
    state.editingId = null;
    const store = triage.storage.store;
    const node = store.getNode(id);
    if (!node) return;
    const curTitle = node instanceof Note ? node.titleLine : node.title;
    const trimmed = rawTitle.trim();
    if ((cancelled && !curTitle) || (!trimmed && !curTitle)) {
      const parentId = node.parentId;
      const wasSelected = state.selectedId === id;
      const hadDetailOpen = state.detailOpen;
      store.removeSubtree(id);
      if (
        wasSelected &&
        parentId !== TREE_ROOT_ID &&
        parentId !== BUFFER_ROOT_ID &&
        store.getNode(parentId)
      ) {
        setSingleSelection(state, parentId, { openDetail: hadDetailOpen });
      }
      return;
    }
    if (!cancelled) {
      const nextTitle = trimmed || curTitle || "Untitled item";
      if (nextTitle !== curTitle) {
        this.renameItem(state, id, nextTitle, false);
      }
    }
  }

  @action
  updateDescription(_state: AppViewState, id: string, description: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    if (node instanceof Note) {
      const { title } = splitNoteTitleAndBody(node.text);
      const nextText = joinNoteTitleAndBody(title, description);
      const nextContent = { ...node.content };
      if (nextText) nextContent.text = nextText;
      else delete nextContent.text;
      node.replace({ content: nextContent, modified_at: new Date().toISOString() });
    } else {
      node.replace({ description });
    }
    triage.storage.store.updateOne(node);
  }

  @action
  toggleCollapsed(state: AppViewState, id: string, force?: boolean): void {
    const isCollapsed = state.collapsedIds.has(id);
    const next = force !== undefined ? force : !isCollapsed;
    if (next === isCollapsed) return;
    const reviewSnap = next ? captureReviewSnapshot(state) : null;
    if (next) state.collapsedIds.add(id);
    else state.collapsedIds.delete(id);
    if (next && reviewSnap) {
      const visibleSet = new Set(state.visibleTreeRows.map((r) => r.item.id));
      pruneSelection(state, (sid) => {
        const node = state.getTreeNode(sid);
        return Boolean(node && node.parentId !== BUFFER_ROOT_ID && !visibleSet.has(sid));
      });
      if (state.reviewMode && reviewSnap.prevReviewId && !visibleSet.has(reviewSnap.prevReviewId)) {
        advanceReviewAfterMutation(state, reviewSnap);
      }
    }
  }

  @action
  setFreezeState(state: AppViewState, id: string, frozen: boolean): void {
    const store = triage.storage.store;
    const target = ensureIssueOrFolderInStore(store, id);
    if (!target) return;
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    const nextMeta = { ...target.metadata };
    if (frozen) {
      delete nextMeta.hot;
      if (target instanceof Folder) {
        target.replace({
          frozen: true,
          done: false,
          metadata: nextMeta,
        });
      } else {
        target.replace({
          frozen: true,
          status: "",
          metadata: nextMeta,
        });
      }
    } else {
      target.replace({ frozen: false });
    }
    store.updateOne(target);

    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
  }

  @action
  setHotState(_state: AppViewState, id: string, hot: boolean): void {
    const store = triage.storage.store;
    const target = ensureIssueOrFolderInStore(store, id);
    if (!target) return;

    const nextMeta = { ...target.metadata };
    if (hot) {
      nextMeta.hot = "true";
      target.replace({
        frozen: false,
        metadata: nextMeta,
      });
    } else {
      delete nextMeta.hot;
      target.replace({ metadata: nextMeta });
    }
    store.updateOne(target);
  }

  @action
  setDueDate(state: AppViewState, id: string, until: string): void {
    const store = triage.storage.store;
    const target = ensureIssueOrFolderInStore(store, id);
    if (!target) return;
    const reviewSnap = state.reviewMode && target.frozen ? captureReviewSnapshot(state) : null;

    const cleanUntil = until.trim();
    const nextMeta =
      "leeway-override" in target.metadata
        ? (() => {
            const copy = { ...target.metadata };
            delete copy["leeway-override"];
            return copy;
          })()
        : null;
    if (cleanUntil) {
      const nextSince =
        target.leewayUntil === cleanUntil && target.leewaySince ? target.leewaySince : todayIso();
      target.replace({
        leeway_until: cleanUntil,
        leeway_since: nextSince,
        ...(nextMeta ? { metadata: nextMeta } : {}),
      });
    } else {
      target.replace({
        leeway_until: null,
        leeway_since: null,
        ...(nextMeta ? { metadata: nextMeta } : {}),
      });
    }
    store.updateOne(target);
    if (reviewSnap) advanceReviewAfterMutation(state, reviewSnap);
  }

  @action
  setHostPeriodLeeway(state: AppViewState, id: string, leewaySpec: string): void {
    periodicActions.setHostPeriodLeeway(state, id, leewaySpec);
  }

  @action
  setTemplateLeeway(state: AppViewState, id: string, leewaySpec: string): void {
    periodicActions.setTemplateLeeway(state, id, leewaySpec);
  }

  @action
  setPeriodicState(
    state: AppViewState,
    id: string,
    period: string,
    periodAnchor: string,
    periodDays?: string,
    periodLeeway?: string
  ): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing) return;
    const norm = normalizePeriodSpec(period);
    if (!norm) {
      if (existing instanceof Folder && existing.isPeriodic) {
        const hasKids = store.childrenOf(existing.id).some((k) => !k.archivedAt);
        this.setItemKind(state, id, hasKids ? "folder" : "issue");
      }
      return;
    }

    if (!(existing instanceof Folder) || !existing.isPeriodic) {
      this.setItemKind(state, id, "periodic");
    }
    const folder = store.getFolder(id);
    if (!folder) return;
    const cleanAnchor = periodAnchor.trim().slice(0, 10);
    const rawDays = periodDays !== undefined ? periodDays : folder.periodDays;
    const normDays = norm.endsWith("w") ? formatPeriodDays(parsePeriodDays(rawDays)) : "";
    const resolvedAnchor =
      cleanAnchor && /^\d{4}-\d{2}-\d{2}$/.test(cleanAnchor)
        ? cleanAnchor
        : folder.periodAnchor || folder.createdAt.slice(0, 10) || todayIso();
    const rawLeeway = periodLeeway !== undefined ? periodLeeway : folder.periodLeeway;
    const normLeeway = normalizeLeewaySpec(rawLeeway, false);
    folder.replace({
      is_project: false,
      is_periodic: true,
      period: norm,
      period_days: normDays || null,
      period_anchor: resolvedAnchor,
      period_leeway: normLeeway || null,
    });
    store.updateOne(folder);
  }

  @action
  spawnCurrentPeriodicOccurrence(state: AppViewState, hostId: string): void {
    periodicActions.spawnPeriodicOccurrence(state, hostId, "current");
  }

  @action
  spawnNextPeriodicOccurrence(state: AppViewState, hostId: string): void {
    periodicActions.spawnPeriodicOccurrence(state, hostId, "next");
  }

  @action
  setImportance(state: AppViewState, id: string, value: number | null): void {
    const store = triage.storage.store;
    const clamped = normalizeImportance(value);
    const existing = store.getNode(id);
    if (!existing) return;
    // Unsetting importance on a plain Note doesn't need to promote it to a TaskItem
    if (existing instanceof Note && clamped === null) return;
    const target = ensureIssueOrFolderInStore(store, id);
    if (!target) return;
    if (
      state.reviewMode &&
      !state.reviewSessionIds.includes(id) &&
      (state.reviewId === id || state.reviewableItemIds.has(id))
    ) {
      state.reviewSessionIds = [...state.reviewSessionIds, id];
    }
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;
    target.replace({ importance: clamped });
    store.updateOne(target);
    // Reconcile against live store directly (not stale MobX projection) in case rating an ancestor
    // excluded the currently reviewed unrated child from the Review session.
    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
  }

  @action
  setTomatoes(_state: AppViewState, id: string, count: number): void {
    const store = triage.storage.store;
    const clamped = clampTomatoes(count);
    const existing = store.getNode(id);
    if (!existing || existing instanceof Folder) return;
    if (existing instanceof Note && clamped === 0) return;
    const task = ensureTaskItemInStore(store, id);
    if (!task) return;
    if (task.tomatoes === clamped) return;
    task.replace({ tomatoes: clamped });
    store.updateOne(task);
  }

  @action
  stepTomatoes(state: AppViewState, id: string, delta: number): void {
    const existing = triage.storage.store.getNode(id);
    const current = existing instanceof TaskItem ? existing.tomatoes : 0;
    this.setTomatoes(state, id, current + delta);
  }

  @action
  setImportanceSelected(state: AppViewState, value: number | null): void {
    for (const id of getTargetIdsForBulkAction(state, false)) {
      this.setImportance(state, id, value);
    }
  }

  @action
  rescaleImportances(state: AppViewState, step: number = 0.25): void {
    priorityActions.rescaleImportances(state, step);
  }

  @action
  toggleFreezeItem(state: AppViewState, id: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    const currentlyFrozen =
      (node instanceof TaskItem || node instanceof Folder) &&
      isFrozenTask({ frozen: node.frozen });
    this.setFreezeState(state, id, !currentlyFrozen);
  }

  @action
  toggleHotItem(state: AppViewState, id: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    const currentlyHot =
      (node instanceof TaskItem || node instanceof Folder) && node.metadata?.hot === "true";
    this.setHotState(state, id, !currentlyHot);
  }

  @action
  togglePeriodicItem(state: AppViewState, id: string): void {
    const store = triage.storage.store;
    const node = store.getNode(id);
    if (!node) return;
    if (node instanceof Folder && node.isPeriodic) {
      const hasKids = store.childrenOf(node.id).some((k) => !k.archivedAt);
      this.setItemKind(state, id, hasKids ? "folder" : "issue");
    } else {
      this.setItemKind(state, id, "periodic");
    }
  }

  @action
  toggleFreezeSelected(state: AppViewState): void {
    for (const id of getTargetIdsForBulkAction(state, true)) {
      this.toggleFreezeItem(state, id);
    }
  }

  @action
  toggleHotSelected(state: AppViewState): void {
    for (const id of getTargetIdsForBulkAction(state, true)) {
      this.toggleHotItem(state, id);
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
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : undefined;
    node.replace({ private: isPrivate });
    triage.storage.store.updateOne(node);

    if (isPrivate && state.hidePrivate) {
      pruneHiddenPrivateUiState(state, reviewSnap);
    }
  }

  @action
  setItemKind(state: AppViewState, id: string, kind: EditableItemKind): void {
    detailActions.setItemKind(state, id, kind);
  }

  @action
  setFolderT3Id(_state: AppViewState, id: string, t3ProjectId: string): void {
    const folder = triage.storage.store.getFolder(id);
    if (!folder) return;
    const clean = t3ProjectId.trim();
    folder.replace({ t3_project_id: clean || null });
    triage.storage.store.updateOne(folder);
  }

  @action
  saveDetailDraft(state: AppViewState, id: string, draft: DetailDraft): void {
    detailActions.saveDetailDraft(state, id, draft);
  }

  @action
  setIssueStatus(state: AppViewState, id: string, status: IssueStatus): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;
    if (existing instanceof Folder) {
      if (status === "done") {
        existing.replace({
          done: true,
          frozen: false,
          leeway_until: null,
          leeway_since: null,
        });
        store.updateOne(existing);
      } else if (!status) {
        existing.replace({ done: false });
        store.updateOne(existing);
      }
      if (reviewSnap) advanceReviewAfterMutation(state, reviewSnap);
      return;
    }
    const item = ensureTaskItemInStore(store, id);
    if (!item) return;

    const patch: Partial<TaskItem["_data"]> = {
      status,
    };
    if (status) {
      patch.frozen = false;
    }
    if (status === "done" || status === "rejected") {
      patch.leeway_until = null;
      patch.leeway_since = null;
    }
    const prevStatus = item.status;
    const updatedItem = item.copy();
    updatedItem.replace(patch);
    const changes: Change[] = [];
    const itemChange = item.changeFrom(updatedItem);
    if (!itemChange.isEmpty()) changes.push(itemChange);
    changes.push(...pendingDispatchChangesForStatus(state, store, item.id, prevStatus, status));
    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }

    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
  }

  @action
  setDoneState(state: AppViewState, id: string, done: boolean): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    if (node instanceof Folder) {
      if (done) {
        node.replace({ done: true, frozen: false, leeway_until: null, leeway_since: null });
      } else {
        node.replace({ done: false });
      }
      triage.storage.store.updateOne(node);
      return;
    }
    if (done) this.setIssueStatus(state, id, "done");
    else if (node instanceof TaskItem && node.status === "done") this.setIssueStatus(state, id, "");
  }

  @action
  setRejectedState(state: AppViewState, id: string, rejected: boolean): void {
    const node = triage.storage.store.getNode(id);
    if (!node || node instanceof Folder) return;
    if (rejected) this.setIssueStatus(state, id, "rejected");
    else if (node instanceof TaskItem && node.status === "rejected") this.setIssueStatus(state, id, "");
  }

  @action
  toggleReadyItem(state: AppViewState, id: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node || node instanceof Folder) return;
    const isReady = node instanceof TaskItem && node.status === "ready";
    this.setIssueStatus(state, id, isReady ? "" : "ready");
  }

  @action
  toggleDoneItem(state: AppViewState, id: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    if (node instanceof Folder) {
      if (node.isPeriodic) return;
      this.setDoneState(state, id, !node.done);
      return;
    }
    const isDone = node instanceof TaskItem && node.status === "done";
    this.setIssueStatus(state, id, isDone ? "" : "done");
  }

  @action
  toggleRejectItem(state: AppViewState, id: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node || node instanceof Folder) return;
    const isRejected = node instanceof TaskItem && node.status === "rejected";
    this.setIssueStatus(state, id, isRejected ? "" : "rejected");
  }

  @action
  togglePrivateItem(state: AppViewState, id: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    this.setPrivateState(state, id, !node.isPrivate);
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
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : undefined;
    state.hidePrivate = next;
    if (next) {
      pruneHiddenPrivateUiState(state, reviewSnap);
    }
  }

  @action
  toggleShowArchive(state: AppViewState, force?: boolean): void {
    state.showArchive = force !== undefined ? force : !state.showArchive;
    if (!state.showArchive) {
      pruneSelection(state, (sid) => triage.storage.store.isEffectivelyArchived(sid));
    }
  }

  @action
  setArchivedState(state: AppViewState, id: string, archived: boolean): void {
    archiveActions.setArchivedState(state, id, archived);
  }

  @action
  archiveItems(
    state: AppViewState,
    ids: readonly string[],
    opts?: {
      archiveAgentIds?: readonly string[];
      keepAgentIds?: readonly string[];
    }
  ): number {
    return archiveActions.archiveItems(state, ids, opts);
  }

  @action
  setMetaEntry(state: AppViewState, id: string, key: string, value: string): void {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    if (cleanKey === "frozen") {
      this.setFreezeState(state, id, value !== "false");
      return;
    }
    if (cleanKey === "hot") {
      this.setHotState(state, id, value !== "false");
      return;
    }
    if (cleanKey === "leeway-until" || cleanKey === "frozen-until" || cleanKey === "due") {
      this.setDueDate(state, id, value);
      return;
    }
    if (cleanKey === "period") {
      this.setPeriodicState(state, id, value, node instanceof Folder ? node.periodAnchor || "" : "");
      return;
    }
    if (cleanKey === "period-leeway") {
      if (node instanceof Folder && node.isPeriodic) {
        this.setPeriodicState(
          state,
          id,
          node.period || "1w",
          node.periodAnchor || "",
          node.periodDays ?? undefined,
          value
        );
      }
      return;
    }
    if (cleanKey === "period-anchor" || cleanKey === "next-due") {
      this.setPeriodicState(
        state,
        id,
        node instanceof Folder ? node.period || "1w" : "1w",
        value
      );
      return;
    }
    if (cleanKey === "private") {
      this.setPrivateState(state, id, value !== "false");
      return;
    }
    if (cleanKey === "kind") {
      const k = value.trim().toLowerCase();
      this.setItemKind(
        state,
        id,
        k === "project"
          ? "project"
          : k === "periodic"
            ? "periodic"
            : k === "folder"
              ? "folder"
              : k === "note"
                ? "note"
                : "issue"
      );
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
    if (node instanceof Note) {
      node.replace({
        metadata: { ...node.metadata, [cleanKey]: value.trim() || "true" },
        modified_at: new Date().toISOString(),
      });
    } else {
      node.replace({ metadata: { ...node.metadata, [cleanKey]: value.trim() || "true" } });
    }
    triage.storage.store.updateOne(node);
  }

  @action
  deleteMetaEntry(_state: AppViewState, id: string, key: string): void {
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    if (node instanceof Note) {
      const nextMeta = { ...node.metadata };
      delete nextMeta[key];
      node.replace({ metadata: nextMeta, modified_at: new Date().toISOString() });
    } else {
      const nextMeta = { ...node.metadata };
      delete nextMeta[key];
      node.replace({ metadata: nextMeta });
    }
    triage.storage.store.updateOne(node);
  }

  @action
  deleteItem(state: AppViewState, id: string): void {
    const store = triage.storage.store;
    const reviewSnap = captureReviewSnapshot(state);
    const wasTreeRow = reviewSnap.prevRowIds.includes(id);
    const deletedSelection = Array.from(state.selectedIds).some(
      (sid) => sid === id || store.isDescendant(id, sid)
    );

    store.removeSubtree(id);
    if (state.linkingDep && (state.linkingDep.itemId === id || !store.getNode(state.linkingDep.itemId))) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    pruneSelection(state, (sid) => !store.getNode(sid));
    const deletedReviewItem = Boolean(
      reviewSnap.prevReviewId && !store.getNode(reviewSnap.prevReviewId)
    );
    if (deletedReviewItem) {
      state.reviewId = null;
    }

    if (state.reviewMode && deletedReviewItem) {
      advanceReviewAfterMutation(state, reviewSnap, {
        syncSelection:
          state.selectedIds.size === 0 && (reviewSnap.wasSelectedOnReview || deletedSelection)
            ? "always"
            : "ifOnReview",
      });
      return;
    }

    if (wasTreeRow && deletedSelection && state.selectedIds.size === 0) {
      selectSurvivingTreeNeighbor(state, reviewSnap.prevRowIds, id, reviewSnap.hadDetailOpen);
    }
  }

  @action
  deleteSelectedTreeItems(state: AppViewState): void {
    const store = triage.storage.store;
    const activeIds = new Set(
      Array.from(state.selectedIds).filter((sid) => !store.isEffectivelyArchived(sid))
    );
    const ids = getRootMostIds(state, activeIds);
    if (!ids.length) return;
    const reviewSnap = captureReviewSnapshot(state);
    const firstAnchorId =
      reviewSnap.prevRowIds.find((rowId) => ids.includes(rowId)) ?? ids[0] ?? null;

    for (const id of ids) {
      store.removeSubtree(id);
    }
    if (state.linkingDep && !store.getNode(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    pruneSelection(state, (sid) => !store.getNode(sid));
    const deletedReviewItem = Boolean(
      reviewSnap.prevReviewId && !store.getNode(reviewSnap.prevReviewId)
    );
    if (deletedReviewItem) {
      state.reviewId = null;
    }

    if (state.reviewMode && deletedReviewItem) {
      advanceReviewAfterMutation(state, reviewSnap, {
        syncSelection: state.selectedIds.size === 0 ? "always" : "ifOnReview",
      });
      return;
    }

    if (state.selectedIds.size === 0) {
      selectSurvivingTreeNeighbor(
        state,
        reviewSnap.prevRowIds,
        firstAnchorId,
        reviewSnap.hadDetailOpen
      );
    }
  }

  @action
  addDependency(state: AppViewState, itemId: string, dependsOnId: string): boolean {
    return dependencyActions.addDependency(state, itemId, dependsOnId);
  }

  @action
  removeDependency(state: AppViewState, itemId: string, dependsOnId: string): void {
    dependencyActions.removeDependency(state, itemId, dependsOnId);
  }

  @action
  startLinkingDep(state: AppViewState, itemId: string, mode: "depends-on" | "blocks"): void {
    dependencyActions.startLinkingDep(state, itemId, mode);
  }

  @action
  cancelLinkingDep(state: AppViewState): void {
    dependencyActions.cancelLinkingDep(state);
  }

  @action
  applyLinkingDep(state: AppViewState, targetId: string, keepOpen: boolean = false): void {
    dependencyActions.applyLinkingDep(state, targetId, keepOpen);
  }

  @action
  setHoveredDepId(state: AppViewState, id: string | null): void {
    dependencyActions.setHoveredDepId(state, id);
  }

  @action
  setActivePrismItem(state: AppViewState, id: string | null): void {
    priorityActions.setActivePrismItem(state, id);
  }

  @action
  setImportancePreview(state: AppViewState, preview: ImportancePreviewState | null): void {
    priorityActions.setImportancePreview(state, preview);
  }

  @action
  jumpToItem(state: AppViewState, id: string): void {
    if (!triage.storage.store.getNode(id)) return;
    this.revealAndSelect(state, id, { openDetail: true });
    state.hoveredDepId = null;
  }

  @action
  clearSelection(state: AppViewState): void {
    clearSelectionState(state);
    state.hoveredDepId = null;
  }

  @action
  selectSingle(
    state: AppViewState,
    id: string,
    opts?: { openDetail?: boolean; rangeAnchor?: string | null }
  ): void {
    setSingleSelection(state, id, opts);
    if (state.reviewMode) {
      if (state.reviewSessionItemIds.has(id)) state.reviewId = id;
    }
  }

  @action
  selectBufferItem(state: AppViewState, id: string): void {
    if (state.reviewMode) this.setReviewMode(state, false);
    state.selectedSuggestionId = null;
    setSingleSelection(state, id, { openDetail: true, rangeAnchor: null });
  }

  @action
  selectArchiveItem(state: AppViewState, id: string): void {
    if (state.reviewMode) this.setReviewMode(state, false);
    state.selectedSuggestionId = null;
    setSingleSelection(state, id, { openDetail: true, rangeAnchor: null });
  }

  @action
  toggleSelect(state: AppViewState, id: string): void {
    toggleSelectionItem(state, id, { replaceExisting: Boolean(state.selectedBufferItem) });
  }

  @action
  setRangeAnchor(state: AppViewState, id: string | null): void {
    state.rangeAnchorId = id;
  }

  @action
  selectRange(state: AppViewState, fromId: string, toId: string): void {
    selectRangeInOrder(
      state,
      state.visibleTreeRows.map((r) => r.item.id),
      fromId,
      toId
    );
  }

  @action
  openDetail(state: AppViewState, id: string): void {
    if (state.selectedId === id && state.selectedIds.has(id)) {
      state.detailOpen = true;
      return;
    }
    this.selectSingle(state, id, { openDetail: true });
  }

  @action
  closeDetail(state: AppViewState): void {
    state.detailOpen = false;
  }

  @action
  toggleBufferCollapsed(state: AppViewState, force?: boolean): void {
    if (force === true) {
      if (state.sidePane === "buffer") state.sidePane = null;
    } else if (force === false) {
      state.sidePane = "buffer";
    } else {
      state.sidePane = state.sidePane === "buffer" ? null : "buffer";
    }
  }

  @action
  togglePriorityPane(state: AppViewState, force?: boolean): void {
    if (force === true) {
      state.sidePane = "priority";
    } else if (force === false) {
      if (state.sidePane === "priority") state.sidePane = null;
    } else {
      state.sidePane = state.sidePane === "priority" ? null : "priority";
    }
  }

  @action
  revealAndSelect(
    state: AppViewState,
    id: string,
    opts?: { openDetail?: boolean; focusTree?: boolean }
  ): void {
    let cur = state.getTreeNode(id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parentId = cur.parentId;
      if (!parentId || parentId === TREE_ROOT_ID || parentId === BUFFER_ROOT_ID) break;
      state.collapsedIds.delete(parentId);
      cur = state.getTreeNode(parentId);
    }
    this.selectSingle(state, id, opts);
    if (opts?.focusTree) state.treeScrollRequest = { itemId: id, focusTree: true };
  }

  @action
  selectPriorityEntry(state: AppViewState, id: string, openDetail?: boolean): void {
    this.revealAndSelect(state, id, { openDetail });
    state.treeScrollRequest = { itemId: id };
  }

  @action
  nudgePriorityItem(state: AppViewState, id: string, direction: "up" | "down"): boolean {
    const localImportance = priorityActions.computeNudgedImportance(state, id, direction);
    if (localImportance === null) return false;
    this.setImportance(state, id, localImportance);
    return true;
  }

  @action
  skipForToday(state: AppViewState, id: string): void {
    const tomorrow = addDaysIso(1, todayIso());
    this.setDueDate(state, id, tomorrow);
  }

  @action
  setPriorityHorizon(state: AppViewState, horizon: PriorityHorizon): void {
    priorityActions.setPriorityHorizon(state, horizon);
  }

  @action
  setCombinePriorityColumn(state: AppViewState, combined: boolean): void {
    priorityActions.setCombinePriorityColumn(state, combined);
  }

  @action
  setPriorityFormula(state: AppViewState, formula: PriorityFormulaId): void {
    priorityActions.setPriorityFormula(state, formula);
  }

  @action
  setPriorityMinScore(state: AppViewState, minScore: number): void {
    priorityActions.setPriorityMinScore(state, minScore);
  }

  @action
  setBufferWidth(state: AppViewState, width: number): void {
    state.bufferWidth = width;
  }

  @action
  setReviewMode(state: AppViewState, on: boolean): void {
    reviewActions.setReviewMode(state, on);
  }

  @action
  stepReview(state: AppViewState, delta: number): void {
    reviewActions.stepReview(state, delta);
  }
}

export const treeActions = new TreeActions();
