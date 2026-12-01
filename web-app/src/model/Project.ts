import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { TreeNode, TreeNodeData } from "./TreeNode";

export interface ProjectData extends TreeNodeData {
  title: string;
  description: string;
  t3_project_id: string | null;
  private: boolean;
  archived_at: string | null;
  metadata: Record<string, string>;
}

@entityType("Project")
export class Project extends TreeNode<ProjectData> {
  static create(opts: {
    parentId: string;
    title: string;
    rank: number;
    description?: string;
    t3ProjectId?: string | null;
    isPrivate?: boolean;
    archivedAt?: string | null;
    createdAt?: string;
    metadata?: Record<string, string>;
    id?: string;
  }): Project {
    return new Project({
      id: opts.id ?? createId(),
      parent_id: opts.parentId,
      rank: opts.rank,
      created_at: opts.createdAt ?? new Date().toISOString(),
      title: opts.title,
      description: opts.description ?? "",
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
