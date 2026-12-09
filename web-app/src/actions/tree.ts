import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { createId } from "sivkit/util/base";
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
  computePeriodicSchedule,
  formatPeriodDays,
  isFrozenTask,
  isReviewableNode,
  isReviewEligibleIgnoringImportance,
  type IssueStatus,
  type ItemKind,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  parsePeriodDays,
  PriorityHorizon,
  resolvePeriodicLeeway,
  solveLocalImportance,
  spreadImportancesIncremental,
  TaskItem,
  todayIso,
  TREE_ROOT_ID,
} from "../model/TaskItem";
import { TreeNode } from "../model/TreeNode";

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
  if (state.reviewMode && state.reviewId) {
    // If the user deliberately clicked another row (e.g. a Folder) during Review, target that row
    if (
      state.selectedId &&
      state.selectedId !== state.reviewId &&
      state.selectedIds.has(state.selectedId)
    ) {
      return rootMostOnly
        ? getRootMostIds(state, state.selectedIds)
        : Array.from(state.selectedIds);
    }
    return [state.reviewId];
  }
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

function collectStoreTreeRows(
  store: TriageStore,
  hidePrivate: boolean,
  collapsedIds: ReadonlySet<string>,
  sessionIds: ReadonlySet<string> = new Set()
): StoreRowSummary[] {
  const childrenByParent = new Map<string, AnyTreeNode[]>();

  for (const entity of store.find({})) {
    if (
      !(entity instanceof Folder) &&
      !(entity instanceof TaskItem) &&
      !(entity instanceof Note && !entity.url)
    ) {
      continue;
    }
    if (entity.archivedAt || (hidePrivate && entity.isPrivate)) continue;
    let bucket = childrenByParent.get(entity.parentId);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(entity.parentId, bucket);
    }
    bucket.push(entity);
  }

  const rows: StoreRowSummary[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string, ancestorTimedFreeze: boolean, ancestorRatedImportance: number | null) => {
    for (const node of TreeNode.sortByRank(childrenByParent.get(parentId) || [])) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const isPeriodicHost = node instanceof Folder && node.isPeriodic;
      const visibleKids = childrenByParent.get(node.id) || [];
      const isBarePeriodicHost = isPeriodicHost && visibleKids.length === 0;
      const hasTimedFreeze =
        ancestorTimedFreeze ||
        (!(node instanceof Note) && node.frozen && Boolean(node.leewayUntil));
      const ownImp = node instanceof TaskItem || node instanceof Folder ? node.importance : null;
      const nodeSummary = {
        nodeKind: (node instanceof Folder ? "folder" : node instanceof TaskItem ? "issue" : "note") as ItemKind,
        status: node instanceof TaskItem ? node.status : ("" as IssueStatus),
        importance: ownImp,
        inheritedImportance: ancestorRatedImportance,
        metadata: node.metadata,
        isBarePeriodicHost,
      };
      const inheritedOnly = normalizeImportance(ownImp) === null && ancestorRatedImportance !== null;
      const reviewable =
        isReviewableNode(nodeSummary, hasTimedFreeze) ||
        (!inheritedOnly &&
          sessionIds.has(node.id) &&
          isReviewEligibleIgnoringImportance(nodeSummary, hasTimedFreeze));
      rows.push({ id: node.id, reviewable });
      if (!collapsedIds.has(node.id)) {
        const nextAncRated =
          normalizeImportance(ownImp) !== null ? ownImp : ancestorRatedImportance;
        walk(node.id, hasTimedFreeze, nextAncRated);
      }
    }
  };
  walk(TREE_ROOT_ID, false, null);
  return rows;
}

function advanceReviewAfterMutation(state: AppViewState, prevRowIdx: number | null): void {
  if (!state.reviewMode) return;
  const sessionSet = new Set(state.reviewSessionIds);
  const rows = collectStoreTreeRows(
    triage.storage.store,
    state.hidePrivate,
    state.collapsedIds,
    sessionSet
  );
  const reviewable = rows.filter((r) => r.reviewable);
  if (reviewable.length === 0) {
    state.reviewId = null;
    clearSelectionState(state);
    return;
  }
  if (state.reviewId && reviewable.some((r) => r.id === state.reviewId)) {
    setSingleSelection(state, state.reviewId);
    return;
  }
  const start = prevRowIdx !== null && prevRowIdx >= 0 ? Math.min(prevRowIdx, rows.length) : 0;
  const next = rows.slice(start).find((r) => r.reviewable) || reviewable[reviewable.length - 1];
  state.reviewId = next.id;
  setSingleSelection(state, next.id);
}

/** Reconcile Review Mode cursor against the live store after external/bulk writes (suggestions, undo/redo). */
export function reconcileReviewSelection(state: AppViewState): void {
  if (!state.reviewMode) return;
  const prevIdx = state.reviewId
    ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
    : 0;
  advanceReviewAfterMutation(state, prevIdx >= 0 ? prevIdx : 0);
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
    clearSelectionState(state);
    return;
  }
  const nextIdx = Math.min(prevRowIdx, rows.length - 1);
  const nextId = rows[nextIdx].id;
  setSingleSelection(state, nextId, { openDetail: hadDetailOpen });
}

function pruneHiddenPrivateUiState(state: AppViewState, prevRowIdx: number | null = null): void {
  if (!state.hidePrivate) return;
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
      pruneSelection(state, (sid) => movedIds.has(sid));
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
    if (next) state.collapsedIds.add(id);
    else state.collapsedIds.delete(id);
  }

  @action
  setFreezeState(state: AppViewState, id: string, frozen: boolean): void {
    const store = triage.storage.store;
    const target = ensureIssueOrFolderInStore(store, id);
    if (!target) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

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

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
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
    const prevIdx =
      state.reviewMode && target.frozen
        ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
        : null;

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
    if (prevIdx !== null) advanceReviewAfterMutation(state, prevIdx);
  }

  @action
  setHostPeriodLeeway(_state: AppViewState, id: string, leewaySpec: string): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing || !(existing instanceof Folder) || !existing.isPeriodic) return;
    const norm = normalizeLeewaySpec(leewaySpec, false);
    const prev = normalizeLeewaySpec(existing.periodLeeway, false);
    if (norm === prev) return;
    existing.replace({ period_leeway: norm || null });
    store.updateOne(existing);
  }

  @action
  setTemplateLeeway(_state: AppViewState, id: string, leewaySpec: string): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing || existing instanceof Folder) return;
    const norm = normalizeLeewaySpec(leewaySpec, true);
    const prev = normalizeLeewaySpec(
      existing.metadata ? String(existing.metadata["periodic-leeway"] ?? "") : "",
      true
    );
    if (norm === prev && (!norm ? !("periodic-leeway" in (existing.metadata || {})) : true)) {
      return;
    }
    if (existing instanceof TaskItem) {
      const nextMeta = { ...existing.metadata };
      if (norm) nextMeta["periodic-leeway"] = norm;
      else delete nextMeta["periodic-leeway"];
      existing.replace({ metadata: nextMeta });
      store.updateOne(existing);
    } else {
      const nextMeta: Record<string, unknown> = { ...existing.metadata };
      if (norm) nextMeta["periodic-leeway"] = norm;
      else delete nextMeta["periodic-leeway"];
      existing.replace({ metadata: nextMeta, modified_at: new Date().toISOString() });
      store.updateOne(existing);
    }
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

  private _spawnPeriodicOccurrence(
    state: AppViewState,
    hostId: string,
    mode: "current" | "next"
  ): void {
    const store = triage.storage.store;
    const host = store.getFolder(hostId);
    if (!host || !host.isPeriodic) return;

    const norm = normalizePeriodSpec(host.period) || "1w";
    const anchor =
      host.periodAnchor && /^\d{4}-\d{2}-\d{2}$/.test(host.periodAnchor)
        ? host.periodAnchor
        : host.createdAt.slice(0, 10) || todayIso();
    const sched = computePeriodicSchedule(norm, host.periodDays, anchor, todayIso());
    if (!sched) return;
    const occIso = mode === "current" ? sched.current : sched.next;
    const nextOccIso = mode === "current" ? sched.next : sched.following;
    const hostLeeway = resolvePeriodicLeeway(occIso, nextOccIso, host.periodLeeway);

    const changes: Change[] = [];

    // If linked items already exist for (host.id, occIso) (open, done, rejected, or archived),
    // delete them and their subtrees atomically (rescuing any agents) before recreating from template.
    const existingMatched: AnyTreeNode[] = [];
    const existingMatchedIds = new Set<string>();
    for (const ent of Array.from(store.find({}))) {
      if (!(ent instanceof TaskItem || ent instanceof Folder)) continue;
      if (ent.id === host.id) continue;
      if ((ent.metadata["periodic-host"] || "").trim() !== host.id) continue;
      const entOcc =
        (ent.metadata["periodic-occ"] || "").trim() ||
        (ent instanceof TaskItem ? ent.leewayUntil || "" : "");
      if (entOcc !== occIso) continue;
      existingMatched.push(ent);
      existingMatchedIds.add(ent.id);
    }
    const existingRoots = existingMatched.filter((n) => !existingMatchedIds.has(n.parentId));
    const removedIds = new Set<string>();
    if (existingRoots.length > 0) {
      const toRemove: AnyTreeNode[] = [];
      const collectRemove = (node: AnyTreeNode) => {
        if (removedIds.has(node.id)) return;
        removedIds.add(node.id);
        for (const child of store.treeChildrenOf(node.id)) {
          collectRemove(child);
        }
        toRemove.push(node);
      };
      for (const root of existingRoots) collectRemove(root);

      const rescueRankByParent = new Map<string, number>();
      for (const root of existingRoots) {
        const rescueParent =
          store.findEnclosingFolderId(root.parentId, removedIds) ?? BUFFER_ROOT_ID;
        if (!rescueRankByParent.has(rescueParent)) {
          const existingAg = store.agentsOf(rescueParent);
          rescueRankByParent.set(
            rescueParent,
            existingAg.length > 0 ? existingAg[0].rank / 2 : 1
          );
        }
      }
      for (const node of toRemove) {
        const rescueParent =
          store.findEnclosingFolderId(node.parentId, removedIds) ?? BUFFER_ROOT_ID;
        let rescueRank = rescueRankByParent.get(rescueParent);
        if (rescueRank === undefined) {
          const existingAg = store.agentsOf(rescueParent);
          rescueRank = existingAg.length > 0 ? existingAg[0].rank / 2 : 1;
        }
        for (const agent of store.agentsOf(node.id)) {
          const nextAgent = agent.copy();
          nextAgent.replace({
            parent_id: rescueParent,
            pending_dispatch: false,
            rank: rescueRank,
          });
          changes.push(agent.changeFrom(nextAgent));
          rescueRank = rescueRank / 2;
        }
        rescueRankByParent.set(rescueParent, rescueRank);
      }

      for (const entity of Array.from(store.find({}))) {
        if (removedIds.has(entity.id)) continue;
        if (!(entity instanceof TaskItem || entity instanceof Folder)) continue;
        const deps = entity.dependsOn;
        if (!deps.some((d) => removedIds.has(d))) continue;
        const nextEnt = entity.copy();
        nextEnt.replace({ depends_on: deps.filter((d) => !removedIds.has(d)) });
        changes.push(entity.changeFrom(nextEnt));
      }

      for (const node of toRemove) {
        changes.push(Change.delete(node));
      }
    }

    const directChildren = store
      .treeChildrenOf(host.id)
      .filter((k) => !k.archivedAt);
    const templateRoots = directChildren.filter((k) => !(k instanceof Note && Boolean(k.url)));
    const hostAttachments = directChildren.filter(
      (k): k is Note => k instanceof Note && Boolean(k.url)
    );

    // Allocate ranks strictly after `host` inside `host.parentId`
    const countNeeded = Math.max(1, templateRoots.length);
    const siblings = store
      .treeChildrenOf(host.parentId)
      .filter(
        (s) =>
          s.id !== host.id &&
          !removedIds.has(s.id) &&
          !(s instanceof Note && Boolean(s.url))
      );
    let nextSibRank: number | null = null;
    for (const s of siblings) {
      if (s.rank > host.rank && (nextSibRank === null || s.rank < nextSibRank)) {
        nextSibRank = s.rank;
      }
    }
    const topRanks: number[] = [];
    if (nextSibRank !== null) {
      const step = (nextSibRank - host.rank) / (countNeeded + 1);
      for (let i = 0; i < countNeeded; i++) topRanks.push(host.rank + step * (i + 1));
    } else {
      for (let i = 0; i < countNeeded; i++) topRanks.push(host.rank + (i + 1));
    }

    const nowIso = new Date().toISOString();

    if (templateRoots.length === 0) {
      const baseTitle = host.title.trim() || "Untitled";
      const bareMeta: Record<string, string> = {
        "periodic-host": host.id,
        "periodic-occ": occIso,
      };
      if (normalizeLeewaySpec(host.periodLeeway, false) === "none") {
        bareMeta["leeway-override"] = "none";
      }
      const spawned = TaskItem.create(host.parentId, `${baseTitle} (${occIso})`, topRanks[0], {
        description: host.description,
        status: "ready",
        importance: host.importance,
        frozen: false,
        leeway_until: hostLeeway.leewayUntil,
        leeway_since: hostLeeway.leewaySince,
        private: host.isPrivate,
        created_at: nowIso,
        metadata: bareMeta,
      });
      changes.push(Change.create(spawned));
      for (const att of hostAttachments) {
        const attCopy = Note.create({
          parentId: spawned.id,
          text: att.text,
          url: att.url,
          style: att.style,
          metadata: att.metadata,
          rank: att.rank,
          created_at: nowIso,
          private: att.isPrivate,
        });
        changes.push(Change.create(attCopy));
      }
    } else {
      const templateNodes: Array<{ node: AnyTreeNode; isRoot: boolean }> = [];
      const idMap = new Map<string, string>();
      const visited = new Set<string>();

      const collect = (node: AnyTreeNode, isRoot: boolean) => {
        if (visited.has(node.id)) return;
        visited.add(node.id);
        idMap.set(node.id, createId());
        templateNodes.push({ node, isRoot });
        for (const kid of store.treeChildrenOf(node.id)) {
          if (!kid.archivedAt) collect(kid, false);
        }
      };
      for (const rootTpl of templateRoots) collect(rootTpl, true);

      let rankIdx = 0;
      for (const { node: tpl, isRoot } of templateNodes) {
        const newId = idMap.get(tpl.id)!;
        const newParent = isRoot ? host.parentId : idMap.get(tpl.parentId)!;
        const newRank = isRoot ? topRanks[rankIdx++] : tpl.rank;

        if (tpl instanceof Folder) {
          const title = isRoot ? `${tpl.title.trim() || "Untitled"} (${occIso})` : tpl.title;
          const folderImp =
            isRoot && host.importance !== null
              ? normalizeImportance((tpl.importance ?? 1) * host.importance)
              : tpl.importance;
          const cloned = Folder.create({
            id: newId,
            parentId: newParent,
            title,
            rank: newRank,
            createdAt: nowIso,
            description: tpl.description,
            isProject: tpl.isProject,
            isPeriodic: false,
            done: false,
            importance: folderImp,
            frozen: false,
            leewayUntil: null,
            leewaySince: null,
            dependsOn: tpl.dependsOn.map((d) => idMap.get(d) ?? d),
            t3ProjectId: tpl.t3ProjectId,
            background: tpl.isProject && tpl.background ? { ...tpl.background } : null,
            isPrivate: tpl.isPrivate || host.isPrivate,
            metadata: { ...tpl.metadata, "periodic-host": host.id, "periodic-occ": occIso },
          });
          changes.push(Change.create(cloned));
        } else if (tpl instanceof TaskItem) {
          const title = isRoot ? `${tpl.title.trim() || "Untitled"} (${occIso})` : tpl.title;
          const status: IssueStatus =
            tpl.status && tpl.status !== "done" && tpl.status !== "rejected"
              ? tpl.status
              : "ready";
          // Fold host's prism multiplier onto direct spawned roots; nested descendants keep local multiplier
          const imp =
            isRoot && host.importance !== null
              ? normalizeImportance((tpl.importance ?? 1) * host.importance)
              : tpl.importance;
          const nextMeta = { ...tpl.metadata };
          const rawChildLeeway = (nextMeta["periodic-leeway"] || "").trim();
          const normChildLeeway = normalizeLeewaySpec(rawChildLeeway, true);
          delete nextMeta["periodic-leeway"];
          nextMeta["periodic-host"] = host.id;
          nextMeta["periodic-occ"] = occIso;
          const effLeewaySpec = normChildLeeway || host.periodLeeway;
          const itemLeeway = resolvePeriodicLeeway(occIso, nextOccIso, effLeewaySpec);
          if (effLeewaySpec === "none") {
            nextMeta["leeway-override"] = "none";
          } else {
            delete nextMeta["leeway-override"];
          }
          const cloned = TaskItem.create(newParent, title, newRank, {
            id: newId,
            created_at: nowIso,
            description: tpl.description,
            status,
            importance: imp,
            tomatoes: 0,
            frozen: false,
            leeway_until: itemLeeway.leewayUntil,
            leeway_since: itemLeeway.leewaySince,
            depends_on: tpl.dependsOn.map((d) => idMap.get(d) ?? d),
            human_assignee: tpl.humanAssignee,
            last_assignee_name: null,
            private: tpl.isPrivate || host.isPrivate,
            metadata: nextMeta,
          });
          changes.push(Change.create(cloned));
        } else if (!tpl.url) {
          const { title: rawTitle, body } = splitNoteTitleAndBody(tpl.text);
          const baseTitle = rawTitle.trim() || "Untitled";
          const title = isRoot ? `${baseTitle} (${occIso})` : baseTitle;
          const strMeta: Record<string, string> = {};
          for (const [k, v] of Object.entries(tpl.metadata)) {
            if (v !== undefined && v !== null) strMeta[k] = String(v);
          }
          const rawChildLeeway = (strMeta["periodic-leeway"] || "").trim();
          const normChildLeeway = normalizeLeewaySpec(rawChildLeeway, true);
          delete strMeta["periodic-leeway"];
          strMeta["periodic-host"] = host.id;
          strMeta["periodic-occ"] = occIso;
          const effLeewaySpec = normChildLeeway || host.periodLeeway;
          const noteLeeway = resolvePeriodicLeeway(occIso, nextOccIso, effLeewaySpec);
          if (effLeewaySpec === "none") {
            strMeta["leeway-override"] = "none";
          } else {
            delete strMeta["leeway-override"];
          }
          const cloned = TaskItem.create(newParent, title, newRank, {
            id: newId,
            created_at: nowIso,
            description: body,
            status: "ready",
            importance: isRoot ? host.importance : null,
            tomatoes: 0,
            frozen: false,
            leeway_until: noteLeeway.leewayUntil,
            leeway_since: noteLeeway.leewaySince,
            depends_on: [],
            human_assignee: null,
            last_assignee_name: null,
            private: tpl.isPrivate || host.isPrivate,
            metadata: strMeta,
          });
          changes.push(Change.create(cloned));
        } else {
          const cloned = Note.create({
            id: newId,
            parentId: newParent,
            text: tpl.text,
            url: tpl.url || undefined,
            style: tpl.style,
            metadata: tpl.metadata,
            rank: newRank,
            created_at: nowIso,
            private: tpl.isPrivate || host.isPrivate,
          });
          changes.push(Change.create(cloned));
        }
      }
    }

    store.applyDelta(Delta.fromChanges(changes));
    // Ensure host's parent is expanded so the newly spawned sibling is immediately visible
    if (host.parentId && host.parentId !== TREE_ROOT_ID) {
      state.collapsedIds.delete(host.parentId);
    }
  }

  @action
  spawnCurrentPeriodicOccurrence(state: AppViewState, hostId: string): void {
    this._spawnPeriodicOccurrence(state, hostId, "current");
  }

  @action
  spawnNextPeriodicOccurrence(state: AppViewState, hostId: string): void {
    this._spawnPeriodicOccurrence(state, hostId, "next");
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
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;
    target.replace({ importance: clamped });
    store.updateOne(target);
    // Reconcile against live store directly (not stale MobX projection) in case rating an ancestor
    // excluded the currently reviewed unrated child from the Review session.
    if (state.reviewMode && clamped !== null && state.reviewId && state.reviewId !== id) {
      advanceReviewAfterMutation(state, prevIdx);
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
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;
    node.replace({ private: isPrivate });
    triage.storage.store.updateOne(node);

    if (isPrivate && state.hidePrivate) {
      pruneHiddenPrivateUiState(state, prevIdx);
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
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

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
    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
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

    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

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
      pruneHiddenPrivateUiState(state, prevIdx);
    }
    if (state.reviewMode) {
      if (state.reviewId === id && !state.reviewSessionIds.includes(id)) {
        state.reviewSessionIds = [...state.reviewSessionIds, id];
      }
      advanceReviewAfterMutation(state, prevIdx);
    }
  }

  @action
  setIssueStatus(state: AppViewState, id: string, status: IssueStatus): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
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
      return;
    }
    const item = ensureTaskItemInStore(store, id);
    if (!item) return;
    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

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

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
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
    if (!state.showArchive) {
      pruneSelection(state, (sid) => triage.storage.store.isEffectivelyArchived(sid));
    }
  }

  @action
  setArchivedState(state: AppViewState, id: string, archived: boolean): void {
    if (archived) {
      this.archiveItems(state, [id]);
      return;
    }
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    node.replace({ archived_at: null });
    triage.storage.store.updateOne(node);
  }

  /**
   * Archive one or more TreeNodes (and/or explicitly selected settled Agents) atomically:
   * - Records `last_assignee_name` on swept TaskItems.
   * - Removes agents listed in `opts.archiveAgentIds` (and already-archived agents not in
   *   `opts.keepAgentIds`) from TriageTree.
   * - Rescues all remaining agents on swept nodes — including settled agents left unchecked —
   *   to the nearest surviving non-archived enclosing Folder lobby (or Buffer).
   */
  @action
  archiveItems(
    state: AppViewState,
    ids: readonly string[],
    opts?: {
      archiveAgentIds?: readonly string[];
      keepAgentIds?: readonly string[];
    }
  ): number {
    const store = triage.storage.store;
    const nowIso = new Date().toISOString();
    const idSet = new Set(ids);
    const archiveAgentIdSet = new Set(opts?.archiveAgentIds ?? []);
    const keepAgentIdSet = new Set(opts?.keepAgentIds ?? []);
    const newlyArchivedRootIds = new Set<string>();
    const rootNodes: AnyTreeNode[] = [];

    for (const id of idSet) {
      const node = store.getNode(id);
      if (!node || node.archivedAt) continue;
      newlyArchivedRootIds.add(node.id);
      rootNodes.push(node);
    }
    if (rootNodes.length === 0 && archiveAgentIdSet.size === 0) return 0;

    // Collect every node swept into the archive (root + non-archived descendants)
    const sweptNodes: AnyTreeNode[] = [];
    const sweptIds = new Set<string>();
    const collectSubtree = (node: AnyTreeNode) => {
      if (sweptIds.has(node.id)) return;
      sweptIds.add(node.id);
      sweptNodes.push(node);
      for (const kid of store.treeChildrenOf(node.id)) {
        if (!kid.archivedAt) collectSubtree(kid);
      }
    };
    for (const root of rootNodes) {
      collectSubtree(root);
    }

    const changes: Change[] = [];
    const rescueRankByParent = new Map<string, number>();
    const nextRescueRank = (parentId: string): number => {
      const prev = rescueRankByParent.get(parentId);
      if (prev !== undefined) {
        const next = prev / 2;
        rescueRankByParent.set(parentId, next);
        return next;
      }
      const existing = store.agentsOf(parentId);
      const first = existing.length > 0 ? existing[0].rank / 2 : 1;
      rescueRankByParent.set(parentId, first);
      return first;
    };

    const handledAgentIds = new Set<string>();
    const removedAgentIds = new Set<string>();

    for (const swept of sweptNodes) {
      const agentsHere = store.agentsOf(swept.id);
      let recordedName: string | null = null;
      if (agentsHere.length > 0) {
        recordedName = agentsHere[0].name || null;
      } else if (swept instanceof TaskItem && swept.humanAssignee) {
        recordedName = state.selfName || "Me";
      }

      const isRoot = newlyArchivedRootIds.has(swept.id);
      if (isRoot || (swept instanceof TaskItem && recordedName && !swept.lastAssigneeName)) {
        const updated = swept.copy();
        if (swept instanceof TaskItem) {
          updated.replace({
            ...(isRoot ? { archived_at: nowIso } : {}),
            ...(recordedName ? { last_assignee_name: recordedName } : {}),
          });
        } else if (isRoot) {
          updated.replace({ archived_at: nowIso });
        }
        changes.push(swept.changeFrom(updated));
      }

      // Handle agents under this swept node
      const rescueParent =
        store.findEnclosingFolderId(swept.parentId, sweptIds) ?? BUFFER_ROOT_ID;
      for (const ag of agentsHere) {
        if (handledAgentIds.has(ag.id)) continue;
        handledAgentIds.add(ag.id);
        const shouldRemove =
          archiveAgentIdSet.has(ag.id) ||
          (ag instanceof T3Thread && ag.archived && !keepAgentIdSet.has(ag.id));
        if (shouldRemove) {
          changes.push(Change.delete(ag));
          removedAgentIds.add(ag.id);
          continue;
        }
        const updatedAg = ag.copy();
        updatedAg.replace({
          parent_id: rescueParent,
          pending_dispatch: false,
          rank: nextRescueRank(rescueParent),
        });
        changes.push(ag.changeFrom(updatedAg));
      }
    }

    // Remove explicitly archived agents that live outside the swept nodes (e.g. lobbies, Buffer, open issues)
    for (const aid of archiveAgentIdSet) {
      if (handledAgentIds.has(aid)) continue;
      const ag = store.getAgent(aid);
      if (!ag) continue;
      handledAgentIds.add(aid);
      changes.push(Change.delete(ag));
      removedAgentIds.add(ag.id);
    }

    const prevIdx =
      state.reviewMode && state.reviewId
        ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
        : null;

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }

    if (state.activeChatThreadId && removedAgentIds.has(state.activeChatThreadId)) {
      state.activeChatThreadId = null;
    }

    const isArchivedNow = (nodeId: string): boolean => store.isEffectivelyArchived(nodeId);

    pruneSelection(state, isArchivedNow);
    if (state.editingId && isArchivedNow(state.editingId)) {
      state.editingId = null;
    }
    if (state.linkingDep && isArchivedNow(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.reviewMode && state.reviewId && isArchivedNow(state.reviewId)) {
      advanceReviewAfterMutation(state, prevIdx);
    }
    return newlyArchivedRootIds.size + removedAgentIds.size;
  }

  /**
   * Archive selected settled items and settled T3 agents together.
   * Dispatches `thread.archive` in T3 for each selected agent before removing it from TriageTree;
   * any agent whose T3 archive fails is preserved (and drops to lobby if its issue was archived).
   */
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
    const store = triage.storage.store;
    const succeededAgentIds: string[] = [];
    const failedAgents: Array<{ id: string; name: string; error: string }> = [];

    const uniqueAgentIds = Array.from(new Set(agentIds));
    const results = await Promise.allSettled(
      uniqueAgentIds.map(async (aid) => {
        const ag = store.getAgent(aid);
        if (!ag) return { id: aid, skipped: true };
        if (ag instanceof T3Thread && !ag.archived) {
          await triage.t3.updateThreadState(ag.id, "archive");
        }
        return { id: aid, skipped: false };
      })
    );

    results.forEach((res, idx) => {
      const aid = uniqueAgentIds[idx];
      if (res.status === "fulfilled") {
        if (!res.value.skipped) succeededAgentIds.push(aid);
      } else {
        const ag = store.getAgent(aid);
        const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
        failedAgents.push({ id: aid, name: ag?.name || aid, error: msg });
      }
    });

    const keepAll = [...keepAgentIds, ...failedAgents.map((f) => f.id)];
    const archivedItemsCount = itemIds.filter((id) => {
      const node = store.getNode(id);
      return Boolean(node && !node.archivedAt);
    }).length;
    this.archiveItems(state, itemIds, {
      archiveAgentIds: succeededAgentIds,
      keepAgentIds: keepAll,
    });

    return {
      archivedItems: archivedItemsCount,
      archivedAgents: succeededAgentIds.length,
      failedAgents,
    };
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
    const prevIdx = state.visibleTreeRows.findIndex((r) => r.item.id === id);
    const wasTreeRow = prevIdx >= 0;
    const hadDetailOpen = state.detailOpen;
    const deletedSelection = Array.from(state.selectedIds).some(
      (sid) => sid === id || store.isDescendant(id, sid)
    );

    store.removeSubtree(id);
    if (state.linkingDep && (state.linkingDep.itemId === id || !store.getNode(state.linkingDep.itemId))) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.reviewMode && state.reviewId && !store.getNode(state.reviewId)) {
      state.reviewId = null;
    }

    if (wasTreeRow && deletedSelection) {
      selectAfterDelete(state, prevIdx, hadDetailOpen);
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
    const firstIdx = state.visibleTreeRows.findIndex((r) => ids.includes(r.item.id));
    const hadDetailOpen = state.detailOpen;

    for (const id of ids) {
      store.removeSubtree(id);
    }
    if (state.linkingDep && !store.getNode(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (state.reviewId && !store.getNode(state.reviewId)) {
      state.reviewId = null;
    }

    selectAfterDelete(state, firstIdx >= 0 ? firstIdx : null, hadDetailOpen);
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

    const prevIdx = state.reviewMode
      ? state.visibleTreeRows.findIndex((r) => r.item.id === state.reviewId)
      : null;

    target.replace({ depends_on: [...current, dependsOnId] });
    store.updateOne(target);

    if (state.reviewMode) {
      advanceReviewAfterMutation(state, prevIdx);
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

      const initialRows = collectStoreTreeRows(store, state.hidePrivate, state.collapsedIds);
      state.reviewSessionIds = initialRows.filter((r) => r.reviewable).map((r) => r.id);
      advanceReviewAfterMutation(state, 0);
    }
  }

  @action
  stepReview(state: AppViewState, delta: number): void {
    if (!state.reviewMode) return;
    const rev = state.reviewSessionRows;
    if (!rev.length) {
      state.reviewId = null;
      clearSelectionState(state);
      return;
    }
    const curIdx = rev.findIndex((r) => r.item.id === state.reviewId);
    let nextIdx: number;
    if (curIdx >= 0) {
      nextIdx = Math.max(0, Math.min(rev.length - 1, curIdx + delta));
    } else if (state.reviewId) {
      const vis = state.visibleTreeRows;
      const visIdx = vis.findIndex((r) => r.item.id === state.reviewId);
      if (visIdx >= 0 && delta > 0) {
        const after = vis.slice(visIdx + 1).find((r) => state.reviewSessionItemIds.has(r.item.id));
        nextIdx = after ? rev.findIndex((r) => r.item.id === after.item.id) : rev.length - 1;
      } else if (visIdx >= 0 && delta < 0) {
        const before = [...vis.slice(0, visIdx)].reverse().find((r) => state.reviewSessionItemIds.has(r.item.id));
        nextIdx = before ? rev.findIndex((r) => r.item.id === before.item.id) : 0;
      } else {
        nextIdx = 0;
      }
    } else {
      nextIdx = 0;
    }
    const nextId = rev[nextIdx].item.id;
    state.reviewId = nextId;
    setSingleSelection(state, nextId);
  }
}

export const treeActions = new TreeActions();
