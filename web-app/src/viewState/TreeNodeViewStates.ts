import { makeObservable, observable } from "mobx";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  Folder,
  FolderBackground,
  FolderData,
  normalizeFolderBackground,
} from "../model/Folder";
import {
  classifyLocalFileUri,
  fileBasenameFromUri,
  type LocalFileKind,
  Note,
  NoteData,
  parseFileUri,
  parseT3ThreadUri,
  splitNoteTitleAndBody,
  type T3ThreadRef,
} from "../model/Note";
import { folderReviewStatus, isFolderPeriodicSelf } from "../model/reviewSession";
import {
  clampTomatoes,
  computePeriodPhase,
  computePeriodicSchedule,
  isFrozenTask,
  isLeewayRipenedTask,
  isSelfAssigneeUri,
  type IssueStatus,
  type ItemMetadata,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  type PeriodPhaseInfo,
  type PhaseScale,
  type PriorityHorizon,
  TaskItem,
  type TaskItemData,
} from "../model/TaskItem";

export type TreeNodeViewState = FolderViewState | TaskItemViewState | NoteViewState;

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
    return folderReviewStatus(this.isDone);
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
    return isFolderPeriodicSelf(Boolean(this._data.is_periodic), this._data.period);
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
