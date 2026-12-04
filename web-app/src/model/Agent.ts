import { Entity, EntityData, entityType } from "sivkit/model/Entity";

export const UNPLACED_AGENTS_ROOT_ID = "__unplaced_agents__";

export type AgentDisplayState =
  | "regular"
  | "settled"
  | "frozen"
  | "done"
  | "running"
  | "waiting"
  | "error";

export interface T3PendingRequest {
  request_id: string;
  summary: string;
  created_at: string;
}

export interface AgentData extends EntityData {
  name: string;
  display_state: AgentDisplayState;
  pending_dispatch: boolean;
  rank: number;
  metadata: Record<string, unknown>;
  created_at: string;
}

export abstract class Agent<T extends AgentData = AgentData> extends Entity<T> {
  get name(): string {
    return this._data.name;
  }
  get displayState(): AgentDisplayState {
    return this._data.display_state;
  }
  get pendingDispatch(): boolean {
    return this._data.pending_dispatch;
  }
  get rank(): number {
    return this._data.rank;
  }
  get metadata(): Record<string, unknown> {
    return this._data.metadata;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}

export interface T3ThreadData extends AgentData {
  environment_id: string | null;
  t3_project_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  raw_status: string;
  settled: boolean;
  unread: boolean;
  archived: boolean;
  pinned: boolean;
  is_subagent: boolean;
  is_running: boolean;
  active_in_t3: boolean;
  context_used_tokens: number | null;
  context_max_tokens: number | null;
  snoozed_until: string | null;
  pending_request: T3PendingRequest | null;
  updated_at: string;
}

@entityType("T3Thread")
export class T3Thread extends Agent<T3ThreadData> {
  static create(opts: {
    id: string;
    parentId: string;
    name?: string;
    environmentId?: string | null;
    t3ProjectId?: string | null;
    worktreePath?: string | null;
    branch?: string | null;
    rank?: number;
    pendingDispatch?: boolean;
  }): T3Thread {
    return new T3Thread({
      id: opts.id,
      parent_id: opts.parentId,
      name: opts.name ?? "",
      display_state: "regular",
      pending_dispatch: opts.pendingDispatch ?? false,
      rank: opts.rank ?? 1,
      metadata: {},
      created_at: new Date().toISOString(),
      environment_id: opts.environmentId ?? null,
      t3_project_id: opts.t3ProjectId ?? null,
      worktree_path: opts.worktreePath ?? null,
      branch: opts.branch ?? null,
      raw_status: "idle",
      settled: false,
      unread: false,
      archived: false,
      pinned: false,
      is_subagent: false,
      is_running: false,
      active_in_t3: false,
      context_used_tokens: null,
      context_max_tokens: null,
      snoozed_until: null,
      pending_request: null,
      updated_at: "",
    });
  }

  get environmentId(): string | null {
    return this._data.environment_id;
  }
  get t3ProjectId(): string | null {
    return this._data.t3_project_id;
  }
  get worktreePath(): string | null {
    return this._data.worktree_path ?? null;
  }
  get branch(): string | null {
    return this._data.branch ?? null;
  }
  get rawStatus(): string {
    return this._data.raw_status;
  }
  get settled(): boolean {
    return this._data.settled;
  }
  get unread(): boolean {
    return this._data.unread;
  }
  get archived(): boolean {
    return this._data.archived;
  }
  get pinned(): boolean {
    return this._data.pinned;
  }
  get isSubagent(): boolean {
    return this._data.is_subagent;
  }
  get isRunning(): boolean {
    return this._data.is_running;
  }
  get activeInT3(): boolean {
    return Boolean(this._data.active_in_t3);
  }
  get contextUsedTokens(): number | null {
    return typeof this._data.context_used_tokens === "number"
      ? this._data.context_used_tokens
      : null;
  }
  get contextMaxTokens(): number | null {
    return typeof this._data.context_max_tokens === "number"
      ? this._data.context_max_tokens
      : null;
  }
  get snoozedUntil(): string | null {
    return this._data.snoozed_until;
  }
  get snoozed(): boolean {
    return Boolean(this._data.snoozed_until);
  }
  get pendingRequest(): T3PendingRequest | null {
    return this._data.pending_request;
  }
  get updatedAt(): string {
    return this._data.updated_at;
  }
  get uri(): string {
    const tid = encodeURIComponent(this._data.id);
    return this._data.environment_id
      ? `t3-thread://v2/${encodeURIComponent(this._data.environment_id)}/${tid}`
      : `t3-thread://${tid}`;
  }
  get webUrl(): string | null {
    if (!this._data.environment_id) return null;
    return `https://app.t3.codes/threads/${encodeURIComponent(this._data.environment_id)}/${encodeURIComponent(this._data.id)}`;
  }
}
