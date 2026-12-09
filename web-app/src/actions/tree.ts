import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState, type ImportancePreviewState } from "../AppViewState";
import { triage } from "../facade";
import { AnyTreeNode, TriageStore } from "../TriageStorage";
import { T3Thread } from "../model/Agent";
import { Folder, type FolderBackground, normalizeFolderBackground } from "../model/Folder";
import { ProjectWorkspace, projectWorkspaceId } from "../model/Worktree";
import {
  joinNoteTitleAndBody,
  normalizeResourceUri,
  Note,
  splitNoteTitleAndBody,
} from "../model/Note";
import type { PriorityFormulaId } from "../model/priorityScore";
import { computeValidNudgedLocal } from "../model/priorityQueue";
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
  type ItemKind,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  parsePeriodDays,
  PriorityHorizon,
  solveLocalImportance,
  spreadImportancesIncremental,
  TaskItem,
  todayIso,
  TREE_ROOT_ID,
} from "../model/TaskItem";
import { resolveSurvivingNeighborId } from "../model/reviewSession";
import { TreeNode } from "../model/TreeNode";
import { archiveActions } from "./archive";
import { periodicActions } from "./periodic";
import {
  advanceReviewAfterMutation,
  captureReviewSnapshot,
  collectStoreReviewAgenda,
  reconcileReviewSelection,
  reviewActions,
  type ReviewMutationSnapshot,
} from "./review";

export { captureReviewSnapshot, reconcileReviewSelection };

export type DropPosition = "before" | "into" | "after";

function pendingDispatchChangesForStatus(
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

export type EditableItemKind = ItemKind | "project" | "periodic";

export interface DetailDraft {
  title: string;
  description: string;
  url: string;
  kind: EditableItemKind;
  status: IssueStatus;
  done: boolean;
  importance: number | null;
  frozen: boolean;
  hot: boolean;
  leewayUntil: string;
  period: string;
  periodDays: string;
  periodAnchor: string;
  periodLeeway: string;
  t3ProjectId: string;
  repoPath: string;
  background: FolderBackground | null;
  isPrivate: boolean;
  metadata: Record<string, string>;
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
  if (state.selectedIds.size) {
    return rootMostOnly
      ? getRootMostIds(state, state.selectedIds)
      : Array.from(state.selectedIds);
  }
  return state.selectedId ? [state.selectedId] : [];
}

function isEffectivelyPrivateInStore(id: string): boolean {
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

/**
 * Promote a `Note` in-place (keeping its exact `id`, `parent_id`, `rank`, children, and metadata)
 * into a `TaskItem` via SivKit same-ID `Change.update`.
 */
export function ensureTaskItemInStore(
  store: TriageStore,
  id: string
): TaskItem | undefined {
  const existing = store.getNode(id);
  if (!existing) return undefined;
  if (existing instanceof TaskItem) return existing;
  if (existing instanceof Folder) return undefined;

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

function pruneHiddenPrivateUiState(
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
    const store = triage.storage.store;
    const rows = state.visibleTreeRows;
    const focused = rows.filter(
      (r) =>
        !r.inPeriodicTemplate &&
        r.item.nodeKind === "issue" &&
        (r.item.isReady ||
          r.item.isReviewNeeded ||
          r.item.isQaNeeded ||
          state.isNodeInProgress(r.item)) &&
        !r.item.isDone &&
        !r.item.isRejected &&
        r.item.importance !== null
    );
    const pool =
      focused.length > 0
        ? focused
        : rows.filter(
            (r) =>
              !r.inPeriodicTemplate &&
              !r.item.isPeriodicSelf &&
              (r.item.nodeKind === "issue" || r.item.nodeKind === "folder") &&
              !r.effFrozen &&
              !r.item.isDone &&
              !r.item.isRejected &&
              r.item.importance !== null
          );
    if (pool.length < 2) return;

    // Spread on effective (prism-multiplied) importance so queue order is always preserved,
    // then solve local values top-down against updated ancestor multipliers to avoid compounding.
    const spread = spreadImportancesIncremental(
      pool.map((r) => ({
        id: r.item.id,
        value: r.prism.effectiveImportance ?? r.item.importance!,
      })),
      { step }
    );
    const updatedLocalById = new Map<string, number>();
    const computeUpdatedParentMult = (nodeId: string): number => {
      let logSum = 0;
      const seen = new Set<string>([nodeId]);
      let cur = store.getNode(nodeId);
      let pid = cur?.parentId;
      while (pid && pid !== TREE_ROOT_ID && pid !== BUFFER_ROOT_ID && !seen.has(pid)) {
        seen.add(pid);
        const anc = store.getNode(pid);
        if (!anc) break;
        const ancLocal = updatedLocalById.has(anc.id)
          ? updatedLocalById.get(anc.id)!
          : anc instanceof Folder || anc instanceof TaskItem
            ? normalizeImportance(anc.importance)
            : null;
        if (ancLocal !== null) logSum += Math.log10(ancLocal);
        pid = anc.parentId;
      }
      return logSum === 0 ? 1 : Math.pow(10, logSum);
    };

    for (const r of pool) {
      const targetEff = spread.get(r.item.id);
      if (targetEff === undefined) continue;
      const target = store.getItem(r.item.id) ?? store.getFolder(r.item.id);
      if (!target) continue;
      const parentMult = computeUpdatedParentMult(r.item.id);
      const nextLocal = solveLocalImportance(targetEff, parentMult);
      if (nextLocal === null) continue;
      updatedLocalById.set(r.item.id, nextLocal);
      target.replace({ importance: nextLocal });
      store.updateOne(target);
    }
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

  /**
   * Convert a TreeNode in-place (preserving its exact `id`, children, rank, and metadata)
   * between `Folder`, `TaskItem`, and `Note` via SivKit same-ID `Change.update`.
   */
  @action
  setItemKind(state: AppViewState, id: string, kind: EditableItemKind): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing) return;
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    const wantsFolder = kind === "folder" || kind === "project" || kind === "periodic";
    const wantsProjectFlag = kind === "project";
    const wantsPeriodicFlag = kind === "periodic";

    if (wantsFolder && existing instanceof Folder) {
      if (existing.isProject === wantsProjectFlag && existing.isPeriodic === wantsPeriodicFlag) {
        return;
      }
      if (wantsPeriodicFlag) {
        const period = normalizePeriodSpec(existing.period) || "1w";
        const periodAnchor = existing.periodAnchor || todayIso();
        existing.replace({
          is_project: false,
          is_periodic: true,
          period,
          period_days: existing.periodDays,
          period_anchor: periodAnchor,
          period_leeway: existing.periodLeeway,
          done: false,
        });
      } else {
        existing.replace({
          is_project: wantsProjectFlag,
          is_periodic: false,
          period: null,
          period_days: null,
          period_anchor: null,
          period_leeway: null,
        });
      }
      store.updateOne(existing);
      if (reviewSnap) advanceReviewAfterMutation(state, reviewSnap);
      return;
    }
    if (kind === "issue" && existing instanceof TaskItem) return;
    if (kind === "note" && existing instanceof Note) return;

    const title = existing instanceof Note ? existing.titleLine : existing.title;
    let description = existing instanceof Note ? existing.bodyText : existing.description;
    if (
      existing instanceof Note &&
      existing.url &&
      title !== existing.url &&
      !description.includes(existing.url)
    ) {
      description = description ? `${description}\n\n${existing.url}` : existing.url;
    }
    const strMeta: Record<string, string> = {};
    for (const [k, v] of Object.entries(existing.metadata)) {
      if (v !== undefined && v !== null) strMeta[k] = String(v);
    }

    const changes: Change[] = [];
    if (wantsFolder) {
      const defPeriod = wantsPeriodicFlag ? "1w" : null;
      const defAnchor = wantsPeriodicFlag ? todayIso() : null;
      const folder = Folder.create({
        id: existing.id,
        parentId: existing.parentId,
        title,
        rank: existing.rank,
        createdAt: existing.createdAt,
        description,
        isProject: wantsProjectFlag,
        isPeriodic: wantsPeriodicFlag,
        period: defPeriod,
        periodDays: null,
        periodAnchor: defAnchor,
        periodLeeway: null,
        done: !wantsPeriodicFlag && existing instanceof TaskItem ? existing.status === "done" : false,
        importance: existing instanceof TaskItem ? existing.importance : null,
        frozen: existing instanceof TaskItem ? existing.frozen : false,
        leewayUntil: wantsPeriodicFlag ? null : existing instanceof TaskItem ? existing.leewayUntil : null,
        leewaySince: wantsPeriodicFlag ? null : existing instanceof TaskItem ? existing.leewaySince : null,
        dependsOn: existing instanceof TaskItem ? existing.dependsOn : [],
        isPrivate: existing.isPrivate,
        archivedAt: existing.archivedAt,
        metadata: strMeta,
      });
      changes.push(existing.changeFrom(folder));
    } else if (kind === "issue") {
      const task = TaskItem.create(existing.parentId, title, existing.rank, {
        id: existing.id,
        created_at: existing.createdAt,
        description,
        status: existing instanceof Folder && existing.done ? "done" : "",
        importance: existing instanceof Folder ? existing.importance : null,
        frozen: existing instanceof Folder ? existing.frozen : false,
        leeway_until: existing instanceof Folder ? existing.leewayUntil : null,
        leeway_since: existing instanceof Folder ? existing.leewaySince : null,
        depends_on: existing instanceof Folder ? existing.dependsOn : [],
        private: existing.isPrivate,
        archived_at: existing.archivedAt,
        metadata: strMeta,
      });
      changes.push(existing.changeFrom(task));

      // If converting Folder -> TaskItem and Folder lobby had >1 agents, rescue extras
      if (existing instanceof Folder) {
        const lobbyAgents = store.agentsOf(existing.id);
        if (lobbyAgents.length > 1) {
          const rescueParent =
            store.findEnclosingFolderId(existing.parentId) ?? BUFFER_ROOT_ID;
          const existingRescue = store.agentsOf(rescueParent);
          let nextRank = existingRescue.length > 0 ? existingRescue[0].rank / 2 : 1;
          for (const extra of lobbyAgents.slice(1)) {
            const updated = extra.copy();
            updated.replace({ parent_id: rescueParent, pending_dispatch: false, rank: nextRank });
            changes.push(extra.changeFrom(updated));
            nextRank /= 2;
          }
        }
      }
    } else {
      // Convert to Note (rescue any agents on it to enclosing Folder lobby or Buffer)
      const note = Note.create({
        id: existing.id,
        parentId: existing.parentId,
        rank: existing.rank,
        created_at: existing.createdAt,
        text: joinNoteTitleAndBody(title, description),
        private: existing.isPrivate,
        archived_at: existing.archivedAt,
        metadata: strMeta,
      });
      changes.push(existing.changeFrom(note));
      const existingAgents = store.agentsOf(existing.id);
      if (existingAgents.length > 0) {
        const rescueParent =
          store.findEnclosingFolderId(existing.parentId) ?? BUFFER_ROOT_ID;
        const existingRescue = store.agentsOf(rescueParent);
        let nextRank = existingRescue.length > 0 ? existingRescue[0].rank / 2 : 1;
        for (const ag of existingAgents) {
          const updated = ag.copy();
          updated.replace({ parent_id: rescueParent, pending_dispatch: false, rank: nextRank });
          changes.push(ag.changeFrom(updated));
          nextRank /= 2;
        }
      }
    }

    store.applyDelta(Delta.fromChanges(changes));
    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
  }

  @action
  setFolderT3Id(_state: AppViewState, id: string, t3ProjectId: string): void {
    const folder = triage.storage.store.getFolder(id);
    if (!folder) return;
    const clean = t3ProjectId.trim();
    folder.replace({ t3_project_id: clean || null });
    triage.storage.store.updateOne(folder);
  }

  /**
   * Commit all edited fields from `DetailPane` atomically in a single SivKit Delta
   * (supporting same-ID `Note <-> TaskItem <-> Folder` conversions and agent rescue).
   */
  @action
  saveDetailDraft(state: AppViewState, id: string, draft: DetailDraft): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing) return;

    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    const cleanMeta: Record<string, string> = {};
    for (const [k, v] of Object.entries(draft.metadata)) {
      const ck = k.trim();
      if (ck && v !== undefined && v !== null) cleanMeta[ck] = String(v);
    }

    const effFrozen = Boolean(draft.frozen);
    const effHot = !effFrozen && Boolean(draft.hot);
    if (effHot) cleanMeta.hot = "true";
    else delete cleanMeta.hot;

    const cleanUntil = draft.leewayUntil.trim();
    const existingLeewayUntil =
      existing instanceof TaskItem || existing instanceof Folder ? existing.leewayUntil : null;
    const existingLeewaySince =
      existing instanceof TaskItem || existing instanceof Folder ? existing.leewaySince : null;
    const nextDueSince = cleanUntil
      ? existingLeewayUntil === cleanUntil && existingLeewaySince
        ? existingLeewaySince
        : todayIso()
      : null;

    const clampedImp = normalizeImportance(draft.importance);
    const existingDeps =
      existing instanceof TaskItem || existing instanceof Folder ? existing.dependsOn : [];

    // Preserve bookmark URL if promoting a URL Note to TaskItem/Folder
    let resolvedDesc = draft.description;
    if (
      existing instanceof Note &&
      draft.kind !== "note" &&
      existing.url &&
      draft.title.trim() !== existing.url &&
      !resolvedDesc.includes(existing.url)
    ) {
      resolvedDesc = resolvedDesc ? `${resolvedDesc}\n\n${existing.url}` : existing.url;
    }

    const changes: Change[] = [];

    if (draft.kind === "folder" || draft.kind === "project" || draft.kind === "periodic") {
      const isProjectFlag = draft.kind === "project";
      const isPeriodicFlag = draft.kind === "periodic";
      const normPeriod = isPeriodicFlag ? normalizePeriodSpec(draft.period) || "1w" : null;
      const normDays =
        isPeriodicFlag && normPeriod && normPeriod.endsWith("w")
          ? formatPeriodDays(parsePeriodDays(draft.periodDays))
          : "";
      const cleanAnchor = draft.periodAnchor.trim().slice(0, 10);
      const resolvedAnchor = isPeriodicFlag
        ? cleanAnchor && /^\d{4}-\d{2}-\d{2}$/.test(cleanAnchor)
          ? cleanAnchor
          : todayIso()
        : null;
      const resolvedLeeway = isPeriodicFlag ? normalizeLeewaySpec(draft.periodLeeway, false) || null : null;
      const nextDone = isPeriodicFlag ? false : Boolean(draft.done);
      if (nextDone) delete cleanMeta.hot;
      const nextFolder = Folder.create({
        id: existing.id,
        parentId: existing.parentId,
        title: draft.title,
        rank: existing.rank,
        createdAt: existing.createdAt,
        description: resolvedDesc,
        isProject: isProjectFlag,
        isPeriodic: isPeriodicFlag,
        period: normPeriod,
        periodDays: normDays || null,
        periodAnchor: resolvedAnchor,
        periodLeeway: resolvedLeeway,
        done: nextDone,
        importance: clampedImp,
        frozen: nextDone ? false : effFrozen,
        leewayUntil: isPeriodicFlag ? null : cleanUntil || null,
        leewaySince: isPeriodicFlag ? null : nextDueSince,
        dependsOn: existingDeps,
        t3ProjectId: isProjectFlag ? draft.t3ProjectId.trim() || null : null,
        background: isProjectFlag ? normalizeFolderBackground(draft.background) : null,
        isPrivate: draft.isPrivate,
        archivedAt: existing.archivedAt,
        metadata: cleanMeta,
      });
      const ch = existing.changeFrom(nextFolder);
      if (!ch.isEmpty()) changes.push(ch);
    } else if (draft.kind === "issue") {
      const nextStatus: IssueStatus = effFrozen ? "" : draft.status;
      const nextFrozen = !nextStatus && effFrozen;
      if (nextStatus === "done" || nextStatus === "rejected") {
        delete cleanMeta.hot;
      }

      const nextTask = TaskItem.create(existing.parentId, draft.title, existing.rank, {
        id: existing.id,
        created_at: existing.createdAt,
        description: resolvedDesc,
        status: nextStatus,
        importance: clampedImp,
        tomatoes: existing instanceof TaskItem ? existing.tomatoes : 0,
        frozen: nextFrozen,
        leeway_until: cleanUntil || null,
        leeway_since: nextDueSince,
        depends_on: existingDeps,
        human_assignee: existing instanceof TaskItem ? existing.humanAssignee : null,
        last_assignee_name: existing instanceof TaskItem ? existing.lastAssigneeName : null,
        private: draft.isPrivate,
        archived_at: existing.archivedAt,
        external_ref: existing instanceof TaskItem ? existing.externalRef : null,
        metadata: cleanMeta,
      });
      const ch = existing.changeFrom(nextTask);
      if (!ch.isEmpty()) changes.push(ch);
      if (existing instanceof TaskItem) {
        changes.push(
          ...pendingDispatchChangesForStatus(state, store, existing.id, existing.status, nextStatus)
        );
      }

      // If converting Folder -> TaskItem and Folder lobby had >1 agents, rescue extras
      if (existing instanceof Folder) {
        const lobbyAgents = store.agentsOf(existing.id);
        if (lobbyAgents.length > 1) {
          const rescueParent =
            store.findEnclosingFolderId(existing.parentId) ?? BUFFER_ROOT_ID;
          const existingRescue = store.agentsOf(rescueParent);
          let nextRank = existingRescue.length > 0 ? existingRescue[0].rank / 2 : 1;
          for (const extra of lobbyAgents.slice(1)) {
            const updated = extra.copy();
            updated.replace({ parent_id: rescueParent, pending_dispatch: false, rank: nextRank });
            changes.push(extra.changeFrom(updated));
            nextRank /= 2;
          }
        }
      }
    } else {
      const nextText = joinNoteTitleAndBody(draft.title, draft.description);
      const rawUrl = draft.url.trim();
      const nextUrl = rawUrl ? normalizeResourceUri(rawUrl, state.t3EnvironmentId) : "";
      const nextNote = Note.create({
        id: existing.id,
        parentId: existing.parentId,
        rank: existing.rank,
        created_at: existing.createdAt,
        text: nextText,
        url: nextUrl || undefined,
        style: existing instanceof Note ? existing.style : undefined,
        private: draft.isPrivate,
        archived_at: existing.archivedAt,
        metadata: cleanMeta,
      });
      if (existing instanceof Note) {
        nextNote.replace({ modified_at: new Date().toISOString() });
      }
      const ch = existing.changeFrom(nextNote);
      if (!ch.isEmpty()) changes.push(ch);

      // Rescue any agents if converting Folder/TaskItem -> Note
      if (!(existing instanceof Note)) {
        const existingAgents = store.agentsOf(existing.id);
        if (existingAgents.length > 0) {
          const rescueParent =
            store.findEnclosingFolderId(existing.parentId) ?? BUFFER_ROOT_ID;
          const existingRescue = store.agentsOf(rescueParent);
          let nextRank = existingRescue.length > 0 ? existingRescue[0].rank / 2 : 1;
          for (const ag of existingAgents) {
            const updated = ag.copy();
            updated.replace({ parent_id: rescueParent, pending_dispatch: false, rank: nextRank });
            changes.push(ag.changeFrom(updated));
            nextRank /= 2;
          }
        }
      }
    }

    const wsId = projectWorkspaceId(existing.id);
    const existingWsRaw = store.findOne({ id: wsId });
    const existingWs = existingWsRaw instanceof ProjectWorkspace ? existingWsRaw : null;
    const nextRepoPath = draft.kind === "project" ? draft.repoPath.trim() || null : null;
    if (nextRepoPath === null) {
      if (existingWs) {
        if (!existingWs.worktreesBaseDir) {
          changes.push(Change.delete(existingWs));
        } else if (existingWs.repoPath !== null) {
          const updatedWs = existingWs.copy();
          updatedWs.replace({ repo_path: null });
          changes.push(existingWs.changeFrom(updatedWs));
        }
      }
    } else if (existingWs) {
      if (existingWs.repoPath !== nextRepoPath) {
        const updatedWs = existingWs.copy();
        updatedWs.replace({ repo_path: nextRepoPath });
        changes.push(existingWs.changeFrom(updatedWs));
      }
    } else {
      changes.push(
        Change.create(ProjectWorkspace.create({ projectId: existing.id, repoPath: nextRepoPath }))
      );
    }

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }

    if (draft.isPrivate && state.hidePrivate) {
      pruneHiddenPrivateUiState(state, reviewSnap ?? undefined);
    }
    if (reviewSnap) {
      if (state.reviewId === id && !state.reviewSessionIds.includes(id)) {
        state.reviewSessionIds = [...state.reviewSessionIds, id];
      }
      advanceReviewAfterMutation(state, reviewSnap);
    }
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

  async archiveSettled(
    state: AppViewState,
    itemIds: readonly string[],
    agentIds: readonly string[],
    keepAgentIds: readonly string[] = []
  ): Promise<{
    archivedItems: number;
    archivedAgents: number;
    failedAgents: Array<{ id: string; name: string; error: string }>;
  }> {
    return archiveActions.archiveSettled(state, itemIds, agentIds, keepAgentIds);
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
    const store = triage.storage.store;
    const target = ensureIssueOrFolderInStore(store, itemId);
    const dep = ensureIssueOrFolderInStore(store, dependsOnId);
    if (!target || !dep) return false;
    if (store.wouldCreateDepCycle(itemId, dependsOnId)) return false;

    const current = target.dependsOn;
    if (current.includes(dependsOnId)) return true;

    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    target.replace({ depends_on: [...current, dependsOnId] });
    store.updateOne(target);

    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
    return true;
  }

  @action
  removeDependency(_state: AppViewState, itemId: string, dependsOnId: string): void {
    const store = triage.storage.store;
    const target = store.getItem(itemId) ?? store.getFolder(itemId);
    if (!target) return;
    const current = target.dependsOn;
    if (!current.includes(dependsOnId)) return;

    target.replace({ depends_on: current.filter((id) => id !== dependsOnId) });
    store.updateOne(target);
  }

  @action
  startLinkingDep(state: AppViewState, itemId: string, mode: "depends-on" | "blocks"): void {
    state.linkingDep = { itemId, mode };
    state.hoveredDepId = null;
    setSingleSelection(state, itemId);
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
    const dependent =
      triage.storage.store.getItem(dependentId) ?? triage.storage.store.getFolder(dependentId);
    if (dependent && dependent.dependsOn.includes(blockerId)) {
      this.removeDependency(state, dependentId, blockerId);
    } else {
      this.addDependency(state, dependentId, blockerId);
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
  setActivePrismItem(state: AppViewState, id: string | null): void {
    if (state.activePrismItemId !== id) {
      state.activePrismItemId = id;
    }
  }

  @action
  setImportancePreview(state: AppViewState, preview: ImportancePreviewState | null): void {
    const cur = state.importancePreview;
    if (preview === null) {
      if (cur !== null) state.importancePreview = null;
      return;
    }
    const clamped = normalizeImportance(preview.importance);
    if (cur && cur.itemId === preview.itemId && cur.importance === clamped) return;
    state.importancePreview = { itemId: preview.itemId, importance: clamped };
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
    const ladder = state.priorityQueueZones.importanceLadder.map((e) => ({
      id: e.id,
      score: e.queueImportance,
      belowThreshold: e.zone === "belowThreshold",
    }));
    const prism = state.getNodePrism(id);
    const localImportance = computeValidNudgedLocal(
      ladder,
      id,
      direction,
      state.priorityMinScore,
      {
        parentMultiplier: prism.parentMultiplier,
        hasRatedAncestor: prism.hasRatedAncestor,
        descendantIds: state.getDescendantIds(id),
      }
    );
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
    state.priorityHorizon = horizon;
  }

  @action
  setCombinePriorityColumn(state: AppViewState, combined: boolean): void {
    state.combinePriorityColumn = combined;
  }

  @action
  setPriorityFormula(state: AppViewState, formula: PriorityFormulaId): void {
    state.priorityFormula = formula;
  }

  @action
  setPriorityMinScore(state: AppViewState, minScore: number): void {
    state.priorityMinScore = Math.round(Math.max(0, Math.min(10, minScore)) * 10) / 10;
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
