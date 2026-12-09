import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { BUFFER_ROOT_ID, TREE_ROOT_ID, TreeNode, TreeNodeData } from "./TreeNode";
import type { IssueStatus, ItemMetadata } from "./taskLogic";

export * from "./taskLogic";
export { BUFFER_ROOT_ID, TREE_ROOT_ID };

export interface TaskItemData extends TreeNodeData {
  title: string;
  description: string;
  status: IssueStatus;
  importance: number | null;
  tomatoes: number;
  frozen: boolean;
  leeway_until: string | null;
  leeway_since: string | null;
  depends_on: string[];
  human_assignee: string | null;
  last_assignee_name: string | null;
  private: boolean;
  archived_at: string | null;
  external_ref: Record<string, unknown> | null;
  metadata: ItemMetadata;
}

@entityType("TaskItem")
export class TaskItem extends TreeNode<TaskItemData> {
  static create(
    parentId: string,
    title: string,
    rank: number,
    opts?: Partial<Omit<TaskItemData, "id" | "parent_id" | "title" | "rank">> & {
      id?: string;
    }
  ): TaskItem {
    return new TaskItem({
      id: opts?.id ?? createId(),
      parent_id: parentId,
      rank,
      created_at: opts?.created_at ?? new Date().toISOString(),
      title,
      description: opts?.description ?? "",
      status: opts?.status ?? "",
      importance: opts?.importance ?? null,
      tomatoes: opts?.tomatoes ?? 0,
      frozen: opts?.frozen ?? false,
      leeway_until: opts?.leeway_until ?? null,
      leeway_since: opts?.leeway_since ?? null,
      depends_on: opts?.depends_on ? [...opts.depends_on] : [],
      human_assignee: opts?.human_assignee ?? null,
      last_assignee_name: opts?.last_assignee_name ?? null,
      private: opts?.private ?? false,
      archived_at: opts?.archived_at ?? null,
      external_ref: opts?.external_ref ? { ...opts.external_ref } : null,
      metadata: opts?.metadata ? { ...opts.metadata } : {},
    });
  }

  get title(): string {
    return this._data.title;
  }
  get description(): string {
    return this._data.description;
  }
  get status(): IssueStatus {
    return this._data.status;
  }
  get importance(): number | null {
    return this._data.importance ?? null;
  }
  get tomatoes(): number {
    return Math.max(0, Math.round(Number(this._data.tomatoes) || 0));
  }
  get frozen(): boolean {
    return this._data.frozen;
  }
  get leewayUntil(): string | null {
    return this._data.leeway_until;
  }
  get leewaySince(): string | null {
    return this._data.leeway_since;
  }
  get dependsOn(): string[] {
    return this._data.depends_on || [];
  }
  get humanAssignee(): string | null {
    return this._data.human_assignee;
  }
  get lastAssigneeName(): string | null {
    return this._data.last_assignee_name;
  }
  get isPrivate(): boolean {
    return this._data.private;
  }
  get archivedAt(): string | null {
    return this._data.archived_at;
  }
  get externalRef(): Record<string, unknown> | null {
    return this._data.external_ref;
  }
  get metadata(): ItemMetadata {
    return this._data.metadata || {};
  }
}
