import { makeObservable, observable } from "mobx";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  Agent,
  type AgentData,
  type AgentDisplayState,
  type T3PendingRequest,
  T3Thread,
  type T3ThreadData,
} from "../model/Agent";
import type { T3ThreadRef } from "../model/Note";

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
