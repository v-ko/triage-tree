import { makeObservable, observable } from "mobx";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  IssueWorktreeBinding,
  type IssueWorktreeBindingData,
  ProjectWorkspace,
  type ProjectWorkspaceData,
  QueuedAction,
  type QueuedActionData,
  WorktreeSlot,
  type WorktreeSlotData,
  worktreeSlotLabel,
} from "../model/Worktree";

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
  get externalLockOwner(): string | null {
    return this._data.external_lock_owner ?? null;
  }
  get externalLockSource(): string | null {
    return this._data.external_lock_source ?? null;
  }
  get isLocked(): boolean {
    return Boolean(this._data.active_issue_id || this._data.external_lock_owner);
  }
  get lockedAt(): string | null {
    return this._data.locked_at;
  }
  get aheadCount(): number {
    return this._data.ahead_count ?? 0;
  }
  get behindCount(): number {
    return this._data.behind_count ?? 0;
  }
  get upstream(): string | null {
    return this._data.upstream ?? null;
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
