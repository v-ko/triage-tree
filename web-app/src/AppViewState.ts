import { computed, makeObservable, observable, ObservableMap, ObservableSet } from "mobx";
import { DeltaData } from "sivkit/model/Delta";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  BUFFER_ROOT_ID,
  computeDerivedNodeStates,
  computePeriodPhase,
  DerivedNodeState,
  isArchivedMeta,
  isFrozenMeta,
  isFrozenRipenedMeta,
  isPeriodicDueMeta,
  isPeriodicMeta,
  isPrivateMeta,
  isProjectMeta,
  isReviewableItem,
  isSelfAssigneeUri,
  ItemMetadata,
  normalizePeriodSpec,
  parseDependsOn,
  parseImportance,
  PeriodPhaseInfo,
  PhaseScale,
  TaskItem,
  TaskItemData,
  TREE_ROOT_ID,
} from "./model/TaskItem";
import {
  KanbanCard,
  KanbanCardData,
  KanbanColumn,
  KanbanColumnData,
} from "./model/Kanban";
import {
  isLocalT3Ref,
  Note,
  NoteData,
  parseT3ThreadUri,
  T3ThreadRef,
} from "./model/Note";
import {
  inspectSuggestionDelta,
  parseDeltaData,
  Suggestion,
  SuggestionData,
  TreeDeltaInspection,
} from "./model/Suggestion";
import {
  EMPTY_T3_CATALOG,
  type T3Catalog,
  type T3ThreadLiveState,
} from "./services/T3Service";
import { loadUiState } from "./services/UiStatePersistence";

export interface VisibleTreeRow {
  item: TaskItemViewState;
  depth: number;
  effFrozen: boolean;
  effSettled: boolean;
  effPrivate: boolean;
  derivedFrozenUntil?: string | null;
  derivedFrozenSince?: string;
  isBlocked: boolean;
  blockerCount: number;
  dependantCount: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  reviewable: boolean;
}

export interface ArchivableSettledItem {
  item: TaskItemViewState;
  chain: string[];
  nestedCount: number;
}

export interface ArchivedTreeRow {
  item: TaskItemViewState;
  depth: number;
  chain: string[];
  isRootArchived: boolean;
}

export interface LinkingDepState {
  itemId: string;
  mode: "depends-on" | "blocks";
}

export interface UndoEntry {
  label: string;
  delta: DeltaData;
}

export interface ResolvedSuggestion {
  suggestion: SuggestionViewState;
  delta: DeltaData;
  treeInspection: TreeDeltaInspection;
  problems: string[];
}

export class TaskItemViewState extends ProjectedViewState {
  _data: TaskItemData;

  constructor(entity: TaskItem) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: TaskItem): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get parentId(): string {
    return this._data.parent_id;
  }
  get title(): string {
    return this._data.title;
  }
  get notes(): string {
    return this._data.notes;
  }
  get rank(): number {
    return this._data.rank;
  }
  get collapsed(): boolean {
    return this._data.collapsed;
  }
  get metadata(): ItemMetadata {
    return this._data.metadata || {};
  }
  get isFrozenSelf(): boolean {
    return isFrozenMeta(this._data.metadata);
  }
  get isFrozenRipened(): boolean {
    return isFrozenRipenedMeta(this._data.metadata);
  }
  get isPeriodicSelf(): boolean {
    return isPeriodicMeta(this._data.metadata);
  }
  get isPeriodicDue(): boolean {
    return isPeriodicDueMeta(this._data.metadata);
  }
  get periodSpec(): string {
    return normalizePeriodSpec(this._data.metadata?.period);
  }
  get periodDays(): string {
    return this._data.metadata?.["period-days"] || "";
  }
  get nextDue(): string {
    return this._data.metadata?.["next-due"] || "";
  }
  get lastDone(): string {
    return this._data.metadata?.["last-done"] || "";
  }
  get isDone(): boolean {
    return this._data.metadata?.status === "done";
  }
  get isRejected(): boolean {
    return this._data.metadata?.status === "rejected";
  }
  get isReady(): boolean {
    return this._data.metadata?.status === "ready";
  }
  get isInProgressExplicit(): boolean {
    return this._data.metadata?.status === "in-progress";
  }
  get isInProgress(): boolean {
    return !this.isDone && !this.isRejected && (this.isInProgressExplicit || Boolean(this.assignee));
  }
  get isPrivateSelf(): boolean {
    return isPrivateMeta(this._data.metadata);
  }
  get isProjectSelf(): boolean {
    return isProjectMeta(this._data.metadata);
  }
  get t3ProjectId(): string {
    return this._data.metadata?.["t3-project-id"] || "";
  }
  get isArchivedSelf(): boolean {
    return isArchivedMeta(this._data.metadata);
  }
  get archivedAt(): string {
    return this._data.metadata?.["archived-at"] || "";
  }
  get createdAt(): string {
    return this._data.created_at;
  }
  get dependsOnIds(): string[] {
    return parseDependsOn(this._data.metadata);
  }
  get importance(): number {
    return parseImportance(this._data.metadata);
  }
  get assignee(): string {
    return this._data.metadata?.assignee || "";
  }
  get assigneeTitle(): string {
    return this._data.metadata?.["assignee-title"] || "";
  }
  get isAssigneePending(): boolean {
    return this._data.metadata?.["assignee-pending"] === "true";
  }
  get assigneeT3Ref(): T3ThreadRef | null {
    return this.assignee ? parseT3ThreadUri(this.assignee) : null;
  }
  get isAssigneeSelf(): boolean {
    return isSelfAssigneeUri(this.assignee);
  }
  getPeriodPhase(scale: PhaseScale): PeriodPhaseInfo | null {
    return computePeriodPhase(this._data.metadata, scale, this._data.created_at);
  }
}

export class KanbanColumnViewState extends ProjectedViewState {
  _data: KanbanColumnData;

  constructor(entity: KanbanColumn) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: KanbanColumn): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get title(): string {
    return this._data.title;
  }
  get rank(): number {
    return this._data.rank;
  }
}

export class KanbanCardViewState extends ProjectedViewState {
  _data: KanbanCardData;

  constructor(entity: KanbanCard) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: KanbanCard): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get columnId(): string {
    return this._data.parent_id;
  }
  get title(): string {
    return this._data.title;
  }
  get notes(): string {
    return this._data.notes;
  }
  get rank(): number {
    return this._data.rank;
  }
}

export class SuggestionViewState extends ProjectedViewState {
  _data: SuggestionData;

  constructor(entity: Suggestion) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: Suggestion): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get delta(): DeltaData {
    return parseDeltaData(this._data.delta_json);
  }
  get note(): string {
    return this._data.note;
  }
  get rank(): number {
    return this._data.rank;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}

export class NoteViewState extends ProjectedViewState {
  _data: NoteData;

  constructor(entity: Note) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: Note): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get parentId(): string {
    return this._data.parent_id;
  }
  get text(): string {
    const t = this._data.content?.text;
    return typeof t === "string" ? t : "";
  }
  get url(): string {
    const u = this._data.content?.url;
    return typeof u === "string" ? u : "";
  }
  get metadata(): Record<string, unknown> {
    return this._data.metadata || {};
  }
  get notesHint(): string {
    const n = this._data.metadata?.notes;
    return typeof n === "string" ? n : "";
  }
  get rank(): number {
    return this._data.rank;
  }
  get created(): string {
    return this._data.created;
  }
  get modified(): string {
    return this._data.modified;
  }
  get t3Ref(): T3ThreadRef | null {
    return this.url ? parseT3ThreadUri(this.url) : null;
  }
}

export class AppViewState {
  connected: boolean = false;
  itemsById: ObservableMap<string, TaskItemViewState> = observable.map();
  notesById: ObservableMap<string, NoteViewState> = observable.map();
  suggestionsById: ObservableMap<string, SuggestionViewState> = observable.map();
  kanbanColumnsById: ObservableMap<string, KanbanColumnViewState> = observable.map();
  kanbanCardsById: ObservableMap<string, KanbanCardViewState> = observable.map();

  t3Connected: boolean = false;
  t3EnvironmentId: string | null = null;
  t3ThreadsById: ObservableMap<string, T3ThreadLiveState> = observable.map();
  t3Catalog: T3Catalog = EMPTY_T3_CATALOG;
  activeChatThreadId: string | null = null;
  chatWidth: number = 480;

  selectedId: string | null = null;
  selectedIds: Set<string> = new Set();
  rangeAnchorId: string | null = null;
  editingId: string | null = null;

  reviewMode: boolean = false;
  reviewId: string | null = null;

  // Locally persisted UI/layout & tree-folding state (never synced as entity mutations)
  hidePrivate: boolean = false;
  showArchive: boolean = false;
  phaseScale: PhaseScale = "1m";
  kanbanCollapsed: boolean = false;
  kanbanHeight: number = 230;
  bufferCollapsed: boolean = false;
  bufferWidth: number = 340;
  selfName: string = "Me";
  collapsedIds: ObservableSet<string> = observable.set();
  hasPersistedCollapsedIds: boolean = false;

  detailId: string | null = null;

  linkingDep: LinkingDepState | null = null;
  hoveredDepId: string | null = null;
  statusBanner: { kind: "info" | "error"; message: string } | null = null;

  hoveredSuggestionId: string | null = null;
  selectedSuggestionId: string | null = null;
  suggestionErrors: ObservableMap<string, string> = observable.map();
  tandemUndoStack: UndoEntry[] = [];
  tandemRedoStack: UndoEntry[] = [];

  constructor() {
    const loaded = loadUiState();
    const v = loaded.values;
    if (v.hidePrivate !== undefined) this.hidePrivate = v.hidePrivate;
    if (v.showArchive !== undefined) this.showArchive = v.showArchive;
    if (v.phaseScale !== undefined) this.phaseScale = v.phaseScale;
    if (v.kanbanCollapsed !== undefined) this.kanbanCollapsed = v.kanbanCollapsed;
    if (v.kanbanHeight !== undefined) this.kanbanHeight = v.kanbanHeight;
    if (v.bufferCollapsed !== undefined) this.bufferCollapsed = v.bufferCollapsed;
    if (v.bufferWidth !== undefined) this.bufferWidth = v.bufferWidth;
    if (v.chatWidth !== undefined) this.chatWidth = v.chatWidth;
    if (v.selfName !== undefined) this.selfName = v.selfName;
    if (v.collapsedIds) {
      for (const id of v.collapsedIds) this.collapsedIds.add(id);
    }
    this.hasPersistedCollapsedIds = loaded.hasCollapsedIds;

    makeObservable(this, {
      connected: observable,
      itemsById: observable,
      notesById: observable,
      suggestionsById: observable,
      kanbanColumnsById: observable,
      kanbanCardsById: observable,
      t3Connected: observable,
      t3EnvironmentId: observable,
      t3ThreadsById: observable,
      t3Catalog: observable.ref,
      activeChatThreadId: observable,
      chatWidth: observable,
      selectedId: observable,
      selectedIds: observable,
      rangeAnchorId: observable,
      editingId: observable,
      reviewMode: observable,
      reviewId: observable,
      hidePrivate: observable,
      showArchive: observable,
      phaseScale: observable,
      kanbanCollapsed: observable,
      kanbanHeight: observable,
      bufferCollapsed: observable,
      bufferWidth: observable,
      selfName: observable,
      collapsedIds: observable,
      detailId: observable,
      linkingDep: observable,
      hoveredDepId: observable,
      statusBanner: observable.ref,
      hoveredSuggestionId: observable,
      selectedSuggestionId: observable,
      suggestionErrors: observable,
      tandemUndoStack: observable,
      tandemRedoStack: observable,
      childrenByParentId: computed,
      notesByParentId: computed,
      derivedNodeStates: computed,
      dependantsById: computed,
      visibleTreeRows: computed,
      archivableSettledItems: computed,
      archivedTreeRows: computed,
      bufferItems: computed,
      bufferNotes: computed,
      unattachedT3Threads: computed,
      reviewableRows: computed,
      detailItem: computed,
      activeChatContext: computed,
      focalItemId: computed,
      suggestions: computed,
      resolvedSuggestions: computed,
      kanbanColumns: computed,
      kanbanCardsByColumnId: computed,
    });
  }

  get childrenByParentId(): Map<string, TaskItemViewState[]> {
    const map = new Map<string, TaskItemViewState[]>();
    for (const item of this.itemsById.values()) {
      let bucket = map.get(item.parentId);
      if (!bucket) {
        bucket = [];
        map.set(item.parentId, bucket);
      }
      bucket.push(item);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TaskItem.sortByRank(list));
    }
    return map;
  }

  get notesByParentId(): Map<string, NoteViewState[]> {
    const map = new Map<string, NoteViewState[]>();
    for (const note of this.notesById.values()) {
      let bucket = map.get(note.parentId);
      if (!bucket) {
        bucket = [];
        map.set(note.parentId, bucket);
      }
      bucket.push(note);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TaskItem.sortByRank(list));
    }
    return map;
  }

  getAncestorChain(parentId: string): string[] {
    const chain: string[] = [];
    const seen = new Set<string>();
    let curId = parentId;
    while (curId && curId !== TREE_ROOT_ID && curId !== BUFFER_ROOT_ID && !seen.has(curId)) {
      seen.add(curId);
      const item = this.itemsById.get(curId);
      if (!item) break;
      chain.push(item.title);
      curId = item.parentId;
    }
    chain.reverse();
    return chain;
  }

  getT3StateForNote(note: NoteViewState): T3ThreadLiveState | null {
    const ref = note.t3Ref;
    if (!ref || !isLocalT3Ref(ref, this.t3EnvironmentId)) return null;
    return this.t3ThreadsById.get(ref.threadId) ?? null;
  }

  get derivedNodeStates(): Map<string, DerivedNodeState> {
    const filteredChildren = new Map<string, TaskItemViewState[]>();
    for (const [parentId, kids] of this.childrenByParentId.entries()) {
      filteredChildren.set(
        parentId,
        this.hidePrivate ? kids.filter((k) => !k.isPrivateSelf) : kids
      );
    }
    return computeDerivedNodeStates(this.itemsById, filteredChildren);
  }

  isEffectivelyDone(itemId: string): boolean {
    return Boolean(this.derivedNodeStates.get(itemId)?.done);
  }

  get dependantsById(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const item of this.itemsById.values()) {
      for (const depId of item.dependsOnIds) {
        if (!this.itemsById.has(depId)) continue;
        let bucket = map.get(depId);
        if (!bucket) {
          bucket = [];
          map.set(depId, bucket);
        }
        bucket.push(item.id);
      }
    }
    return map;
  }

  getDependsOnIds(itemId: string): string[] {
    const item = this.itemsById.get(itemId);
    if (!item) return [];
    return item.dependsOnIds.filter((id) => this.itemsById.has(id));
  }

  getOpenBlockerIds(itemId: string): string[] {
    return this.getDependsOnIds(itemId).filter((id) => {
      const dep = this.itemsById.get(id);
      return Boolean(dep && !this.isEffectivelyDone(id));
    });
  }

  getDependantIds(itemId: string): string[] {
    return this.dependantsById.get(itemId) || [];
  }

  isEffectivelyPrivate(itemId: string): boolean {
    let cur = this.itemsById.get(itemId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isPrivateSelf) return true;
      cur = this.itemsById.get(cur.parentId);
    }
    return false;
  }

  isEffectivelyArchived(itemId: string): boolean {
    let cur = this.itemsById.get(itemId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isArchivedSelf) return true;
      cur = this.itemsById.get(cur.parentId);
    }
    return false;
  }

  /** Nearest enclosing Project's bound T3 workspace/project ID, if any. */
  getBoundT3ProjectId(itemId: string): string | null {
    let cur = this.itemsById.get(itemId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isProjectSelf && cur.t3ProjectId) return cur.t3ProjectId;
      cur = this.itemsById.get(cur.parentId);
    }
    return null;
  }

  get bufferItems(): TaskItemViewState[] {
    const items = (this.childrenByParentId.get(BUFFER_ROOT_ID) || []).filter(
      (item) => !item.isArchivedSelf
    );
    return this.hidePrivate ? items.filter((item) => !item.isPrivateSelf) : items;
  }

  get bufferNotes(): NoteViewState[] {
    return this.notesByParentId.get(BUFFER_ROOT_ID) || [];
  }

  /** Unsettled, non-archived, non-subagent local T3 threads not yet attached in tree, assigned, or in buffer. */
  get unattachedT3Threads(): T3ThreadLiveState[] {
    const presentThreadIds = new Set<string>();
    for (const note of this.notesById.values()) {
      const ref = note.t3Ref;
      if (ref && isLocalT3Ref(ref, this.t3EnvironmentId)) {
        presentThreadIds.add(ref.threadId);
      }
    }
    for (const item of this.itemsById.values()) {
      if (this.isEffectivelyArchived(item.id)) continue;
      const ref = item.assigneeT3Ref;
      if (ref && isLocalT3Ref(ref, this.t3EnvironmentId)) {
        presentThreadIds.add(ref.threadId);
      }
    }
    const candidates: T3ThreadLiveState[] = [];
    for (const thread of this.t3ThreadsById.values()) {
      if (thread.settled || thread.archived || thread.is_subagent) continue;
      if (presentThreadIds.has(thread.thread_id)) continue;
      candidates.push(thread);
    }
    candidates.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
    return candidates;
  }

  get suggestions(): SuggestionViewState[] {
    return Array.from(this.suggestionsById.values()).sort(
      (a, b) => a.rank - b.rank || a.id.localeCompare(b.id)
    );
  }

  get kanbanColumns(): KanbanColumnViewState[] {
    return TaskItem.sortByRank(Array.from(this.kanbanColumnsById.values()));
  }

  get kanbanCardsByColumnId(): Map<string, KanbanCardViewState[]> {
    const map = new Map<string, KanbanCardViewState[]>();
    for (const card of this.kanbanCardsById.values()) {
      let bucket = map.get(card.columnId);
      if (!bucket) {
        bucket = [];
        map.set(card.columnId, bucket);
      }
      bucket.push(card);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TaskItem.sortByRank(list));
    }
    return map;
  }

  get resolvedSuggestions(): ResolvedSuggestion[] {
    const existingMeta = (id: string) => {
      const item = this.itemsById.get(id);
      if (item) {
        return {
          parentId: item.parentId,
          title: item.title || "Untitled",
          isNote: false,
          entityKind: "issue" as const,
        };
      }
      const note = this.notesById.get(id);
      if (note) {
        const t3Ref = note.t3Ref;
        const live = t3Ref ? this.t3ThreadsById.get(t3Ref.threadId) : undefined;
        const title =
          (live?.title && live.title !== "New thread" ? live.title : "") ||
          note.text ||
          live?.title ||
          note.url ||
          "Untitled note";
        return {
          parentId: note.parentId,
          title,
          isNote: true,
          entityKind: t3Ref ? ("chat" as const) : ("note" as const),
        };
      }
      return undefined;
    };

    return this.suggestions.map((suggestion) => {
      const delta = suggestion.delta;
      const treeInspection = inspectSuggestionDelta(delta, existingMeta);
      const problems: string[] = [...treeInspection.problems];

      const runtimeErr = this.suggestionErrors.get(suggestion.id);
      if (runtimeErr && !problems.includes(runtimeErr)) {
        problems.push(runtimeErr);
      }

      return {
        suggestion,
        delta,
        treeInspection,
        problems,
      };
    });
  }

  get visibleTreeRows(): VisibleTreeRow[] {
    const byParent = this.childrenByParentId;
    const derivedMap = this.derivedNodeStates;
    const dependants = this.dependantsById;
    const rows: VisibleTreeRow[] = [];
    const visited = new Set<string>();

    const walk = (parentId: string, depth: number, ancFrozen: boolean, ancPrivate: boolean) => {
      const children = byParent.get(parentId) || [];
      for (const item of children) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        if (item.isArchivedSelf) continue;
        const effPrivate = ancPrivate || item.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        const derived = derivedMap.get(item.id);
        const closed = item.isDone || item.isRejected;
        const effFrozen = !closed && (ancFrozen || Boolean(derived?.frozen ?? item.isFrozenSelf));
        const effSettled = !closed && !effFrozen && Boolean(derived?.settled);
        const openBlockers = item.dependsOnIds.filter((depId) => {
          const dep = this.itemsById.get(depId);
          return Boolean(dep && !this.isEffectivelyDone(depId));
        });
        const blockerCount = openBlockers.length;
        const isBlocked = blockerCount > 0;
        const dependantCount = (dependants.get(item.id) || []).length;
        const kids = (byParent.get(item.id) || []).filter((k) => !k.isArchivedSelf);
        const visibleKids = this.hidePrivate ? kids.filter((k) => !k.isPrivateSelf) : kids;
        const attachedNotes = this.notesByParentId.get(item.id) || [];
        const hasChildren = visibleKids.length > 0 || attachedNotes.length > 0;
        const isCollapsed = this.collapsedIds.has(item.id);
        const reviewable = !effSettled && isReviewableItem(item.metadata, effFrozen, isBlocked);
        rows.push({
          item,
          depth,
          effFrozen,
          effSettled,
          effPrivate,
          derivedFrozenUntil: derived?.derivedFrozenUntil,
          derivedFrozenSince: derived?.derivedFrozenSince,
          isBlocked,
          blockerCount,
          dependantCount,
          hasChildren,
          isCollapsed,
          reviewable,
        });
        if (visibleKids.length > 0 && !isCollapsed) {
          walk(item.id, depth + 1, ancFrozen || item.isFrozenSelf, effPrivate);
        }
      }
    };

    walk(TREE_ROOT_ID, 0, false, false);
    return rows;
  }

  /**
   * Active (non-archived) done/rejected items ready to be sent to the Archive.
   * Respects `hidePrivate` and avoids archiving a closed parent that still has open descendants.
   */
  get archivableSettledItems(): ArchivableSettledItem[] {
    const byParent = this.childrenByParentId;
    const results: ArchivableSettledItem[] = [];
    const visited = new Set<string>();

    const inspectSubtree = (
      itemId: string,
      ancPrivate: boolean
    ): { hasOpen: boolean; count: number } => {
      let hasOpen = false;
      let count = 0;
      const kids = byParent.get(itemId) || [];
      for (const kid of kids) {
        if (kid.isArchivedSelf) continue;
        const effPrivate = ancPrivate || kid.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        count += 1;
        if (!kid.isDone && !kid.isRejected) {
          hasOpen = true;
        }
        const sub = inspectSubtree(kid.id, effPrivate);
        if (sub.hasOpen) hasOpen = true;
        count += sub.count;
      }
      return { hasOpen, count };
    };

    const walk = (parentId: string, chain: string[], ancPrivate: boolean) => {
      for (const item of byParent.get(parentId) || []) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        if (item.isArchivedSelf) continue;
        const effPrivate = ancPrivate || item.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;

        if (item.isDone || item.isRejected) {
          const sub = inspectSubtree(item.id, effPrivate);
          if (!sub.hasOpen) {
            results.push({ item, chain, nestedCount: sub.count });
            continue;
          }
        }
        walk(item.id, [...chain, item.title], effPrivate);
      }
    };

    walk(TREE_ROOT_ID, [], false);
    return results;
  }

  /**
   * Archived items rendered under the tree when `showArchive` is enabled.
   * Root-most archived items are sorted newest-archived first, with nested descendants beneath them.
   */
  get archivedTreeRows(): ArchivedTreeRow[] {
    const byParent = this.childrenByParentId;
    const roots: Array<{ item: TaskItemViewState; chain: string[]; effPrivate: boolean }> = [];
    const visited = new Set<string>();

    const findRoots = (parentId: string, chain: string[], ancPrivate: boolean) => {
      for (const item of byParent.get(parentId) || []) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        const effPrivate = ancPrivate || item.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        if (item.isArchivedSelf) {
          roots.push({ item, chain, effPrivate });
          continue;
        }
        findRoots(item.id, [...chain, item.title], effPrivate);
      }
    };

    findRoots(TREE_ROOT_ID, [], false);
    // Also pick up archived items that lived directly in buffer
    for (const item of byParent.get(BUFFER_ROOT_ID) || []) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      if (this.hidePrivate && item.isPrivateSelf) continue;
      if (item.isArchivedSelf) {
        roots.push({ item, chain: ["Buffer"], effPrivate: item.isPrivateSelf });
      }
    }

    roots.sort((a, b) => {
      const timeCmp = (b.item.archivedAt || "").localeCompare(a.item.archivedAt || "");
      if (timeCmp !== 0) return timeCmp;
      return (b.item.createdAt || "").localeCompare(a.item.createdAt || "");
    });

    const rows: ArchivedTreeRow[] = [];
    const emitSubtree = (
      item: TaskItemViewState,
      depth: number,
      chain: string[],
      ancPrivate: boolean
    ) => {
      rows.push({
        item,
        depth,
        chain,
        isRootArchived: depth === 0,
      });
      for (const kid of byParent.get(item.id) || []) {
        if (visited.has(kid.id)) continue;
        visited.add(kid.id);
        const effPrivate = ancPrivate || kid.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        emitSubtree(kid, depth + 1, [...chain, item.title], effPrivate);
      }
    };

    for (const r of roots) {
      emitSubtree(r.item, 0, r.chain, r.effPrivate);
    }
    return rows;
  }

  get reviewableRows(): VisibleTreeRow[] {
    return this.visibleTreeRows.filter((r) => r.reviewable);
  }

  get detailItem(): TaskItemViewState | null {
    if (!this.detailId) return null;
    if (this.hidePrivate && this.isEffectivelyPrivate(this.detailId)) return null;
    return this.itemsById.get(this.detailId) || null;
  }

  get activeChatContext(): {
    threadId: string;
    fallbackTitle: string;
    url: string;
    chain: string[];
  } | null {
    const tid = this.activeChatThreadId;
    if (!tid) return null;
    for (const item of this.itemsById.values()) {
      if (this.isEffectivelyArchived(item.id)) continue;
      const ref = item.assigneeT3Ref;
      if (ref && ref.threadId === tid && isLocalT3Ref(ref, this.t3EnvironmentId)) {
        return {
          threadId: tid,
          fallbackTitle: item.assigneeTitle,
          url: item.assignee,
          chain: [...this.getAncestorChain(item.parentId), item.title].filter(Boolean),
        };
      }
    }
    for (const note of this.notesById.values()) {
      const ref = note.t3Ref;
      if (ref && ref.threadId === tid && isLocalT3Ref(ref, this.t3EnvironmentId)) {
        return {
          threadId: tid,
          fallbackTitle: note.text,
          url: note.url,
          chain: this.getAncestorChain(note.parentId),
        };
      }
    }
    for (const item of this.itemsById.values()) {
      const ref = item.assigneeT3Ref;
      if (ref && ref.threadId === tid && isLocalT3Ref(ref, this.t3EnvironmentId)) {
        return {
          threadId: tid,
          fallbackTitle: item.assigneeTitle,
          url: item.assignee,
          chain: [...this.getAncestorChain(item.parentId), item.title].filter(Boolean),
        };
      }
    }
    return {
      threadId: tid,
      fallbackTitle: "",
      url: "",
      chain: [],
    };
  }

  get focalItemId(): string | null {
    if (this.linkingDep && this.itemsById.has(this.linkingDep.itemId)) {
      return this.linkingDep.itemId;
    }
    if (this.reviewMode && this.reviewId && this.itemsById.has(this.reviewId)) {
      return this.reviewId;
    }
    if (this.selectedId && this.itemsById.has(this.selectedId)) {
      return this.selectedId;
    }
    if (this.detailId && this.itemsById.has(this.detailId)) {
      return this.detailId;
    }
    return null;
  }
}
