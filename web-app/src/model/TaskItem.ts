import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { BUFFER_ROOT_ID, TREE_ROOT_ID, TreeNode, TreeNodeData } from "./TreeNode";
import type { IssueStatus, ItemMetadata, PeriodHistoryEntry } from "./taskLogic";

export * from "./taskLogic";
export { BUFFER_ROOT_ID, TREE_ROOT_ID };

export interface TaskItemData extends TreeNodeData {
  title: string;
  description: string;
  status: IssueStatus;
  importance: number;
  tomatoes: number;
  frozen: boolean;
  frozen_until: string | null;
  frozen_since: string | null;
  period: string | null;
  period_days: string | null;
  next_due: string | null;
  last_done: string | null;
  period_history: PeriodHistoryEntry[];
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
      importance: opts?.importance ?? 0,
      tomatoes: opts?.tomatoes ?? 0,
      frozen: opts?.frozen ?? false,
      frozen_until: opts?.frozen_until ?? null,
      frozen_since: opts?.frozen_since ?? null,
      period: opts?.period ?? null,
      period_days: opts?.period_days ?? null,
      next_due: opts?.next_due ?? null,
      last_done: opts?.last_done ?? null,
      period_history: opts?.period_history ? opts.period_history.map((e) => ({ ...e })) : [],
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
  get importance(): number {
    return this._data.importance;
  }
  get tomatoes(): number {
    return Math.max(0, Math.round(Number(this._data.tomatoes) || 0));
  }
  get frozen(): boolean {
    return this._data.frozen;
  }
  get frozenUntil(): string | null {
    return this._data.frozen_until;
  }
  get frozenSince(): string | null {
    return this._data.frozen_since;
  }
  get period(): string | null {
    return this._data.period;
  }
  get periodDays(): string | null {
    return this._data.period_days;
  }
  get nextDue(): string | null {
    return this._data.next_due;
  }
  get lastDone(): string | null {
    return this._data.last_done;
  }
  get periodHistory(): PeriodHistoryEntry[] {
    return this._data.period_history || [];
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
