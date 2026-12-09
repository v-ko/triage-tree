import { computed, makeObservable, observable, ObservableMap, ObservableSet } from "mobx";
import { DeltaData } from "sivkit/model/Delta";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  Agent,
  AgentData,
  AgentDisplayState,
  T3PendingRequest,
  T3Thread,
  T3ThreadData,
  UNPLACED_AGENTS_ROOT_ID,
} from "./model/Agent";
import {
  KanbanCard,
  KanbanCardData,
  KanbanColumn,
  KanbanColumnData,
  parseLinkedTaskId,
} from "./model/Kanban";
import {
  classifyLocalFileUri,
  fileBasenameFromUri,
  type LocalFileKind,
  Note,
  NoteData,
  parseFileUri,
  parseT3ThreadUri,
  splitNoteTitleAndBody,
  T3ThreadRef,
} from "./model/Note";
import {
  Folder,
  FolderBackground,
  FolderData,
  normalizeFolderBackground,
} from "./model/Folder";
import {
  inspectSuggestionDelta,
  parseDeltaData,
  Suggestion,
  SuggestionData,
  TreeDeltaInspection,
} from "./model/Suggestion";
import {
  BUFFER_ROOT_ID,
  clampImportance,
  clampTomatoes,
  computeDerivedNodeStates,
  computeEffectiveImportance,
  computePeriodPhase,
  computePeriodicSchedule,
  computeTreePrismMap,
  DerivedNodeState,
  EMPTY_NODE_PRISM,
  horizonCutoffIso,
  horizonLabel,
  horizonSpanDays,
  isFrozenTask,
  isLeewayRipenedTask,
  isPeriodicTask,
  isReviewableNode,
  isReviewEligibleIgnoringImportance,
  isSelfAssigneeUri,
  IssueStatus,
  ItemKind,
  ItemMetadata,
  NodePrismState,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  PeriodPhaseInfo,
  PhaseScale,
  PriorityHorizon,
  RollupNodeInput,
  UNRATED_QUEUE_IMPORTANCE,
  TaskItem,
  TaskItemData,
  todayIso,
  TREE_ROOT_ID,
} from "./model/TaskItem";
import { TreeNode } from "./model/TreeNode";
import {
  IssueWorktreeBinding,
  IssueWorktreeBindingData,
  issueWorktreeBindingId,
  primaryWorktreeSlotId,
  ProjectWorkspace,
  ProjectWorkspaceData,
  projectWorkspaceId,
  QueuedAction,
  QueuedActionData,
  WorktreeSlot,
  WorktreeSlotData,
  worktreeSlotLabel,
} from "./model/Worktree";
import { EMPTY_T3_CATALOG, type T3Catalog } from "./services/T3Service";
import {
  type ThemeMode,
  type ThemePreference,
  type ThreadOpenTarget,
} from "./model/UserSettings";
import {
  computePriorityScore,
  computeReferencePeriodDays,
  daysBetweenIso,
  type PriorityFormulaId,
  type PriorityScoreResult,
} from "./model/priorityScore";
import {
  classifyLeewayForHorizon,
  compareImportanceEntries,
  compareUpcomingEntries,
  partitionPriorityQueue,
  type PriorityQueueSortable,
  type PriorityQueueZone,
} from "./model/priorityQueue";
import { loadUiState, type RightPaneMode } from "./services/UiStatePersistence";
import type { UndoEntry } from "./model/undoHistory";

export type { PriorityQueueZone, RightPaneMode, UndoEntry };
export type TreeNodeViewState = FolderViewState | TaskItemViewState | NoteViewState;

export interface CollapsedChildStatusEntry {
  id: string;
  title: string;
  status: IssueStatus;
  frozen: boolean;
}

const STATUS_ROLLUP_ORDER: Record<IssueStatus, number> = {
  "review-needed": 0,
  "qa-needed": 1,
  "in-progress": 2,
  ready: 3,
  "": 4,
  done: 5,
  rejected: 6,
};

export interface PriorityQueueEntry extends PriorityQueueSortable {
  item: TaskItemViewState | FolderViewState | NoteViewState;
  chain: string[];
  fromPeriodicHost: boolean;
  hot: boolean;
  agents: AgentViewState[];
  /** True when the entry is the currently focused plain tree Note shown as a temporary 1.00 candidate. */
  isNoteCandidate: boolean;
  /** True when the entry is an explicitly rated Folder/Project representing itself or collapsed unrated children. */
  isFolderEntry: boolean;
  /** Number of unrated open descendant issues collapsed under this rated parent card. */
  collapsedChildCount: number;
  /** Stored local importance multiplier on the entry itself (`null` if unrated). */
  localImportance: number | null;
  /** Ancestor prism multiplier (`1.0` when no ancestor is rated). */
  parentMultiplier: number;
  /** True when at least one ancestor has an explicit importance rating. */
  hasRatedAncestor: boolean;
  /** True when `startDate` (leeway) was inherited from an ancestor rather than set on the item itself. */
  inheritedLeeway: boolean;
  /** True when stored importance is null and no ancestor is rated (positioned visually at 1.0 until rated/nudged). */
  isUnrated: boolean;
  /** Assigned queue zone after partitioning by threshold & leeway. */
  zone: PriorityQueueZone;
  /** Optional formula score retained for compatibility / tooltip context. */
  priority: PriorityScoreResult;
}

export interface PriorityQueueZones {
  actionable: PriorityQueueEntry[];
  upcoming: PriorityQueueEntry[];
  belowThreshold: PriorityQueueEntry[];
  aboveThreshold: PriorityQueueEntry[];
  all: PriorityQueueEntry[];
  importanceLadder: PriorityQueueEntry[];
}

export interface ImportancePreviewState {
  itemId: string;
  importance: number | null;
}

export interface PriorityInsertPreview {
  itemId: string;
  itemTitle: string;
  importance: number | null;
  queueImportance: number;
  zone: PriorityQueueZone;
  /** 0-based gap index within the target zone (`actionable`, `upcoming`, or `belowThreshold`). */
  insertSlot: number;
  /** 1-based predicted rank within the target zone. */
  predictedRank: number;
  /** Index of the item's existing card in the target zone, or -1 if not currently in it. */
  currentIndex: number;
  /** Whether the item belongs in the active Priority Queue (false for frozen/blocked/closed/kanban/folder reference previews). */
  eligibleForQueue: boolean;
  /** Whether the previewed importance falls below the active `priorityMinScore` threshold. */
  belowThreshold: boolean;
}

export interface VisibleTreeRow {
  item: TreeNodeViewState;
  depth: number;
  effFrozen: boolean;
  effSettled: boolean;
  effPrivate: boolean;
  inPeriodicTemplate: boolean;
  periodicTemplateChildCount: number;
  derivedLeewayUntil?: string | null;
  derivedLeewaySince?: string;
  prism: NodePrismState;
  isBlocked: boolean;
  blockerCount: number;
  dependantCount: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  reviewable: boolean;
}

export interface ArchivableSettledItem {
  item: TaskItemViewState | FolderViewState;
  chain: string[];
  nestedCount: number;
}

export interface ArchivableSettledAgent {
  agent: AgentViewState;
  chain: string[];
  parentId: string;
  ancestorIds: string[];
  onIssue: boolean;
}

export interface ArchivedTreeRow {
  item: TreeNodeViewState;
  depth: number;
  chain: string[];
  isRootArchived: boolean;
}

export interface LinkingDepState {
  itemId: string;
  mode: "depends-on" | "blocks";
}

export interface ResolvedSuggestion {
  suggestion: SuggestionViewState;
  delta: DeltaData;
  treeInspection: TreeDeltaInspection;
  problems: string[];
}

export class FolderViewState extends ProjectedViewState {
  readonly nodeKind: "folder" = "folder";
  _data: FolderData;

  constructor(entity: Folder) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: Folder): void {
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
  get description(): string {
    return this._data.description;
  }
  get t3ProjectId(): string {
    return this._data.t3_project_id || "";
  }
  get background(): FolderBackground | null {
    return this.isProject ? normalizeFolderBackground(this._data.background) : null;
  }
  get rank(): number {
    return this._data.rank;
  }
  get metadata(): ItemMetadata {
    return this._data.metadata || {};
  }
  get isPrivateSelf(): boolean {
    return Boolean(this._data.private);
  }
  get isArchivedSelf(): boolean {
    return Boolean(this._data.archived_at);
  }
  get archivedAt(): string {
    return this._data.archived_at || "";
  }
  get createdAt(): string {
    return this._data.created_at;
  }

  get isFolderSelf(): boolean {
    return true;
  }
  get isProject(): boolean {
    return Boolean(this._data.is_project);
  }
  get isNoteSelf(): boolean {
    return false;
  }
  get isDone(): boolean {
    return Boolean(this._data.done);
  }
  get status(): IssueStatus {
    return this.isDone ? "done" : "";
  }
  get isRejected(): boolean {
    return false;
  }
  get isReady(): boolean {
    return false;
  }
  get isInProgressExplicit(): boolean {
    return false;
  }
  get isReviewNeeded(): boolean {
    return false;
  }
  get isQaNeeded(): boolean {
    return false;
  }
  get isFrozenSelf(): boolean {
    return isFrozenTask({
      frozen: Boolean(this._data.frozen),
    });
  }
  get leewayUntil(): string {
    return this._data.leeway_until || "";
  }
  get leewaySince(): string {
    return this._data.leeway_since || "";
  }
  get isLeewayRipened(): boolean {
    return isLeewayRipenedTask({
      status: this.status,
      leewayUntil: this._data.leeway_until ?? null,
    });
  }
  get isHotSelf(): boolean {
    return this._data.metadata?.hot === "true";
  }
  get isPeriodicSelf(): boolean {
    return Boolean(this._data.is_periodic) || isPeriodicTask({ period: this._data.period });
  }
  get periodSpec(): string {
    return normalizePeriodSpec(this._data.period);
  }
  get periodDays(): string {
    return this._data.period_days || "";
  }
  get periodAnchor(): string {
    return this._data.period_anchor || "";
  }
  get periodLeeway(): string {
    return normalizeLeewaySpec(this._data.period_leeway, false);
  }
  get nextDue(): string {
    if (!this.isPeriodicSelf) return "";
    const anchor = this._data.period_anchor || this._data.created_at.slice(0, 10);
    return (
      computePeriodicSchedule(this.periodSpec, this.periodDays, anchor)?.next ?? ""
    );
  }
  get importance(): number | null {
    return normalizeImportance(this._data.importance);
  }
  get tomatoes(): number {
    return 0;
  }
  get dependsOnIds(): string[] {
    return this._data.depends_on || [];
  }
  get humanAssignee(): string | null {
    return null;
  }
  get isAssigneeSelf(): boolean {
    return false;
  }
  get lastAssigneeName(): string {
    return "";
  }
  getPeriodPhase(scale: PriorityHorizon | PhaseScale): PeriodPhaseInfo | null {
    return computePeriodPhase(
      {
        status: this.status,
        frozen: Boolean(this._data.frozen),
        leewayUntil: this._data.leeway_until ?? null,
        leewaySince: this._data.leeway_since ?? null,
        period: this.isPeriodicSelf ? this._data.period : null,
        periodDays: this.isPeriodicSelf ? this._data.period_days : null,
        periodAnchor: this.isPeriodicSelf ? this._data.period_anchor : null,
        metadata: this._data.metadata,
      },
      scale,
      this._data.created_at
    );
  }
}

export class TaskItemViewState extends ProjectedViewState {
  readonly nodeKind: "issue" = "issue";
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
  get description(): string {
    return this._data.description;
  }
  get rank(): number {
    return this._data.rank;
  }
  get metadata(): ItemMetadata {
    return this._data.metadata || {};
  }
  get status(): IssueStatus {
    return this._data.status || "";
  }
  get isProjectSelf(): boolean {
    return false;
  }
  get isNoteSelf(): boolean {
    return false;
  }
  get t3ProjectId(): string {
    return "";
  }
  get background(): FolderBackground | null {
    return null;
  }
  get isFrozenSelf(): boolean {
    return isFrozenTask({ frozen: this._data.frozen });
  }
  get leewayUntil(): string {
    return this._data.leeway_until || "";
  }
  get leewaySince(): string {
    return this._data.leeway_since || "";
  }
  get isLeewayRipened(): boolean {
    return isLeewayRipenedTask({
      status: this.status,
      leewayUntil: this._data.leeway_until,
    });
  }
  get isHotSelf(): boolean {
    return this._data.metadata?.hot === "true";
  }
  get isPeriodicSelf(): boolean {
    return false;
  }
  get periodSpec(): string {
    return "";
  }
  get periodDays(): string {
    return "";
  }
  get periodAnchor(): string {
    return "";
  }
  get periodLeeway(): string {
    return "";
  }
  get nextDue(): string {
    return "";
  }
  get isDone(): boolean {
    return this.status === "done";
  }
  get isRejected(): boolean {
    return this.status === "rejected";
  }
  get isReady(): boolean {
    return this.status === "ready";
  }
  get isInProgressExplicit(): boolean {
    return this.status === "in-progress";
  }
  get isReviewNeeded(): boolean {
    return this.status === "review-needed";
  }
  get isQaNeeded(): boolean {
    return this.status === "qa-needed";
  }
  get isPrivateSelf(): boolean {
    return Boolean(this._data.private);
  }
  get isArchivedSelf(): boolean {
    return Boolean(this._data.archived_at);
  }
  get archivedAt(): string {
    return this._data.archived_at || "";
  }
  get createdAt(): string {
    return this._data.created_at;
  }
  get dependsOnIds(): string[] {
    return this._data.depends_on || [];
  }
  get importance(): number | null {
    return normalizeImportance(this._data.importance);
  }
  get tomatoes(): number {
    return clampTomatoes(this._data.tomatoes);
  }
  get humanAssignee(): string | null {
    return this._data.human_assignee;
  }
  get isAssigneeSelf(): boolean {
    return isSelfAssigneeUri(this._data.human_assignee);
  }
  get lastAssigneeName(): string {
    return this._data.last_assignee_name || "";
  }
  getPeriodPhase(scale: PriorityHorizon | PhaseScale): PeriodPhaseInfo | null {
    return computePeriodPhase(
      {
        status: this.status,
        frozen: this._data.frozen,
        leewayUntil: this._data.leeway_until,
        leewaySince: this._data.leeway_since,
        period: null,
        periodDays: null,
        periodAnchor: null,
        metadata: this._data.metadata,
      },
      scale,
      this._data.created_at
    );
  }
}

export class NoteViewState extends ProjectedViewState {
  readonly nodeKind: "note" = "note";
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
  get title(): string {
    if (this.filePath) return this.fileBasename || this.filePath;
    return splitNoteTitleAndBody(this.text).title || this.fileBasename || this.url || "";
  }
  get description(): string {
    return splitNoteTitleAndBody(this.text).body;
  }
  get metadata(): ItemMetadata {
    const out: ItemMetadata = {};
    for (const [k, v] of Object.entries(this._data.metadata || {})) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  }
  get rawMetadata(): Record<string, unknown> {
    return this._data.metadata || {};
  }
  get notesHint(): string {
    const n = this._data.metadata?.notes;
    return typeof n === "string" ? n : "";
  }
  get rank(): number {
    return this._data.rank;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
  get modifiedAt(): string {
    return this._data.modified_at;
  }
  get isPrivateSelf(): boolean {
    return Boolean(this._data.private);
  }
  get isArchivedSelf(): boolean {
    return Boolean(this._data.archived_at);
  }
  get archivedAt(): string {
    return this._data.archived_at || "";
  }
  get t3Ref(): T3ThreadRef | null {
    return this.url ? parseT3ThreadUri(this.url) : null;
  }
  get filePath(): string | null {
    return this.url ? parseFileUri(this.url) : null;
  }
  get localFileKind(): LocalFileKind | null {
    return this.url ? classifyLocalFileUri(this.url) : null;
  }
  get fileBasename(): string {
    return this.url ? fileBasenameFromUri(this.url) : "";
  }

  // Uniform TreeNodeViewState defaults for issue-only attributes
  get status(): IssueStatus {
    return "";
  }
  get isProjectSelf(): boolean {
    return false;
  }
  get isNoteSelf(): boolean {
    return true;
  }
  get t3ProjectId(): string {
    return "";
  }
  get background(): FolderBackground | null {
    return null;
  }
  get isDone(): boolean {
    return false;
  }
  get isRejected(): boolean {
    return false;
  }
  get isReady(): boolean {
    return false;
  }
  get isInProgressExplicit(): boolean {
    return false;
  }
  get isReviewNeeded(): boolean {
    return false;
  }
  get isQaNeeded(): boolean {
    return false;
  }
  get isFrozenSelf(): boolean {
    return false;
  }
  get leewayUntil(): string {
    return "";
  }
  get leewaySince(): string {
    return "";
  }
  get isLeewayRipened(): boolean {
    return false;
  }
  get isHotSelf(): boolean {
    return false;
  }
  get isPeriodicSelf(): boolean {
    return false;
  }
  get periodSpec(): string {
    return "";
  }
  get periodDays(): string {
    return "";
  }
  get periodAnchor(): string {
    return "";
  }
  get periodLeeway(): string {
    return "";
  }
  get nextDue(): string {
    return "";
  }
  get importance(): number | null {
    return null;
  }
  get tomatoes(): number {
    return 0;
  }
  get dependsOnIds(): string[] {
    return [];
  }
  get humanAssignee(): string | null {
    return null;
  }
  get isAssigneeSelf(): boolean {
    return false;
  }
  get lastAssigneeName(): string {
    return "";
  }
  getPeriodPhase(_scale: PriorityHorizon | PhaseScale): PeriodPhaseInfo | null {
    return null;
  }
}

export class AgentViewState extends ProjectedViewState {
  _data: AgentData | T3ThreadData;
  isT3: boolean;

  constructor(entity: Agent) {
    super();
    this._data = entity.data();
    this.isT3 = entity instanceof T3Thread;
    makeObservable(this, {
      _data: observable,
      isT3: observable,
    });
  }

  update(entity: Agent): void {
    this._data = entity.data();
    this.isT3 = entity instanceof T3Thread;
  }

  private get _t3(): T3ThreadData | null {
    return this.isT3 ? (this._data as T3ThreadData) : null;
  }

  get id(): string {
    return this._data.id;
  }
  get parentId(): string {
    return this._data.parent_id;
  }
  get name(): string {
    return this._data.name || `T3 ${this._data.id.slice(0, 8)}`;
  }
  get rawName(): string {
    return this._data.name;
  }
  get displayState(): AgentDisplayState {
    return this._data.display_state;
  }
  get pendingDispatch(): boolean {
    return Boolean(this._data.pending_dispatch);
  }
  get rank(): number {
    return this._data.rank;
  }
  get metadata(): Record<string, unknown> {
    return this._data.metadata || {};
  }
  get createdAt(): string {
    return this._data.created_at;
  }
  get environmentId(): string | null {
    return this._t3?.environment_id ?? null;
  }
  get t3ProjectId(): string | null {
    return this._t3?.t3_project_id ?? null;
  }
  get rawStatus(): string {
    return this._t3?.raw_status ?? "idle";
  }
  get settled(): boolean {
    return Boolean(this._t3?.settled);
  }
  get unread(): boolean {
    return Boolean(this._t3?.unread);
  }
  get archived(): boolean {
    return Boolean(this._t3?.archived);
  }
  get pinned(): boolean {
    return Boolean(this._t3?.pinned);
  }
  get isSubagent(): boolean {
    return Boolean(this._t3?.is_subagent);
  }
  get isRunning(): boolean {
    return Boolean(this._t3?.is_running);
  }
  get activeInT3(): boolean {
    return Boolean(this._t3?.active_in_t3);
  }
  get worktreePath(): string | null {
    return this._t3?.worktree_path ?? null;
  }
  get branch(): string | null {
    return this._t3?.branch ?? null;
  }
  get contextUsedTokens(): number | null {
    const v = this._t3?.context_used_tokens;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  }
  get contextMaxTokens(): number | null {
    const v = this._t3?.context_max_tokens;
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
  }
  get contextPercent(): number | null {
    const used = this.contextUsedTokens;
    const max = this.contextMaxTokens;
    if (used === null || max === null || max <= 0) return null;
    return Math.min(100, Math.max(0, Math.round((used / max) * 100)));
  }
  get snoozedUntil(): string | null {
    return this._t3?.snoozed_until ?? null;
  }
  get snoozed(): boolean {
    return Boolean(this._t3?.snoozed_until);
  }
  get pendingRequest(): T3PendingRequest | null {
    return this._t3?.pending_request ?? null;
  }
  get updatedAt(): string {
    return this._t3?.updated_at ?? "";
  }
  get uri(): string {
    const encTid = encodeURIComponent(this.id);
    if (this.environmentId) {
      return `t3-thread://v2/${encodeURIComponent(this.environmentId)}/${encTid}`;
    }
    return `t3-thread://${encTid}`;
  }
  get t3Ref(): T3ThreadRef {
    return { threadId: this.id, environmentId: this.environmentId };
  }
  webUrl(fallbackEnvId: string | null = null): string | null {
    const envId = this.environmentId || fallbackEnvId;
    if (!envId) return null;
    return `https://app.t3.codes/threads/${encodeURIComponent(envId)}/${encodeURIComponent(this.id)}`;
  }
  isLocalT3(localEnvId: string | null): boolean {
    if (!this.isT3) return false;
    if (!this.environmentId || !localEnvId) return true;
    return this.environmentId === localEnvId;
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
  get linkedTaskItemId(): string | null {
    return parseLinkedTaskId(this._data.notes);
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

export class ProjectWorkspaceViewState extends ProjectedViewState {
  _data: ProjectWorkspaceData;

  constructor(entity: ProjectWorkspace) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: ProjectWorkspace): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get projectId(): string {
    return this._data.parent_id;
  }
  get repoPath(): string | null {
    return this._data.repo_path;
  }
  get worktreesBaseDir(): string | null {
    return this._data.worktrees_base_dir;
  }
}

export class WorktreeSlotViewState extends ProjectedViewState {
  _data: WorktreeSlotData;

  constructor(entity: WorktreeSlot) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: WorktreeSlot): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get projectId(): string {
    return this._data.parent_id;
  }
  get isPrimary(): boolean {
    return Boolean(this._data.is_primary);
  }
  get worktreePath(): string | null {
    return this._data.worktree_path;
  }
  get branch(): string | null {
    return this._data.branch;
  }
  get label(): string {
    return worktreeSlotLabel({
      branch: this.branch,
      worktreePath: this.worktreePath,
      isPrimary: this.isPrimary,
    });
  }
  get activeIssueId(): string | null {
    return this._data.active_issue_id;
  }
  get lockedAt(): string | null {
    return this._data.locked_at;
  }
  get rank(): number {
    return this._data.rank;
  }
}

export class IssueWorktreeBindingViewState extends ProjectedViewState {
  _data: IssueWorktreeBindingData;

  constructor(entity: IssueWorktreeBinding) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: IssueWorktreeBinding): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get slotId(): string {
    return this._data.parent_id;
  }
  get issueId(): string {
    return this._data.issue_id;
  }
}

export class QueuedActionViewState extends ProjectedViewState {
  _data: QueuedActionData;

  constructor(entity: QueuedAction) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: QueuedAction): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get slotId(): string {
    return this._data.parent_id;
  }
  get issueId(): string {
    return this._data.issue_id;
  }
  get actionKind(): string {
    return this._data.action_kind;
  }
  get agentId(): string | null {
    return this._data.agent_id;
  }
  get rank(): number {
    return this._data.rank;
  }
  get queuedAt(): string {
    return this._data.queued_at;
  }
}

export class AppViewState {
  connected: boolean = false;
  configConnected: boolean = false;
  threadOpenTarget: ThreadOpenTarget = "triage-tree";
  themePreference: ThemePreference = "auto";
  themeResolvedMode: ThemeMode = "light";
  defaultT3ProjectId: string | null = null;
  foldersById: ObservableMap<string, FolderViewState> = observable.map();
  itemsById: ObservableMap<string, TaskItemViewState> = observable.map();
  notesById: ObservableMap<string, NoteViewState> = observable.map();
  agentsById: ObservableMap<string, AgentViewState> = observable.map();
  suggestionsById: ObservableMap<string, SuggestionViewState> = observable.map();
  kanbanColumnsById: ObservableMap<string, KanbanColumnViewState> = observable.map();
  kanbanCardsById: ObservableMap<string, KanbanCardViewState> = observable.map();
  projectWorkspacesById: ObservableMap<string, ProjectWorkspaceViewState> = observable.map();
  worktreeSlotsById: ObservableMap<string, WorktreeSlotViewState> = observable.map();
  issueWorktreeBindingsById: ObservableMap<string, IssueWorktreeBindingViewState> = observable.map();
  queuedActionsById: ObservableMap<string, QueuedActionViewState> = observable.map();

  t3Connected: boolean = false;
  t3EnvironmentId: string | null = null;
  t3ActiveThreadId: string | null = null;
  t3Catalog: T3Catalog = EMPTY_T3_CATALOG;
  activeChatThreadId: string | null = null;

  selectedId: string | null = null;
  selectedIds: Set<string> = new Set();
  treeScrollRequest: { itemId: string; focusTree?: boolean } | null = null;
  rangeAnchorId: string | null = null;
  editingId: string | null = null;

  reviewMode: boolean = false;
  reviewId: string | null = null;
  reviewSessionIds: string[] = [];

  // Locally persisted UI/layout & tree-folding state (never synced as entity mutations)
  hidePrivate: boolean = false;
  showArchive: boolean = false;
  kanbanCollapsed: boolean = false;
  kanbanHeight: number = 230;
  sidePane: RightPaneMode = "buffer";
  bufferWidth: number = 340;
  selfName: string = "Me";
  collapsedIds: ObservableSet<string> = observable.set();
  hasPersistedCollapsedIds: boolean = false;
  priorityHorizon: PriorityHorizon = "2w";
  priorityFormula: PriorityFormulaId = "z";
  priorityMinScore: number = 0;
  combinePriorityColumn: boolean = false;

  detailOpen: boolean = false;

  linkingDep: LinkingDepState | null = null;
  hoveredDepId: string | null = null;
  activePrismItemId: string | null = null;
  importancePreview: ImportancePreviewState | null = null;
  statusBanner: { kind: "info" | "error"; message: string } | null = null;

  hoveredSuggestionId: string | null = null;
  selectedSuggestionId: string | null = null;
  suggestionErrors: ObservableMap<string, string> = observable.map();
  undoStack: UndoEntry[] = [];
  redoStack: UndoEntry[] = [];

  constructor() {
    const loaded = loadUiState();
    const v = loaded.values;
    if (v.hidePrivate !== undefined) this.hidePrivate = v.hidePrivate;
    if (v.showArchive !== undefined) this.showArchive = v.showArchive;
    if (v.kanbanCollapsed !== undefined) this.kanbanCollapsed = v.kanbanCollapsed;
    if (v.kanbanHeight !== undefined) this.kanbanHeight = v.kanbanHeight;
    if (v.sidePane !== undefined) this.sidePane = v.sidePane;
    else if (v.bufferCollapsed !== undefined) this.sidePane = v.bufferCollapsed ? null : "buffer";
    if (v.bufferWidth !== undefined) this.bufferWidth = v.bufferWidth;
    if (v.selfName !== undefined) this.selfName = v.selfName;
    if (v.collapsedIds) {
      for (const id of v.collapsedIds) this.collapsedIds.add(id);
    }
    if (v.priorityHorizon !== undefined) this.priorityHorizon = v.priorityHorizon;
    if (v.priorityFormula !== undefined) this.priorityFormula = v.priorityFormula;
    if (v.priorityMinScore !== undefined) this.priorityMinScore = v.priorityMinScore;
    if (v.combinePriorityColumn !== undefined) {
      this.combinePriorityColumn = v.combinePriorityColumn;
    }
    this.hasPersistedCollapsedIds = loaded.hasCollapsedIds;

    makeObservable(this, {
      connected: observable,
      configConnected: observable,
      threadOpenTarget: observable,
      themePreference: observable,
      themeResolvedMode: observable,
      defaultT3ProjectId: observable,
      foldersById: observable,
      itemsById: observable,
      notesById: observable,
      agentsById: observable,
      suggestionsById: observable,
      kanbanColumnsById: observable,
      kanbanCardsById: observable,
      projectWorkspacesById: observable,
      worktreeSlotsById: observable,
      issueWorktreeBindingsById: observable,
      queuedActionsById: observable,
      t3Connected: observable,
      t3EnvironmentId: observable,
      t3ActiveThreadId: observable,
      t3Catalog: observable.ref,
      activeChatThreadId: observable,
      selectedId: observable,
      selectedIds: observable,
      treeScrollRequest: observable.ref,
      rangeAnchorId: observable,
      editingId: observable,
      reviewMode: observable,
      reviewId: observable,
      reviewSessionIds: observable.ref,
      hidePrivate: observable,
      showArchive: observable,
      kanbanCollapsed: observable,
      kanbanHeight: observable,
      sidePane: observable,
      bufferWidth: observable,
      bufferCollapsed: computed,
      priorityCollapsed: computed,
      sidePaneCollapsed: computed,
      selfName: observable,
      collapsedIds: observable,
      priorityHorizon: observable,
      priorityFormula: observable,
      priorityMinScore: observable,
      combinePriorityColumn: observable,
      detailOpen: observable,
      linkingDep: observable,
      hoveredDepId: observable,
      activePrismItemId: observable,
      importancePreview: observable.ref,
      statusBanner: observable.ref,
      hoveredSuggestionId: observable,
      selectedSuggestionId: observable,
      suggestionErrors: observable,
      undoStack: observable.ref,
      redoStack: observable.ref,
      treeNodesById: computed,
      childrenByParentId: computed,
      attachmentNotesByParentId: computed,
      agentsByParentId: computed,
      derivedNodeStates: computed,
      nodePrismById: computed,
      highlightedPrismAncestorIds: computed,
      dependantsById: computed,
      visibleTreeRows: computed,
      reviewableItemIds: computed,
      priorityQueueZones: computed,
      priorityQueueAllItems: computed,
      priorityQueueItems: computed,
      priorityInsertPreview: computed,
      kanbanLinkedTaskIds: computed,
      archivableSettledItems: computed,
      archivableSettledAgents: computed,
      archivedTreeRows: computed,
      bufferItems: computed,
      bufferNotes: computed,
      bufferAgents: computed,
      bufferTotalCount: computed,
      unplacedAgents: computed,
      reviewableRows: computed,
      reviewSessionItemIds: computed,
      reviewSessionRows: computed,
      detailId: computed,
      detailItem: computed,
      activeChatContext: computed,
      focalItemId: computed,
      suggestions: computed,
      resolvedSuggestions: computed,
      kanbanColumns: computed,
      kanbanCardsByColumnId: computed,
    });
  }

  get bufferCollapsed(): boolean {
    return this.sidePane !== "buffer";
  }

  get priorityCollapsed(): boolean {
    return this.sidePane !== "priority";
  }

  get sidePaneCollapsed(): boolean {
    return this.sidePane === null;
  }

  isThreadOpenedInT3(threadId: string | null | undefined): boolean {
    if (!threadId || !this.t3Connected) return false;
    const ag = this.agentsById.get(threadId);
    if (ag) return ag.activeInT3;
    return this.t3ActiveThreadId === threadId;
  }

  getTreeNode(id: string): TreeNodeViewState | undefined {
    return this.foldersById.get(id) ?? this.itemsById.get(id) ?? this.notesById.get(id);
  }

  getDepNode(id: string): FolderViewState | TaskItemViewState | undefined {
    return this.itemsById.get(id) ?? this.foldersById.get(id);
  }

  get treeNodesById(): Map<string, TreeNodeViewState> {
    const map = new Map<string, TreeNodeViewState>();
    for (const [id, f] of this.foldersById.entries()) map.set(id, f);
    for (const [id, i] of this.itemsById.entries()) map.set(id, i);
    for (const [id, n] of this.notesById.entries()) {
      // Plain notes (without external URL attachment) live as first-class tree nodes
      if (!n.url) map.set(id, n);
    }
    return map;
  }

  /** Ordered TreeNode children (`Project`, `TaskItem`, and plain tree `Note`s) grouped by parentId. */
  get childrenByParentId(): Map<string, TreeNodeViewState[]> {
    const map = new Map<string, TreeNodeViewState[]>();
    for (const node of this.treeNodesById.values()) {
      let bucket = map.get(node.parentId);
      if (!bucket) {
        bucket = [];
        map.set(node.parentId, bucket);
      }
      bucket.push(node);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TreeNode.sortByRank(list));
    }
    return map;
  }

  /**
   * Local-only file/URL link Notes grouped by parentId.
   * These are working references kept strictly in local state (never synced to external
   * issue trackers; pinned plans belong in `TaskItem.description`).
   */
  get attachmentNotesByParentId(): Map<string, NoteViewState[]> {
    const map = new Map<string, NoteViewState[]>();
    for (const note of this.notesById.values()) {
      if (!note.url) continue;
      let bucket = map.get(note.parentId);
      if (!bucket) {
        bucket = [];
        map.set(note.parentId, bucket);
      }
      bucket.push(note);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TreeNode.sortByRank(list));
    }
    return map;
  }

  get agentsByParentId(): Map<string, AgentViewState[]> {
    const map = new Map<string, AgentViewState[]>();
    for (const agent of this.agentsById.values()) {
      let bucket = map.get(agent.parentId);
      if (!bucket) {
        bucket = [];
        map.set(agent.parentId, bucket);
      }
      bucket.push(agent);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TreeNode.sortByRank(list));
    }
    return map;
  }

  getAgentsForNode(nodeId: string): AgentViewState[] {
    return this.agentsByParentId.get(nodeId) || [];
  }

  getAssignedAgent(itemId: string): AgentViewState | null {
    return this.getAgentsForNode(itemId)[0] ?? null;
  }

  isNodeInProgress(node: TreeNodeViewState): boolean {
    if (node.nodeKind !== "issue") return false;
    if (node.isDone || node.isRejected) return false;
    return (
      node.isInProgressExplicit ||
      Boolean(node.humanAssignee) ||
      this.getAgentsForNode(node.id).length > 0
    );
  }

  getAncestorChain(parentId: string): string[] {
    const chain: string[] = [];
    const seen = new Set<string>();
    let curId = parentId;
    while (
      curId &&
      curId !== TREE_ROOT_ID &&
      curId !== BUFFER_ROOT_ID &&
      curId !== UNPLACED_AGENTS_ROOT_ID &&
      !seen.has(curId)
    ) {
      seen.add(curId);
      const node = this.getTreeNode(curId);
      if (!node) break;
      chain.push(node.title);
      curId = node.parentId;
    }
    chain.reverse();
    return chain;
  }

  get derivedNodeStates(): Map<string, DerivedNodeState> {
    const inputsById = new Map<string, RollupNodeInput>();
    for (const node of this.treeNodesById.values()) {
      const hasAssignee =
        node.nodeKind === "issue" &&
        (Boolean(node.humanAssignee) || this.getAgentsForNode(node.id).length > 0);
      inputsById.set(node.id, {
        id: node.id,
        nodeKind: node.nodeKind as ItemKind,
        status: node.status,
        frozen: node.isFrozenSelf,
        leewayUntil: node.leewayUntil || null,
        leewaySince: node.leewaySince || null,
        period: node.periodSpec || null,
        periodDays: node.periodDays || null,
        periodAnchor: node.periodAnchor || null,
        archivedAt: node.archivedAt || null,
        hasAssignee,
        metadata: node.metadata,
      });
    }

    const filteredChildren = new Map<string, RollupNodeInput[]>();
    for (const [parentId, kids] of this.childrenByParentId.entries()) {
      const visibleKids = this.hidePrivate ? kids.filter((k) => !k.isPrivateSelf) : kids;
      filteredChildren.set(
        parentId,
        visibleKids
          .map((k) => inputsById.get(k.id))
          .filter((x): x is RollupNodeInput => Boolean(x))
      );
    }
    return computeDerivedNodeStates(inputsById, filteredChildren);
  }

  get nodePrismById(): Map<string, NodePrismState> {
    return computeTreePrismMap(this.childrenByParentId, [TREE_ROOT_ID, BUFFER_ROOT_ID]);
  }

  getNodePrism(nodeId: string): NodePrismState {
    return this.nodePrismById.get(nodeId) ?? EMPTY_NODE_PRISM;
  }

  /** Rated ancestor IDs to highlight when hovering/dragging a child's Importance cell under an active prism. */
  get highlightedPrismAncestorIds(): ReadonlySet<string> {
    const id = this.activePrismItemId;
    if (!id) return new Set<string>();
    const prism = this.nodePrismById.get(id);
    if (!prism || prism.ratedAncestorIds.length === 0) return new Set<string>();
    return new Set(prism.ratedAncestorIds);
  }

  isEffectivelyDone(itemId: string): boolean {
    return Boolean(this.derivedNodeStates.get(itemId)?.done);
  }

  get dependantsById(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const collect = (node: FolderViewState | TaskItemViewState) => {
      for (const depId of node.dependsOnIds) {
        if (!this.getDepNode(depId)) continue;
        let bucket = map.get(depId);
        if (!bucket) {
          bucket = [];
          map.set(depId, bucket);
        }
        bucket.push(node.id);
      }
    };
    for (const item of this.itemsById.values()) collect(item);
    for (const folder of this.foldersById.values()) collect(folder);
    return map;
  }

  getDependsOnIds(itemId: string): string[] {
    const node = this.getDepNode(itemId);
    if (!node) return [];
    return node.dependsOnIds.filter((id) => Boolean(this.getDepNode(id)));
  }

  getOpenBlockerIds(itemId: string): string[] {
    return this.getDependsOnIds(itemId).filter((id) => {
      const dep = this.getDepNode(id);
      return Boolean(dep && !this.isEffectivelyDone(id));
    });
  }

  getDependantIds(itemId: string): string[] {
    return this.dependantsById.get(itemId) || [];
  }

  isEffectivelyPrivate(nodeId: string): boolean {
    let cur = this.getTreeNode(nodeId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isPrivateSelf) return true;
      cur = this.getTreeNode(cur.parentId);
    }
    return false;
  }

  isEffectivelyArchived(nodeId: string): boolean {
    let cur = this.getTreeNode(nodeId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isArchivedSelf) return true;
      cur = this.getTreeNode(cur.parentId);
    }
    return false;
  }

  /** Explicit T3 workspace override on the nearest enclosing Project (no grandparent inheritance). */
  getBoundT3ProjectId(nodeId: string): string | null {
    const projectId = this.getEnclosingProjectId(nodeId);
    if (!projectId) return null;
    const folder = this.foldersById.get(projectId);
    return folder?.t3ProjectId || null;
  }

  /** T3 Code's own automatic default workspace ID (ignoring UserSettings override). */
  getAutoDefaultT3ProjectId(): string | null {
    const projects = this.t3Catalog.projects;
    if (
      this.t3Catalog.default_project_id &&
      projects.some((p) => p.id === this.t3Catalog.default_project_id)
    ) {
      return this.t3Catalog.default_project_id;
    }
    return projects[0]?.id ?? null;
  }

  /** App-level default T3 workspace ID: UserSettings override -> T3 automatic default. */
  getEffectiveDefaultT3ProjectId(): string | null {
    const projects = this.t3Catalog.projects;
    if (this.defaultT3ProjectId) {
      if (projects.length === 0 || projects.some((p) => p.id === this.defaultT3ProjectId)) {
        return this.defaultT3ProjectId;
      }
    }
    return this.getAutoDefaultT3ProjectId();
  }

  getBoundT3WorkspaceRoot(nodeId: string): string | null {
    const projectId = this.getBoundT3ProjectId(nodeId) ?? this.getEffectiveDefaultT3ProjectId();
    if (!projectId) return null;
    const proj = this.t3Catalog.projects.find((p) => p.id === projectId);
    const root = proj?.workspace_root?.trim();
    return root || null;
  }

  /** Nearest enclosing Folder with `isProject === true`, or null if outside any Project. */
  getEnclosingProjectId(nodeId: string): string | null {
    let cur = this.getTreeNode(nodeId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.nodeKind === "folder" && cur.isProject && !cur.isArchivedSelf) return cur.id;
      cur = this.getTreeNode(cur.parentId);
    }
    return null;
  }

  getProjectWorkspace(projectId: string): ProjectWorkspaceViewState | null {
    return this.projectWorkspacesById.get(projectWorkspaceId(projectId)) ?? null;
  }

  getWorktreeSlotsForProject(projectId: string): WorktreeSlotViewState[] {
    if (!this.getProjectWorkspace(projectId)?.repoPath) return [];
    const list: WorktreeSlotViewState[] = [];
    for (const slot of this.worktreeSlotsById.values()) {
      if (slot.projectId === projectId) list.push(slot);
    }
    list.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.rank - b.rank || a.id.localeCompare(b.id);
    });
    return list;
  }

  getPrimaryWorktreeSlot(projectId: string): WorktreeSlotViewState | null {
    if (!this.getProjectWorkspace(projectId)?.repoPath) return null;
    const byId = this.worktreeSlotsById.get(primaryWorktreeSlotId(projectId));
    if (byId) return byId;
    for (const slot of this.worktreeSlotsById.values()) {
      if (slot.projectId === projectId && slot.isPrimary) return slot;
    }
    return null;
  }

  getExplicitWorktreeSlotForIssue(issueId: string): WorktreeSlotViewState | null {
    const projectId = this.getEnclosingProjectId(issueId);
    if (!projectId || !this.getProjectWorkspace(projectId)?.repoPath) return null;
    const binding = this.issueWorktreeBindingsById.get(issueWorktreeBindingId(issueId));
    if (!binding) return null;
    const slot = this.worktreeSlotsById.get(binding.slotId) ?? null;
    return slot && slot.projectId === projectId ? slot : null;
  }

  /** Effective WorktreeSlot for an issue (explicit binding, or enclosing repo-bound Project's primary slot). */
  getEffectiveWorktreeSlotForIssue(issueId: string): WorktreeSlotViewState | null {
    const projectId = this.getEnclosingProjectId(issueId);
    if (!projectId || !this.getProjectWorkspace(projectId)?.repoPath) return null;
    const explicit = this.getExplicitWorktreeSlotForIssue(issueId);
    if (explicit && explicit.projectId === projectId) return explicit;
    return this.getPrimaryWorktreeSlot(projectId);
  }

  getQueuedActionsForSlot(slotId: string): QueuedActionViewState[] {
    const list: QueuedActionViewState[] = [];
    for (const qa of this.queuedActionsById.values()) {
      if (qa.slotId === slotId) list.push(qa);
    }
    list.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
    return list;
  }

  getQueuedActionForIssue(
    issueId: string
  ): { entry: QueuedActionViewState; position: number; slot: WorktreeSlotViewState | null } | null {
    for (const qa of this.queuedActionsById.values()) {
      if (qa.issueId === issueId) {
        const list = this.getQueuedActionsForSlot(qa.slotId);
        const idx = list.findIndex((x) => x.id === qa.id);
        return {
          entry: qa,
          position: idx >= 0 ? idx + 1 : 1,
          slot: this.worktreeSlotsById.get(qa.slotId) ?? null,
        };
      }
    }
    return null;
  }

  /** Active TaskItem/Folder cards explicitly parked in Buffer (if any). */
  get bufferItems(): Array<FolderViewState | TaskItemViewState> {
    const nodes = (this.childrenByParentId.get(BUFFER_ROOT_ID) || []).filter(
      (n): n is FolderViewState | TaskItemViewState =>
        (n.nodeKind === "issue" || n.nodeKind === "folder") && !n.isArchivedSelf
    );
    return this.hidePrivate ? nodes.filter((n) => !n.isPrivateSelf) : nodes;
  }

  /** All Buffer Notes (plain jottings + URL bookmarks). */
  get bufferNotes(): NoteViewState[] {
    const notes: NoteViewState[] = [];
    for (const note of this.notesById.values()) {
      if (note.parentId === BUFFER_ROOT_ID && !note.isArchivedSelf) {
        notes.push(note);
      }
    }
    return TreeNode.sortByRank(notes);
  }

  get selectedBufferItem(): TreeNodeViewState | undefined {
    if (!this.selectedId || !this.selectedIds.has(this.selectedId)) return;
    const item = this.getTreeNode(this.selectedId);
    if (item?.parentId === BUFFER_ROOT_ID) return item;
  }

  /** All Agents currently parked in Buffer. */
  get bufferAgents(): AgentViewState[] {
    return this.agentsByParentId.get(BUFFER_ROOT_ID) || [];
  }

  /** Total count of unclassified items waiting in Buffer (suggestions, agents, notes, items). */
  get bufferTotalCount(): number {
    return (
      this.suggestions.length +
      this.bufferAgents.length +
      this.bufferNotes.length +
      this.bufferItems.length
    );
  }

  /** Active unsettled, non-archived, non-subagent Agents waiting in the unplaced pool. */
  get unplacedAgents(): AgentViewState[] {
    const raw = (this.agentsByParentId.get(UNPLACED_AGENTS_ROOT_ID) || []).filter(
      (a) => !a.settled && !a.archived && !a.isSubagent
    );
    return [...raw].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  get suggestions(): SuggestionViewState[] {
    return Array.from(this.suggestionsById.values()).sort(
      (a, b) => a.rank - b.rank || a.id.localeCompare(b.id)
    );
  }

  get kanbanColumns(): KanbanColumnViewState[] {
    return TreeNode.sortByRank(Array.from(this.kanbanColumnsById.values()));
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
      map.set(k, TreeNode.sortByRank(list));
    }
    return map;
  }

  get resolvedSuggestions(): ResolvedSuggestion[] {
    const existingMeta = (id: string) => {
      const folder = this.foldersById.get(id);
      if (folder) {
        return {
          parentId: folder.parentId,
          title: folder.title || "Untitled folder",
          isNote: false,
          entityKind: "issue" as const,
        };
      }
      const item = this.itemsById.get(id);
      if (item) {
        return {
          parentId: item.parentId,
          title: item.title || "Untitled",
          isNote: false,
          entityKind: "issue" as const,
        };
      }
      const agent = this.agentsById.get(id);
      if (agent) {
        return {
          parentId: agent.parentId,
          title: agent.name,
          isNote: false,
          entityKind: "chat" as const,
        };
      }
      const note = this.notesById.get(id);
      if (note) {
        const title = note.title || note.url || "Untitled note";
        return {
          parentId: note.parentId,
          title,
          isNote: true,
          entityKind: note.t3Ref ? ("chat" as const) : ("note" as const),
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
    const prismMap = this.nodePrismById;
    const dependants = this.dependantsById;
    const reviewableIds = this.reviewableItemIds;
    const rows: VisibleTreeRow[] = [];
    const visited = new Set<string>();

    const walk = (
      parentId: string,
      depth: number,
      ancFrozen: boolean,
      ancPrivate: boolean,
      ancInPeriodic: boolean
    ) => {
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
          const dep = this.getDepNode(depId);
          return Boolean(dep && !this.isEffectivelyDone(depId));
        });
        const blockerCount = openBlockers.length;
        const isBlocked = blockerCount > 0;
        const dependantCount = (dependants.get(item.id) || []).length;
        const kids = (byParent.get(item.id) || []).filter((k) => !k.isArchivedSelf);
        const visibleKids = this.hidePrivate ? kids.filter((k) => !k.isPrivateSelf) : kids;
        const attachedNotes = this.attachmentNotesByParentId.get(item.id) || [];
        const hasChildren = visibleKids.length > 0 || attachedNotes.length > 0;
        const isCollapsed = this.collapsedIds.has(item.id);
        rows.push({
          item,
          depth,
          effFrozen,
          effSettled,
          effPrivate,
          inPeriodicTemplate: ancInPeriodic,
          periodicTemplateChildCount: item.isPeriodicSelf ? visibleKids.length : 0,
          derivedLeewayUntil: derived?.derivedLeewayUntil,
          derivedLeewaySince: derived?.derivedLeewaySince,
          prism: prismMap.get(item.id) ?? EMPTY_NODE_PRISM,
          isBlocked,
          blockerCount,
          dependantCount,
          hasChildren,
          isCollapsed,
          reviewable: reviewableIds.has(item.id),
        });
        if (visibleKids.length > 0 && !isCollapsed) {
          walk(
            item.id,
            depth + 1,
            ancFrozen || item.isFrozenSelf,
            effPrivate,
            ancInPeriodic || item.isPeriodicSelf
          );
        }
      }
    };

    walk(TREE_ROOT_ID, 0, false, false, false);
    return rows;
  }

  /**
   * Collect visible status indicators for all non-archived descendants of a collapsed
   * project (skipping hidden private items and periodic template hosts/blueprints),
   * grouped by status urgency while preserving tree order within each status.
   */
  getProjectStatusIndicators(projectId: string): CollapsedChildStatusEntry[] {
    const byParent = this.childrenByParentId;
    const derivedMap = this.derivedNodeStates;
    const reviewableIds = this.reviewableItemIds;
    const entries: CollapsedChildStatusEntry[] = [];
    const visited = new Set<string>([projectId]);

    const walk = (parentId: string, ancFrozen: boolean, ancPrivate: boolean) => {
      const children = byParent.get(parentId) || [];
      for (const node of children) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (node.isArchivedSelf) continue;
        const effPrivate = ancPrivate || node.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        if (node.isPeriodicSelf) continue;

        const isFolder = node.nodeKind === "folder";
        const closed = node.isDone || node.isRejected;
        const derived = derivedMap.get(node.id);
        const effFrozen = !closed && (ancFrozen || Boolean(derived?.frozen ?? node.isFrozenSelf));

        if (isFolder) {
          if (node.isDone) {
            entries.push({
              id: node.id,
              title: node.title,
              status: "done",
              frozen: false,
            });
          }
        } else {
          const status: IssueStatus = node.status;
          if (status !== "" || reviewableIds.has(node.id)) {
            entries.push({
              id: node.id,
              title: node.title,
              status,
              frozen: effFrozen,
            });
          }
        }

        walk(node.id, ancFrozen || node.isFrozenSelf, effPrivate);
      }
    };

    walk(projectId, false, false);
    entries.sort((a, b) => STATUS_ROLLUP_ORDER[a.status] - STATUS_ROLLUP_ORDER[b.status]);
    return entries;
  }

  /** Nearest enclosing Periodic template host Folder, or null if outside any Periodic template. */
  getEnclosingPeriodicHost(nodeId: string): FolderViewState | null {
    const start = this.getTreeNode(nodeId);
    if (!start) return null;
    let curId = start.parentId;
    const seen = new Set<string>([nodeId]);
    while (curId && curId !== TREE_ROOT_ID && curId !== BUFFER_ROOT_ID && !seen.has(curId)) {
      seen.add(curId);
      const anc = this.getTreeNode(curId);
      if (!anc) break;
      if (anc.nodeKind === "folder" && anc.isPeriodicSelf) return anc;
      curId = anc.parentId;
    }
    return null;
  }

  /** True iff `nodeId` lives inside a Periodic template host's subtree. */
  isInsidePeriodicTemplate(nodeId: string): boolean {
    return this.getEnclosingPeriodicHost(nodeId) !== null;
  }

  /** Periodic host Folder referenced by a spawned item's `periodic-host` metadata, if still live. */
  getPeriodicHostForNode(node: TreeNodeViewState): FolderViewState | null {
    const hostId = (node.metadata["periodic-host"] || "").trim();
    if (!hostId) return null;
    const host = this.foldersById.get(hostId);
    return host && host.isPeriodicSelf ? host : null;
  }

  /**
   * Return top-level spawned nodes (TaskItems / Folders, including done, rejected, and archived)
   * linked to `hostId` for occurrence date `occIso`.
   */
  getPeriodicSpawnedNodes(hostId: string, occIso: string): TreeNodeViewState[] {
    if (!hostId || !occIso) return [];
    const matching: TreeNodeViewState[] = [];
    const matchIds = new Set<string>();
    const check = (node: TreeNodeViewState) => {
      if (node.id === hostId) return;
      if ((node.metadata["periodic-host"] || "").trim() !== hostId) return;
      const occ = (node.metadata["periodic-occ"] || "").trim() || node.leewayUntil;
      if (occ !== occIso) return;
      matching.push(node);
      matchIds.add(node.id);
    };
    for (const item of this.itemsById.values()) check(item);
    for (const folder of this.foldersById.values()) check(folder);
    // Keep only top-level spawned roots (exclude nested children of a spawned Folder)
    return matching.filter((n) => !matchIds.has(n.parentId));
  }

  get kanbanLinkedTaskIds(): Set<string> {
    const ids = new Set<string>();
    for (const card of this.kanbanCardsById.values()) {
      const taskId = card.linkedTaskItemId;
      if (taskId) ids.add(taskId);
    }
    return ids;
  }

  /**
   * Compute a node's live priority score using the active formula,
   * leeway/periodic date, and unified Planning Horizon.
   */
  computeNodePriority(
    node: TreeNodeViewState,
    today: string = todayIso(),
    override?: { importance?: number | null; startDate?: string | null }
  ): PriorityScoreResult {
    const spanDays = horizonSpanDays(this.priorityHorizon);
    const hLabel = horizonLabel(this.priorityHorizon);
    const prism = this.getNodePrism(node.id);
    const importance =
      override?.importance !== undefined
        ? clampImportance(override.importance)
        : clampImportance(prism.effectiveImportance);
    const startDateStr =
      override?.startDate !== undefined
        ? override.startDate
        : node.isPeriodicSelf
          ? node.nextDue
          : prism.effectiveLeewayUntil;
    const effectiveLeewaySince =
      override?.startDate !== undefined
        ? override.startDate
          ? override.startDate === node.leewayUntil && node.leewaySince
            ? node.leewaySince
            : today
          : null
        : prism.effectiveLeewaySince || null;
    const daysToStart = startDateStr ? daysBetweenIso(today, startDateStr) : null;
    const periodicHost = node.isPeriodicSelf ? null : this.getPeriodicHostForNode(node);
    const hasPeriodicOrigin = Boolean(
      node.isPeriodicSelf || periodicHost || (node.metadata["periodic-host"] || "").trim()
    );
    const refPeriod = computeReferencePeriodDays({
      isPeriodic: hasPeriodicOrigin,
      periodSpec: node.isPeriodicSelf ? node.periodSpec : (periodicHost?.periodSpec ?? null),
      periodDaysRaw: node.isPeriodicSelf ? node.periodDays : (periodicHost?.periodDays ?? null),
      startDate: startDateStr,
      leewaySince: effectiveLeewaySince,
      createdAt: node.createdAt,
      horizonDays: spanDays,
      horizonLabel: hLabel,
      fallbackDays: spanDays,
    });
    return computePriorityScore(this.priorityFormula, {
      importance,
      daysToStart,
      periodDays: refPeriod.days,
      periodSource: refPeriod.source,
    });
  }

  /**
   * Partitioned Priority Queue zones (Horizon pushes beyond-cutoff leeway items into the Leeway group; never hides):
   * 1. `actionable` (importance >= threshold, no leeway or leeway <= horizon) — sorted by importance
   * 2. `upcoming` (importance >= threshold, leeway > horizon) — sorted by earliest leeway asc
   * 3. `belowThreshold` (importance < threshold) — sorted by importance
   *
   * Also includes the currently focused plain tree Note (if active & unfrozen) as a temporary
   * 1.00 candidate so it can be nudged up/down and promoted to an Issue on first nudge.
   */
  get priorityQueueZones(): PriorityQueueZones {
    const byParent = this.childrenByParentId;
    const derivedMap = this.derivedNodeStates;
    const prismMap = this.nodePrismById;
    const dependants = this.dependantsById;
    const kanbanTaskIds = this.kanbanLinkedTaskIds;
    const today = todayIso();
    const horizonCutoff = horizonCutoffIso(this.priorityHorizon, today);
    const focalId = this.focalItemId;
    const candidates: PriorityQueueEntry[] = [];
    const visited = new Set<string>();
    let order = 0;

    // Count unrated open non-kanban descendant issues collapsed under a rated parent,
    // plus whether the parent owns any active non-periodic issue/rated-folder work at all.
    const inspectCollapsedDescendants = (
      rootId: string,
      ancFrozen: boolean,
      ancPrivate: boolean
    ): { collapsedCount: number; hasActiveChildWork: boolean } => {
      let collapsedCount = 0;
      let hasActiveChildWork = false;
      const seenSub = new Set<string>([rootId]);

      const scan = (parentId: string, frozenAcc: boolean, privAcc: boolean) => {
        for (const kid of byParent.get(parentId) || []) {
          if (seenSub.has(kid.id)) continue;
          seenSub.add(kid.id);
          if (kid.isArchivedSelf || kid.isPeriodicSelf) continue;
          const effPriv = privAcc || kid.isPrivateSelf;
          if (this.hidePrivate && effPriv) continue;
          const closed = kid.isDone || kid.isRejected;
          if (closed) continue;
          const kidDerived = derivedMap.get(kid.id);
          const effFrz = frozenAcc || Boolean(kidDerived?.frozen ?? kid.isFrozenSelf);
          if (effFrz) continue;

          const kidPrism = prismMap.get(kid.id) ?? EMPTY_NODE_PRISM;
          if (kid.nodeKind === "issue") {
            hasActiveChildWork = true;
            if (kidPrism.localImportance === null && !kanbanTaskIds.has(kid.id)) {
              collapsedCount += 1;
            }
            // If kid itself is rated, its own unrated children belong to kid, not rootId
            if (kidPrism.localImportance === null) {
              scan(kid.id, effFrz, effPriv);
            }
          } else if (kid.nodeKind === "folder") {
            if (kidPrism.localImportance !== null) {
              if (!kidDerived?.settled) hasActiveChildWork = true;
              // Rated subfolder owns its own subtree in the queue
            } else {
              scan(kid.id, effFrz, effPriv);
            }
          }
        }
      };

      scan(rootId, ancFrozen, ancPrivate);
      return { collapsedCount, hasActiveChildWork };
    };

    const walk = (
      parentId: string,
      chain: string[],
      ancFrozen: boolean,
      ancPrivate: boolean
    ) => {
      const children = byParent.get(parentId) || [];
      for (const node of children) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (node.isArchivedSelf) continue;
        // Periodic nodes and all of their template children stay out of the Priority Queue
        if (node.isPeriodicSelf) continue;
        const effPrivate = ancPrivate || node.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;

        const derived = derivedMap.get(node.id);
        const prism = prismMap.get(node.id) ?? EMPTY_NODE_PRISM;
        const closed = node.isRejected || node.isDone;
        const effFrozen = !closed && (ancFrozen || Boolean(derived?.frozen ?? node.isFrozenSelf));
        const effSettled = !closed && !effFrozen && Boolean(derived?.settled);

        if (node.nodeKind === "folder" && !closed && !effFrozen && !effSettled && prism.localImportance !== null) {
          const openBlockers = node.dependsOnIds.filter((depId) => {
            const dep = this.getDepNode(depId);
            return Boolean(dep && !this.isEffectivelyDone(depId));
          });
          if (openBlockers.length === 0) {
            const { collapsedCount, hasActiveChildWork } = inspectCollapsedDescendants(
              node.id,
              effFrozen,
              effPrivate
            );
            // Show rated Folder when it represents collapsed unrated issues OR has no active child work yet
            if (collapsedCount > 0 || !hasActiveChildWork) {
              const startDateStr = prism.effectiveLeewayUntil;
              const bucket = classifyLeewayForHorizon(startDateStr, horizonCutoff);
              const dueNow = Boolean(startDateStr && startDateStr <= today);
              const dueUpcoming = Boolean(startDateStr && !dueNow);
              const queueImportance = prism.effectiveImportance ?? UNRATED_QUEUE_IMPORTANCE;
              const priority = this.computeNodePriority(node, today);
              candidates.push({
                id: node.id,
                item: node,
                chain,
                fromPeriodicHost: Boolean((node.metadata["periodic-host"] || "").trim()),
                hot: node.isHotSelf,
                reviewNeeded: false,
                qaNeeded: false,
                inProgress: false,
                ready: false,
                dueNow,
                dueUpcoming,
                dependantCount: (dependants.get(node.id) || []).length,
                agents: this.getAgentsForNode(node.id),
                startDate: startDateStr,
                queueImportance,
                leewayBucket: bucket,
                isNoteCandidate: false,
                isFolderEntry: true,
                collapsedChildCount: collapsedCount,
                localImportance: prism.localImportance,
                parentMultiplier: prism.parentMultiplier,
                hasRatedAncestor: prism.hasRatedAncestor,
                inheritedLeeway: Boolean(prism.inheritedLeewayAncestorId),
                isUnrated: false,
                zone: "actionable",
                priority,
                treeOrder: order++,
              });
            }
          }
        } else if (node.nodeKind === "issue" && !closed && !effFrozen && !kanbanTaskIds.has(node.id)) {
          // Collapse unrated issues when an ancestor is already explicitly rated (parent represents them)
          const collapsedByRatedParent = prism.localImportance === null && prism.hasRatedAncestor;
          if (!collapsedByRatedParent) {
            const openBlockers = node.dependsOnIds.filter((depId) => {
              const dep = this.getDepNode(depId);
              return Boolean(dep && !this.isEffectivelyDone(depId));
            });
            if (openBlockers.length === 0) {
              const startDateStr = prism.effectiveLeewayUntil;
              const bucket = classifyLeewayForHorizon(startDateStr, horizonCutoff);
              const dueNow = Boolean(startDateStr && startDateStr <= today);
              const dueUpcoming = Boolean(startDateStr && !dueNow);
              const queueImportance = prism.effectiveImportance ?? UNRATED_QUEUE_IMPORTANCE;
              const priority = this.computeNodePriority(node, today);
              const fromPeriodicHost = Boolean((node.metadata["periodic-host"] || "").trim());
              const collapsedChildCount =
                prism.localImportance !== null
                  ? inspectCollapsedDescendants(node.id, effFrozen, effPrivate).collapsedCount
                  : 0;
              candidates.push({
                id: node.id,
                item: node,
                chain,
                fromPeriodicHost,
                hot: node.isHotSelf,
                reviewNeeded: node.isReviewNeeded,
                qaNeeded: node.isQaNeeded,
                inProgress: node.isInProgressExplicit,
                ready: node.isReady,
                dueNow,
                dueUpcoming,
                dependantCount: (dependants.get(node.id) || []).length,
                agents: this.getAgentsForNode(node.id),
                startDate: startDateStr,
                queueImportance,
                leewayBucket: bucket,
                isNoteCandidate: false,
                isFolderEntry: false,
                collapsedChildCount,
                localImportance: prism.localImportance,
                parentMultiplier: prism.parentMultiplier,
                hasRatedAncestor: prism.hasRatedAncestor,
                inheritedLeeway: Boolean(prism.inheritedLeewayAncestorId),
                isUnrated: prism.localImportance === null && !prism.hasRatedAncestor,
                zone: "actionable",
                priority,
                treeOrder: order++,
              });
            }
          }
        } else if (
          node.nodeKind === "note" &&
          node.id === focalId &&
          !effFrozen &&
          !node.url
        ) {
          const startDateStr = prism.effectiveLeewayUntil;
          const bucket = classifyLeewayForHorizon(startDateStr, horizonCutoff);
          const dueNow = Boolean(startDateStr && startDateStr <= today);
          const dueUpcoming = Boolean(startDateStr && !dueNow);
          const queueImportance = prism.effectiveImportance ?? UNRATED_QUEUE_IMPORTANCE;
          const priority = this.computeNodePriority(node, today, { importance: queueImportance });
          candidates.push({
            id: node.id,
            item: node,
            chain,
            fromPeriodicHost: false,
            hot: false,
            reviewNeeded: false,
            qaNeeded: false,
            inProgress: false,
            ready: false,
            dueNow,
            dueUpcoming,
            dependantCount: 0,
            agents: [],
            startDate: startDateStr,
            queueImportance,
            leewayBucket: bucket,
            isNoteCandidate: true,
            isFolderEntry: false,
            collapsedChildCount: 0,
            localImportance: null,
            parentMultiplier: prism.parentMultiplier,
            hasRatedAncestor: prism.hasRatedAncestor,
            inheritedLeeway: Boolean(prism.inheritedLeewayAncestorId),
            isUnrated: !prism.hasRatedAncestor,
            zone: "actionable",
            priority,
            treeOrder: order++,
          });
        }

        const nextChain = node.title ? [...chain, node.title] : chain;
        const nextAncFrozen = ancFrozen || node.isFrozenSelf;
        walk(node.id, nextChain, nextAncFrozen, effPrivate);
      }
    };

    walk(TREE_ROOT_ID, [], false, false);

    const partitioned = partitionPriorityQueue(candidates, this.priorityMinScore);
    const actionable = partitioned.actionable.map((e) => ({ ...e, zone: "actionable" as const }));
    const upcoming = partitioned.upcoming.map((e) => ({ ...e, zone: "upcoming" as const }));
    const belowThreshold = partitioned.belowThreshold.map((e) => ({
      ...e,
      zone: "belowThreshold" as const,
    }));
    const aboveThreshold = [...actionable, ...upcoming];
    const all = [...aboveThreshold, ...belowThreshold];
    const importanceLadder = [...actionable, ...belowThreshold];

    return {
      actionable,
      upcoming,
      belowThreshold,
      aboveThreshold,
      all,
      importanceLadder,
    };
  }

  get priorityQueueAllItems(): PriorityQueueEntry[] {
    return this.priorityQueueZones.all;
  }

  get priorityQueueItems(): PriorityQueueEntry[] {
    return this.priorityQueueZones.aboveThreshold;
  }

  get priorityInsertPreview(): PriorityInsertPreview | null {
    const preview = this.importancePreview;
    if (!preview) return null;
    const node = this.getTreeNode(preview.itemId);
    if (!node) return null;

    const prism = this.getNodePrism(node.id);
    const localPreview = normalizeImportance(preview.importance);
    const effectivePreview = computeEffectiveImportance(
      localPreview,
      prism.parentMultiplier,
      prism.hasRatedAncestor
    );
    const queueImportance = effectivePreview ?? UNRATED_QUEUE_IMPORTANCE;
    const today = todayIso();
    const horizonCutoff = horizonCutoffIso(this.priorityHorizon, today);
    const zones = this.priorityQueueZones;
    const existingEntry = zones.all.find((e) => e.item.id === node.id) ?? null;

    let hypothetical: PriorityQueueSortable;
    let eligibleForQueue = false;
    let leewayBucket: "actionable" | "upcoming" = "actionable";

    if (existingEntry) {
      leewayBucket = existingEntry.leewayBucket;
      hypothetical = {
        ...existingEntry,
        queueImportance,
      };
      eligibleForQueue = true;
    } else {
      // Check if rating this node makes it eligible (plain Note, collapsed unrated Issue, or unrated Folder).
      let inActiveUnfrozenTree = false;
      const closed = node.isDone || node.isRejected;
      const onKanban = node.nodeKind === "issue" && this.kanbanLinkedTaskIds.has(node.id);
      const isSettledFolder = node.nodeKind === "folder" && Boolean(this.derivedNodeStates.get(node.id)?.settled);
      const openBlockers = node.dependsOnIds.filter((depId) => {
        const dep = this.getDepNode(depId);
        return Boolean(dep && !this.isEffectivelyDone(depId));
      });
      if (
        !closed &&
        !node.isArchivedSelf &&
        !node.isFrozenSelf &&
        !node.isPeriodicSelf &&
        !onKanban &&
        !isSettledFolder &&
        openBlockers.length === 0 &&
        !(this.hidePrivate && this.isEffectivelyPrivate(node.id)) &&
        (localPreview !== null || node.nodeKind === "note")
      ) {
        let curId = node.parentId;
        const seen = new Set<string>();
        let blockedAnc = false;
        while (curId && curId !== TREE_ROOT_ID && curId !== BUFFER_ROOT_ID && !seen.has(curId)) {
          seen.add(curId);
          const anc = this.getTreeNode(curId);
          if (!anc) break;
          if (anc.isArchivedSelf || anc.isFrozenSelf || anc.isPeriodicSelf) {
            blockedAnc = true;
            break;
          }
          curId = anc.parentId;
        }
        inActiveUnfrozenTree = curId === TREE_ROOT_ID && !blockedAnc;
      }
      eligibleForQueue = inActiveUnfrozenTree;

      const startDateStr = node.isPeriodicSelf ? node.nextDue : prism.effectiveLeewayUntil;
      const bucket = classifyLeewayForHorizon(startDateStr, horizonCutoff);
      leewayBucket = bucket;
      const dueNow = Boolean(startDateStr && startDateStr <= today);
      const dueUpcoming = Boolean(startDateStr && !dueNow);

      hypothetical = {
        id: node.id,
        queueImportance,
        leewayBucket,
        reviewNeeded: node.isReviewNeeded,
        qaNeeded: node.isQaNeeded,
        inProgress: node.isInProgressExplicit,
        ready: node.isReady,
        dueNow,
        dueUpcoming,
        dependantCount: (this.dependantsById.get(node.id) || []).length,
        startDate: startDateStr || "",
        treeOrder: Number.MAX_SAFE_INTEGER,
      };
    }

    const belowThreshold = this.priorityMinScore > 0 && queueImportance < this.priorityMinScore;
    const targetZone: PriorityQueueZone = belowThreshold
      ? "belowThreshold"
      : leewayBucket === "upcoming"
        ? "upcoming"
        : "actionable";
    const zoneList =
      targetZone === "actionable"
        ? zones.actionable
        : targetZone === "upcoming"
          ? zones.upcoming
          : zones.belowThreshold;
    const comparator =
      targetZone === "upcoming" ? compareUpcomingEntries : compareImportanceEntries;

    const currentIndex = zoneList.findIndex((e) => e.item.id === node.id);
    let newRank = 0;
    for (const other of zoneList) {
      if (other.item.id === node.id) continue;
      if (comparator(other, hypothetical) < 0) {
        newRank += 1;
      } else {
        break;
      }
    }

    let insertSlot: number;
    if (currentIndex === -1) {
      insertSlot = newRank;
    } else if (newRank < currentIndex) {
      insertSlot = newRank;
    } else if (newRank > currentIndex) {
      insertSlot = newRank + 1;
    } else {
      const origScore = existingEntry ? existingEntry.queueImportance : queueImportance;
      insertSlot = queueImportance < origScore ? currentIndex + 1 : currentIndex;
    }

    return {
      itemId: node.id,
      itemTitle: node.title || "Untitled",
      importance: localPreview,
      queueImportance,
      zone: targetZone,
      insertSlot,
      predictedRank: newRank + 1,
      currentIndex,
      eligibleForQueue,
      belowThreshold,
    };
  }

  /**
   * Active (non-archived) done/rejected TaskItems ready to be sent to the Archive.
   * Respects `hidePrivate` and avoids archiving a closed parent that still has open descendants.
   */
  get archivableSettledItems(): ArchivableSettledItem[] {
    const byParent = this.childrenByParentId;
    const results: ArchivableSettledItem[] = [];
    const visited = new Set<string>();

    const inspectSubtree = (
      nodeId: string,
      ancPrivate: boolean
    ): { hasOpen: boolean; count: number } => {
      let hasOpen = false;
      let count = 0;
      const kids = byParent.get(nodeId) || [];
      for (const kid of kids) {
        if (kid.isArchivedSelf) continue;
        const effPrivate = ancPrivate || kid.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        count += 1;
        if ((!kid.isDone && !kid.isRejected) || kid.isPeriodicSelf) {
          hasOpen = true;
        }
        const sub = inspectSubtree(kid.id, effPrivate);
        if (sub.hasOpen) hasOpen = true;
        count += sub.count;
      }
      return { hasOpen, count };
    };

    const walk = (parentId: string, chain: string[], ancPrivate: boolean) => {
      for (const node of byParent.get(parentId) || []) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (node.isArchivedSelf) continue;
        const effPrivate = ancPrivate || node.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;

        if (node.isPeriodicSelf) continue;

        if (
          (node.nodeKind === "issue" && (node.isDone || node.isRejected)) ||
          (node.nodeKind === "folder" && node.isDone)
        ) {
          const sub = inspectSubtree(node.id, effPrivate);
          if (!sub.hasOpen) {
            results.push({ item: node, chain, nestedCount: sub.count });
            continue;
          }
        }
        walk(node.id, [...chain, node.title], effPrivate);
      }
    };

    walk(TREE_ROOT_ID, [], false);
    return results;
  }

  /**
   * Placed settled T3 agents in the active tree or Buffer ready to be archived in T3.
   * Respects `hidePrivate` and omits already-archived subtrees and subagents.
   */
  get archivableSettledAgents(): ArchivableSettledAgent[] {
    const byParent = this.childrenByParentId;
    const results: ArchivableSettledAgent[] = [];
    const visitedNodes = new Set<string>();
    const seenAgents = new Set<string>();

    const collectAgentsAt = (
      parentId: string,
      chain: string[],
      ancestorIds: string[],
      onIssue: boolean
    ) => {
      for (const ag of this.agentsByParentId.get(parentId) || []) {
        if (seenAgents.has(ag.id)) continue;
        if (!ag.settled || ag.isSubagent) continue;
        seenAgents.add(ag.id);
        results.push({
          agent: ag,
          chain,
          parentId,
          ancestorIds,
          onIssue,
        });
      }
    };

    const walk = (
      parentId: string,
      chain: string[],
      ancestorIds: string[],
      ancPrivate: boolean
    ) => {
      for (const node of byParent.get(parentId) || []) {
        if (visitedNodes.has(node.id)) continue;
        visitedNodes.add(node.id);
        if (node.isArchivedSelf) continue;
        const effPrivate = ancPrivate || node.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        const nextChain = [...chain, node.title];
        const nextAncestors = [...ancestorIds, node.id];
        collectAgentsAt(node.id, nextChain, nextAncestors, node.nodeKind === "issue");
        walk(node.id, nextChain, nextAncestors, effPrivate);
      }
    };

    walk(TREE_ROOT_ID, [], [], false);
    collectAgentsAt(BUFFER_ROOT_ID, ["Buffer"], [], false);
    walk(BUFFER_ROOT_ID, ["Buffer"], [], false);
    return results;
  }

  /**
   * Archived nodes rendered under the tree when `showArchive` is enabled.
   */
  get archivedTreeRows(): ArchivedTreeRow[] {
    const byParent = this.childrenByParentId;
    const roots: Array<{ item: TreeNodeViewState; chain: string[]; effPrivate: boolean }> = [];
    const visited = new Set<string>();

    const findRoots = (parentId: string, chain: string[], ancPrivate: boolean) => {
      for (const node of byParent.get(parentId) || []) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        const effPrivate = ancPrivate || node.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        if (node.isArchivedSelf) {
          roots.push({ item: node, chain, effPrivate });
          continue;
        }
        findRoots(node.id, [...chain, node.title], effPrivate);
      }
    };

    findRoots(TREE_ROOT_ID, [], false);
    for (const node of byParent.get(BUFFER_ROOT_ID) || []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      if (this.hidePrivate && node.isPrivateSelf) continue;
      if (node.isArchivedSelf) {
        roots.push({ item: node, chain: ["Buffer"], effPrivate: node.isPrivateSelf });
      }
    }

    roots.sort((a, b) => {
      const timeCmp = (b.item.archivedAt || "").localeCompare(a.item.archivedAt || "");
      if (timeCmp !== 0) return timeCmp;
      return (b.item.createdAt || "").localeCompare(a.item.createdAt || "");
    });

    const rows: ArchivedTreeRow[] = [];
    const emitSubtree = (
      node: TreeNodeViewState,
      depth: number,
      chain: string[],
      ancPrivate: boolean
    ) => {
      rows.push({
        item: node,
        depth,
        chain,
        isRootArchived: depth === 0,
      });
      for (const kid of byParent.get(node.id) || []) {
        if (visited.has(kid.id)) continue;
        visited.add(kid.id);
        const effPrivate = ancPrivate || kid.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        emitSubtree(kid, depth + 1, [...chain, node.title], effPrivate);
      }
    };

    for (const r of roots) {
      emitSubtree(r.item, 0, r.chain, r.effPrivate);
    }
    return rows;
  }

  get reviewableItemIds(): ReadonlySet<string> {
    const childrenByParent = this.childrenByParentId;
    const prismMap = this.nodePrismById;
    const ids = new Set<string>();
    const visited = new Set<string>();
    const walk = (parentId: string) => {
      for (const item of childrenByParent.get(parentId) || []) {
        if (visited.has(item.id) || item.isArchivedSelf || (this.hidePrivate && item.isPrivateSelf)) {
          continue;
        }
        visited.add(item.id);
        const visibleKids = (childrenByParent.get(item.id) || []).filter(
          (k) => !k.isArchivedSelf && !(this.hidePrivate && k.isPrivateSelf)
        );
        const isBarePeriodicHost = item.isPeriodicSelf && visibleKids.length === 0;
        const prism = prismMap.get(item.id) ?? EMPTY_NODE_PRISM;
        // A date on an unfrozen item sets leeway. A timed freeze also defers its children.
        const hasTimedFreeze = item.isFrozenSelf && Boolean(item.leewayUntil);
        if (
          isReviewableNode(
            {
              nodeKind: item.nodeKind,
              status: item.status,
              importance: item.importance,
              inheritedImportance: prism.hasRatedAncestor ? prism.parentMultiplier : null,
              metadata: item.metadata,
              isBarePeriodicHost,
            },
            hasTimedFreeze
          )
        ) {
          ids.add(item.id);
        }
        if (!hasTimedFreeze) {
          walk(item.id);
        }
      }
    };
    walk(TREE_ROOT_ID);
    return ids;
  }

  get reviewableRows(): VisibleTreeRow[] {
    return this.visibleTreeRows.filter((r) => r.reviewable);
  }

  /**
   * Active Review Mode session set: includes all currently unrated (`reviewable`) items
   * plus any items that were in the Review session when it started and were explicitly rated
   * during this session (so `↑`/`↓` can revisit them until Review Mode exits).
   * Unrated children whose ancestor gets rated mid-review are immediately excluded.
   */
  get reviewSessionItemIds(): ReadonlySet<string> {
    if (!this.reviewMode || this.reviewSessionIds.length === 0) {
      return this.reviewableItemIds;
    }
    const sessionSet = new Set(this.reviewSessionIds);
    const childrenByParent = this.childrenByParentId;
    const prismMap = this.nodePrismById;
    const ids = new Set<string>();
    const visited = new Set<string>();
    const walk = (parentId: string) => {
      for (const item of childrenByParent.get(parentId) || []) {
        if (visited.has(item.id) || item.isArchivedSelf || (this.hidePrivate && item.isPrivateSelf)) {
          continue;
        }
        visited.add(item.id);
        const visibleKids = (childrenByParent.get(item.id) || []).filter(
          (k) => !k.isArchivedSelf && !(this.hidePrivate && k.isPrivateSelf)
        );
        const isBarePeriodicHost = item.isPeriodicSelf && visibleKids.length === 0;
        const prism = prismMap.get(item.id) ?? EMPTY_NODE_PRISM;
        const hasTimedFreeze = item.isFrozenSelf && Boolean(item.leewayUntil);
        const reviewSummary = {
          nodeKind: item.nodeKind,
          status: item.status,
          importance: item.importance,
          inheritedImportance: prism.hasRatedAncestor ? prism.parentMultiplier : null,
          metadata: item.metadata,
          isBarePeriodicHost,
        };
        const inheritedOnly = prism.localImportance === null && prism.hasRatedAncestor;
        if (
          isReviewableNode(reviewSummary, hasTimedFreeze) ||
          (!inheritedOnly &&
            sessionSet.has(item.id) &&
            isReviewEligibleIgnoringImportance(reviewSummary, hasTimedFreeze))
        ) {
          ids.add(item.id);
        }
        if (!hasTimedFreeze) {
          walk(item.id);
        }
      }
    };
    walk(TREE_ROOT_ID);
    return ids;
  }

  get reviewSessionRows(): VisibleTreeRow[] {
    if (!this.reviewMode) return this.reviewableRows;
    const sessionIds = this.reviewSessionItemIds;
    return this.visibleTreeRows.filter((r) => sessionIds.has(r.item.id));
  }

  get detailId(): string | null {
    if (!this.detailOpen || !this.selectedId) return null;
    if (this.hidePrivate && this.isEffectivelyPrivate(this.selectedId)) return null;
    if (!this.getTreeNode(this.selectedId)) return null;
    return this.selectedId;
  }

  get detailItem(): TreeNodeViewState | null {
    const id = this.detailId;
    return id ? this.getTreeNode(id) || null : null;
  }

  get activeChatContext(): {
    threadId: string;
    fallbackTitle: string;
    url: string;
    chain: string[];
  } | null {
    const tid = this.activeChatThreadId;
    if (!tid) return null;
    const agent = this.agentsById.get(tid);
    if (agent) {
      return {
        threadId: tid,
        fallbackTitle: agent.name,
        url: agent.uri,
        chain: this.getAncestorChain(agent.parentId),
      };
    }
    for (const note of this.notesById.values()) {
      const ref = note.t3Ref;
      if (ref && ref.threadId === tid) {
        return {
          threadId: tid,
          fallbackTitle: note.text,
          url: note.url,
          chain: this.getAncestorChain(note.parentId),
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
    if (this.linkingDep && this.getTreeNode(this.linkingDep.itemId)) {
      return this.linkingDep.itemId;
    }
    if (this.reviewMode && this.reviewId && this.getTreeNode(this.reviewId)) {
      return this.reviewId;
    }
    if (this.selectedId && this.getTreeNode(this.selectedId)) {
      return this.selectedId;
    }
    return null;
  }
}
