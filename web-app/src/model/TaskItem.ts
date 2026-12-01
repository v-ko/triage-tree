import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import type { ItemMetadata } from "./taskLogic";

export * from "./taskLogic";

export const TREE_ROOT_ID = "__tree_root__";
export const BUFFER_ROOT_ID = "__buffer_root__";

export interface TaskItemData extends EntityData {
  id: string;
  parent_id: string;
  title: string;
  notes: string;
  rank: number;
  collapsed: boolean;
  metadata: ItemMetadata;
  created_at: string;
}

@entityType("TaskItem")
export class TaskItem extends Entity<TaskItemData> {
  static create(
    parentId: string,
    title: string,
    rank: number,
    notes: string = "",
    metadata: ItemMetadata = {}
  ): TaskItem {
    return new TaskItem({
      id: createId(),
      parent_id: parentId,
      title,
      notes,
      rank,
      collapsed: false,
      metadata: { ...metadata },
      created_at: new Date().toISOString(),
    });
  }

  static sortByRank<T extends { rank: number; id: string }>(items: T[]): T[] {
    return [...items].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  }

  static getNewRankAt(siblings: { rank: number; id: string }[], index: number): number {
    const sorted = TaskItem.sortByRank(siblings);
    const n = sorted.length;
    if (n === 0) return 1;
    if (index < 0 || index >= n) return sorted[n - 1].rank + 1;
    if (index === 0) return sorted[0].rank / 2;
    return (sorted[index - 1].rank + sorted[index].rank) / 2;
  }

  get title(): string {
    return this._data.title;
  }
  get notes(): string {
    return this._data.notes;
  }
  get rank(): number {
    return this._data.rank;
  }
  get collapsed(): boolean {
    return this._data.collapsed;
  }
  get metadata(): ItemMetadata {
    return this._data.metadata || {};
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}
