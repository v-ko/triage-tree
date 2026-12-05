import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { TreeNode, TreeNodeData } from "./TreeNode";

export interface FolderData extends TreeNodeData {
  title: string;
  description: string;
  is_project: boolean;
  is_periodic: boolean;
  period: string | null;
  period_days: string | null;
  period_anchor: string | null;
  done: boolean;
  importance: number;
  frozen: boolean;
  frozen_until: string | null;
  frozen_since: string | null;
  depends_on: string[];
  t3_project_id: string | null;
  private: boolean;
  archived_at: string | null;
  metadata: Record<string, string>;
}

@entityType("Folder")
export class Folder extends TreeNode<FolderData> {
  static create(opts: {
    parentId: string;
    title: string;
    rank: number;
    description?: string;
    isProject?: boolean;
    isPeriodic?: boolean;
    period?: string | null;
    periodDays?: string | null;
    periodAnchor?: string | null;
    done?: boolean;
    importance?: number;
    frozen?: boolean;
    frozenUntil?: string | null;
    frozenSince?: string | null;
    dependsOn?: string[];
    t3ProjectId?: string | null;
    isPrivate?: boolean;
    archivedAt?: string | null;
    createdAt?: string;
    metadata?: Record<string, string>;
    id?: string;
  }): Folder {
    const periodicFlag = Boolean(opts.isPeriodic || opts.period);
    return new Folder({
      id: opts.id ?? createId(),
      parent_id: opts.parentId,
      rank: opts.rank,
      created_at: opts.createdAt ?? new Date().toISOString(),
      title: opts.title,
      description: opts.description ?? "",
      is_project: periodicFlag ? false : (opts.isProject ?? false),
      is_periodic: periodicFlag,
      period: periodicFlag ? (opts.period ?? "1w") : null,
      period_days: periodicFlag ? (opts.periodDays ?? null) : null,
      period_anchor: periodicFlag ? (opts.periodAnchor ?? null) : null,
      done: opts.done ?? false,
      importance: opts.importance ?? 0,
      frozen: opts.frozen ?? Boolean(opts.frozenUntil),
      frozen_until: opts.frozenUntil ?? null,
      frozen_since: opts.frozenSince ?? null,
      depends_on: opts.dependsOn ? [...opts.dependsOn] : [],
      t3_project_id: opts.t3ProjectId ?? null,
      private: opts.isPrivate ?? false,
      archived_at: opts.archivedAt ?? null,
      metadata: { ...(opts.metadata ?? {}) },
    });
  }

  get title(): string {
    return this._data.title;
  }
  get description(): string {
    return this._data.description;
  }
  get isProject(): boolean {
    return Boolean(this._data.is_project);
  }
  get isPeriodic(): boolean {
    return Boolean(this._data.is_periodic);
  }
  get period(): string | null {
    return this._data.period ?? null;
  }
  get periodDays(): string | null {
    return this._data.period_days ?? null;
  }
  get periodAnchor(): string | null {
    return this._data.period_anchor ?? null;
  }
  get done(): boolean {
    return Boolean(this._data.done);
  }
  get importance(): number {
    return this._data.importance ?? 0;
  }
  get frozen(): boolean {
    return Boolean(this._data.frozen);
  }
  get frozenUntil(): string | null {
    return this._data.frozen_until ?? null;
  }
  get frozenSince(): string | null {
    return this._data.frozen_since ?? null;
  }
  get dependsOn(): string[] {
    return this._data.depends_on ?? [];
  }
  get t3ProjectId(): string | null {
    return this._data.t3_project_id;
  }
  get isPrivate(): boolean {
    return this._data.private;
  }
  get archivedAt(): string | null {
    return this._data.archived_at;
  }
  get metadata(): Record<string, string> {
    return this._data.metadata;
  }
}
