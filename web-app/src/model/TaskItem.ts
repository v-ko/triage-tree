import { Entity, entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";

export const TREE_ROOT_ID = "__tree_root__";
export const BUFFER_ROOT_ID = "__buffer_root__";

export type ItemMetadata = Record<string, string>;

export interface TaskItemData {
  id: string;
  parent_id: string;
  title: string;
  notes: string;
  rank: number;
  collapsed: boolean;
  metadata: ItemMetadata;
  created_at: string;
}

export interface DurationStep {
  label: string;
  days: number | null;
  months: number | null;
}

// Piecewise slider: 0=Off, 1..14=days, 15..16=3w..4w, 17..27=2m..12m (1 year)
export const DURATION_STEPS: DurationStep[] = [
  { label: "Off", days: null, months: null },
  ...Array.from({ length: 14 }, (_, i) => ({
    label: i + 1 === 1 ? "1 day" : `${i + 1} days`,
    days: i + 1,
    months: null,
  })),
  { label: "3 weeks", days: 21, months: null },
  { label: "4 weeks", days: 28, months: null },
  ...Array.from({ length: 11 }, (_, i) => ({
    label: i + 2 === 12 ? "1 year" : `${i + 2} months`,
    days: null,
    months: i + 2,
  })),
];

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addDaysIso(days: number, baseIso: string = todayIso()): string {
  const d = new Date(baseIso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function addMonthsIso(months: number, baseIso: string = todayIso()): string {
  const d = new Date(baseIso + "T00:00:00Z");
  const origDay = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(origDay, lastDay));
  return d.toISOString().slice(0, 10);
}

export function stepToDateIso(stepIdx: number, baseIso: string = todayIso()): string {
  const step = DURATION_STEPS[stepIdx];
  if (!step || (step.days === null && step.months === null)) return "";
  return step.months !== null ? addMonthsIso(step.months, baseIso) : addDaysIso(step.days!, baseIso);
}

export function dateIsoToClosestStep(dateStr: string, baseIso: string = todayIso()): number {
  if (!dateStr) return 0;
  const targetMs = new Date(dateStr + "T00:00:00Z").getTime();
  const todayMs = new Date(baseIso + "T00:00:00Z").getTime();
  if (Number.isNaN(targetMs) || targetMs <= todayMs) return 1;
  let bestIdx = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < DURATION_STEPS.length; i++) {
    const stepMs = new Date(stepToDateIso(i, baseIso) + "T00:00:00Z").getTime();
    const diff = Math.abs(stepMs - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function isFrozenMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.frozen === "true" || Boolean(meta["frozen-until"]);
}

export function isFrozenRipenedMeta(meta: ItemMetadata | undefined, today: string = todayIso()): boolean {
  if (!meta) return false;
  const until = meta["frozen-until"];
  return Boolean(until && until <= today && meta.status !== "done");
}

export function isActiveMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.active === "true" || Boolean(meta["active-until"]);
}

export function isActiveRipenedMeta(meta: ItemMetadata | undefined, today: string = todayIso()): boolean {
  if (!meta) return false;
  const until = meta["active-until"];
  return Boolean(until && until <= today && meta.status !== "done");
}

export function isPrivateMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.private === "true";
}

export function parseDependsOn(meta: ItemMetadata | undefined): string[] {
  const raw = meta?.["depends-on"];
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function formatDependsOn(ids: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.join(",");
}

export function isReviewableItem(
  meta: ItemMetadata | undefined,
  effFrozen: boolean,
  isBlocked: boolean = false,
  today: string = todayIso()
): boolean {
  const m = meta || {};
  if (m.status === "done") return false;
  if (m["skip-review"] === "true") return false;
  if (isBlocked) return false;
  if (effFrozen && !isFrozenRipenedMeta(m, today)) return false;
  if (isActiveMeta(m) && !isActiveRipenedMeta(m, today) && m["active-until"]) return false;
  return true;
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
