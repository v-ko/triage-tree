import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";

export const KANBAN_ROOT_ID = "__kanban_root__";
const LINKED_TASK_PREFIX = "task:";

export function formatLinkedTaskNote(taskId: string): string {
  return `${LINKED_TASK_PREFIX}${taskId}`;
}

export function parseLinkedTaskId(notes: string | null | undefined): string | null {
  if (!notes || !notes.startsWith(LINKED_TASK_PREFIX)) return null;
  const id = notes.slice(LINKED_TASK_PREFIX.length).trim();
  return id || null;
}

/**
 * Resolve the target Kanban column for quick-adding from Priority:
 * prefers a column titled "Selected" (case-insensitive), falling back to the first column.
 */
export function findSelectedKanbanColumn<T extends { title: string }>(
  columns: readonly T[]
): T | null {
  if (columns.length === 0) return null;
  const selected = columns.find((col) => col.title.trim().toLowerCase() === "selected");
  return selected ?? columns[0];
}

export interface KanbanColumnData extends EntityData {
  id: string;
  parent_id: string;
  title: string;
  rank: number;
  created_at: string;
}

export interface KanbanCardData extends EntityData {
  id: string;
  parent_id: string;
  title: string;
  notes: string;
  rank: number;
  created_at: string;
}

@entityType("KanbanColumn")
export class KanbanColumn extends Entity<KanbanColumnData> {
  static create(title: string, rank: number): KanbanColumn {
    return new KanbanColumn({
      id: createId(),
      parent_id: KANBAN_ROOT_ID,
      title,
      rank,
      created_at: new Date().toISOString(),
    });
  }

  get title(): string {
    return this._data.title;
  }
  get rank(): number {
    return this._data.rank;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}

@entityType("KanbanCard")
export class KanbanCard extends Entity<KanbanCardData> {
  static create(columnId: string, title: string, rank: number, notes: string = ""): KanbanCard {
    return new KanbanCard({
      id: createId(),
      parent_id: columnId,
      title,
      notes,
      rank,
      created_at: new Date().toISOString(),
    });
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
  get createdAt(): string {
    return this._data.created_at;
  }
}
