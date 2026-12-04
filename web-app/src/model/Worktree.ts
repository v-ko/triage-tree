import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";

export type LockRespectingActionKind = "implement" | "continue" | "test";

export function isLockRespectingAction(kind: string): kind is LockRespectingActionKind {
  return kind === "implement" || kind === "continue" || kind === "test";
}

export function projectWorkspaceId(projectId: string): string {
  return `ws:${projectId}`;
}

export function primaryWorktreeSlotId(projectId: string): string {
  return `wt:${projectId}:primary`;
}

export function issueWorktreeBindingId(issueId: string): string {
  return `iwb:${issueId}`;
}

export interface ProjectWorkspaceData extends EntityData {
  repo_path: string | null;
  worktrees_base_dir: string | null;
  created_at: string;
}

@entityType("ProjectWorkspace")
export class ProjectWorkspace extends Entity<ProjectWorkspaceData> {
  static create(opts: {
    projectId: string;
    repoPath?: string | null;
    worktreesBaseDir?: string | null;
  }): ProjectWorkspace {
    return new ProjectWorkspace({
      id: projectWorkspaceId(opts.projectId),
      parent_id: opts.projectId,
      repo_path: opts.repoPath ?? null,
      worktrees_base_dir: opts.worktreesBaseDir ?? null,
      created_at: new Date().toISOString(),
    });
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
  get createdAt(): string {
    return this._data.created_at;
  }
}

export interface WorktreeSlotData extends EntityData {
  is_primary: boolean;
  worktree_path: string | null;
  branch: string | null;
  active_issue_id: string | null;
  locked_at: string | null;
  rank: number;
  created_at: string;
}

@entityType("WorktreeSlot")
export class WorktreeSlot extends Entity<WorktreeSlotData> {
  static create(opts: {
    id?: string;
    projectId: string;
    isPrimary?: boolean;
    worktreePath?: string | null;
    branch?: string | null;
    activeIssueId?: string | null;
    lockedAt?: string | null;
    rank?: number;
  }): WorktreeSlot {
    const isPrimary = Boolean(opts.isPrimary);
    return new WorktreeSlot({
      id: opts.id ?? (isPrimary ? primaryWorktreeSlotId(opts.projectId) : `wt:${createId()}`),
      parent_id: opts.projectId,
      is_primary: isPrimary,
      worktree_path: opts.worktreePath ?? null,
      branch: opts.branch ?? null,
      active_issue_id: opts.activeIssueId ?? null,
      locked_at: opts.lockedAt ?? null,
      rank: opts.rank ?? (isPrimary ? 0 : 1),
      created_at: new Date().toISOString(),
    });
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
  get activeIssueId(): string | null {
    return this._data.active_issue_id;
  }
  get lockedAt(): string | null {
    return this._data.locked_at;
  }
  get rank(): number {
    return this._data.rank;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}

export interface IssueWorktreeBindingData extends EntityData {
  issue_id: string;
  created_at: string;
}

@entityType("IssueWorktreeBinding")
export class IssueWorktreeBinding extends Entity<IssueWorktreeBindingData> {
  static create(opts: { issueId: string; slotId: string }): IssueWorktreeBinding {
    return new IssueWorktreeBinding({
      id: issueWorktreeBindingId(opts.issueId),
      parent_id: opts.slotId,
      issue_id: opts.issueId,
      created_at: new Date().toISOString(),
    });
  }

  get slotId(): string {
    return this._data.parent_id;
  }
  get issueId(): string {
    return this._data.issue_id;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}

export interface QueuedActionData extends EntityData {
  issue_id: string;
  action_kind: string;
  agent_id: string | null;
  rank: number;
  queued_at: string;
}

@entityType("QueuedAction")
export class QueuedAction extends Entity<QueuedActionData> {
  static create(opts: {
    id?: string;
    slotId: string;
    issueId: string;
    actionKind: string;
    agentId?: string | null;
    rank?: number;
  }): QueuedAction {
    return new QueuedAction({
      id: opts.id ?? createId(),
      parent_id: opts.slotId,
      issue_id: opts.issueId,
      action_kind: opts.actionKind,
      agent_id: opts.agentId ?? null,
      rank: opts.rank ?? 1,
      queued_at: new Date().toISOString(),
    });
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

/** Short display label for a worktree slot (branch name, path basename, or "main"). */
export function worktreeSlotLabel(slot: {
  branch: string | null;
  worktreePath: string | null;
  isPrimary: boolean;
}): string {
  const br = (slot.branch || "").trim();
  if (br) return br;
  const wp = (slot.worktreePath || "").trim().replace(/\/+$/, "");
  if (wp) {
    const slash = wp.lastIndexOf("/");
    return slash >= 0 ? wp.slice(slash + 1) : wp;
  }
  return slot.isPrimary ? "main" : "worktree";
}

/**
 * Return true if a T3Thread's physical `worktreePath` is compatible with a target `WorktreeSlot`.
 * - Primary slot: compatible with `agentWorktreePath == null` or equal to `repoPath` / `slot.worktreePath`.
 * - Non-primary slot: compatible if normalized paths match, or if `slot.worktreePath` is nested inside
 *   an umbrella multi-repo `agentWorktreePath` (or vice versa).
 */
export function isAgentWorktreeCompatible(opts: {
  agentWorktreePath: string | null;
  slotWorktreePath: string | null;
  slotIsPrimary: boolean;
  repoPath?: string | null;
  agentT3ProjectId?: string | null;
  projectT3ProjectId?: string | null;
}): boolean {
  if (
    opts.agentT3ProjectId &&
    opts.projectT3ProjectId &&
    opts.agentT3ProjectId !== opts.projectT3ProjectId
  ) {
    return false;
  }
  const norm = (p: string | null | undefined): string =>
    (p || "").trim().replace(/\/+$/, "");
  const ag = norm(opts.agentWorktreePath);
  const sl = norm(opts.slotWorktreePath);
  const rp = norm(opts.repoPath);

  if (opts.slotIsPrimary) {
    if (!ag) return true;
    if (sl && ag === sl) return true;
    if (rp && ag === rp) return true;
    return false;
  }
  if (!ag || !sl) return false;
  if (ag === sl) return true;
  if (rp) {
    const slash = rp.lastIndexOf("/");
    const repoName = slash >= 0 ? rp.slice(slash + 1) : rp;
    if (repoName && `${ag}/${repoName}` === sl) return true;
  }
  return false;
}
