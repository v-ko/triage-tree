import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { TreeNode, TreeNodeData } from "./TreeNode";

export interface FolderData extends TreeNodeData {
  title: string;
  description: string;
  is_project: boolean;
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
    return new Folder({
      id: opts.id ?? createId(),
      parent_id: opts.parentId,
      rank: opts.rank,
      created_at: opts.createdAt ?? new Date().toISOString(),
      title: opts.title,
      description: opts.description ?? "",
      is_project: opts.isProject ?? false,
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
