/**
 * Pure domain model for tracking user organization & review actions
 * between Archive Settled cycles.
 */

import type { DeltaData } from "sivkit/model/Delta";

export const ORG_STATS_ID = "org-activity-stats";

const BUFFER_ROOT_ID = "__buffer_root__";
const UNPLACED_AGENTS_ROOT_ID = "__unplaced_agents_root__";

export type OrgActionCategory =
  | "buffer_placed"
  | "tree_moved"
  | "importance_rated"
  | "leeway_scheduled"
  | "triaged"
  | "cleaned_up";

export interface OrgActionCategoryMeta {
  id: OrgActionCategory;
  shortLabel: string;
  label: string;
}

export const ORG_ACTION_CATEGORIES: readonly OrgActionCategoryMeta[] = [
  { id: "buffer_placed", shortLabel: "From Buffer", label: "Placed from Buffer" },
  { id: "tree_moved", shortLabel: "Moved", label: "Moved / reordered" },
  { id: "importance_rated", shortLabel: "Rated", label: "Rated importance" },
  { id: "leeway_scheduled", shortLabel: "Scheduled", label: "Leeway / skipped" },
  { id: "triaged", shortLabel: "Triaged", label: "Triaged status / flags" },
  { id: "cleaned_up", shortLabel: "Cleaned", label: "Cleaned up" },
];

const VALID_CATEGORIES = new Set<string>(ORG_ACTION_CATEGORIES.map((c) => c.id));

export type OrgActionCounts = Partial<Record<OrgActionCategory, number>>;

export interface OrgActionSummaryItem {
  category: OrgActionCategory;
  shortLabel: string;
  label: string;
  count: number;
}

export function normalizeOrgCounts(raw: unknown): OrgActionCounts {
  const out: OrgActionCounts = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_CATEGORIES.has(key)) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const n = Math.floor(value);
    if (n > 0) out[key as OrgActionCategory] = n;
  }
  return out;
}

export function mergeOrgActionCounts(
  base: OrgActionCounts,
  increments: OrgActionCounts
): OrgActionCounts {
  const next: OrgActionCounts = { ...normalizeOrgCounts(base) };
  for (const [key, delta] of Object.entries(increments)) {
    if (!VALID_CATEGORIES.has(key)) continue;
    if (typeof delta !== "number" || !Number.isFinite(delta) || delta <= 0) continue;
    const cat = key as OrgActionCategory;
    next[cat] = (next[cat] ?? 0) + Math.floor(delta);
  }
  return next;
}

export function totalOrgActionCount(counts: OrgActionCounts): number {
  let total = 0;
  for (const cat of ORG_ACTION_CATEGORIES) {
    const n = counts[cat.id];
    if (typeof n === "number" && Number.isFinite(n) && n > 0) {
      total += Math.floor(n);
    }
  }
  return total;
}

export function formatOrgActivityBreakdown(counts: OrgActionCounts): OrgActionSummaryItem[] {
  const items: OrgActionSummaryItem[] = [];
  for (const cat of ORG_ACTION_CATEGORIES) {
    const n = counts[cat.id];
    if (typeof n === "number" && Number.isFinite(n) && n > 0) {
      items.push({
        category: cat.id,
        shortLabel: cat.shortLabel,
        label: cat.label,
        count: Math.floor(n),
      });
    }
  }
  return items;
}

type RawRecord = Record<string, unknown>;

function extractActionKey(actionName: string): string {
  const idx = actionName.indexOf("]");
  return idx >= 0 ? actionName.slice(idx + 1) : actionName;
}

function asRec(val: unknown): RawRecord {
  return val && typeof val === "object" ? (val as RawRecord) : {};
}

function isNonEmpty(rec: RawRecord): boolean {
  return Object.keys(rec).length > 0;
}

function isDeleteEntry(rev: RawRecord, fwd: RawRecord): boolean {
  return isNonEmpty(rev) && !isNonEmpty(fwd);
}

function isUpdateEntry(rev: RawRecord, fwd: RawRecord): boolean {
  return isNonEmpty(rev) && isNonEmpty(fwd);
}

function normStr(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function normImp(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

function isHotMeta(meta: unknown): boolean {
  return Boolean(meta && typeof meta === "object" && (meta as RawRecord).hot === "true");
}

function isSuggestionEntry(rev: RawRecord, fwd: RawRecord): boolean {
  return rev.type_name === "Suggestion" || fwd.type_name === "Suggestion";
}

function isProjectWorkspaceEntry(id: string, rev: RawRecord, fwd: RawRecord): boolean {
  return (
    id.startsWith("project-ws:") ||
    rev.type_name === "ProjectWorkspace" ||
    fwd.type_name === "ProjectWorkspace"
  );
}

function isAgentEntry(rev: RawRecord, fwd: RawRecord): boolean {
  return (
    rev.type_name === "Agent" ||
    rev.type_name === "T3Thread" ||
    fwd.type_name === "Agent" ||
    fwd.type_name === "T3Thread" ||
    ("pending_dispatch" in fwd && !("status" in fwd) && !("title" in fwd) && !("type_name" in fwd))
  );
}

function addCount(out: OrgActionCounts, category: OrgActionCategory, amount: number = 1): void {
  if (amount <= 0) return;
  out[category] = (out[category] ?? 0) + amount;
}

function classifyFieldDiff(rev: RawRecord, fwd: RawRecord, out: OrgActionCounts): void {
  if ("importance" in fwd && normImp(rev.importance) !== normImp(fwd.importance)) {
    addCount(out, "importance_rated", 1);
  }
  const leewayChanged =
    ("leeway_until" in fwd && normStr(rev.leeway_until) !== normStr(fwd.leeway_until)) ||
    ("period" in fwd && normStr(rev.period) !== normStr(fwd.period)) ||
    ("period_days" in fwd && normStr(rev.period_days) !== normStr(fwd.period_days)) ||
    ("period_anchor" in fwd && normStr(rev.period_anchor) !== normStr(fwd.period_anchor)) ||
    ("period_leeway" in fwd && normStr(rev.period_leeway) !== normStr(fwd.period_leeway));
  if (leewayChanged) {
    addCount(out, "leeway_scheduled", 1);
  }
  const triageChanged =
    ("status" in fwd && normStr(rev.status) !== normStr(fwd.status)) ||
    ("done" in fwd && Boolean(rev.done) !== Boolean(fwd.done)) ||
    ("frozen" in fwd && Boolean(rev.frozen) !== Boolean(fwd.frozen)) ||
    ("private" in fwd && Boolean(rev.private) !== Boolean(fwd.private)) ||
    ("is_project" in fwd && Boolean(rev.is_project) !== Boolean(fwd.is_project)) ||
    ("is_periodic" in fwd && Boolean(rev.is_periodic) !== Boolean(fwd.is_periodic)) ||
    ("type_name" in fwd && rev.type_name !== fwd.type_name) ||
    ("metadata" in fwd && isHotMeta(rev.metadata) !== isHotMeta(fwd.metadata));
  if (triageChanged) {
    addCount(out, "triaged", 1);
  }
  if ("archived_at" in fwd && !rev.archived_at && Boolean(fwd.archived_at)) {
    addCount(out, "cleaned_up", 1);
  }
}

/**
 * Classify a committed user-initiated SivKit store delta into organization/review
 * action increments. Returns an empty object for non-organization actions (capture,
 * text editing, tomatoes, Archive Settled sweeps, no-ops, etc.).
 */
export function classifyOrgAction(actionName: string, deltaData: DeltaData): OrgActionCounts {
  const key = extractActionKey(actionName);
  const entries = Object.entries(deltaData)
    .filter(([id]) => id !== ORG_STATS_ID)
    .map(([id, cdata]) => ({
      id,
      rev: asRec(cdata[1]),
      fwd: asRec(cdata[2]),
    }))
    .filter((e) => isNonEmpty(e.rev) || isNonEmpty(e.fwd));

  if (entries.length === 0) return {};

  const out: OrgActionCounts = {};

  switch (key) {
    case "moveBufferNoteToTree": {
      for (const { rev, fwd } of entries) {
        if (!isUpdateEntry(rev, fwd)) continue;
        if (rev.parent_id === BUFFER_ROOT_ID && fwd.parent_id !== BUFFER_ROOT_ID) {
          addCount(out, "buffer_placed", 1);
        } else if ("parent_id" in fwd || "rank" in fwd) {
          addCount(out, "tree_moved", 1);
        }
      }
      return out;
    }

    case "moveItemsToTree":
    case "reparentNote": {
      for (const { rev, fwd } of entries) {
        if (!isUpdateEntry(rev, fwd)) continue;
        if (!("parent_id" in fwd || "rank" in fwd)) continue;
        if (rev.parent_id === BUFFER_ROOT_ID && fwd.parent_id !== BUFFER_ROOT_ID) {
          addCount(out, "buffer_placed", 1);
        } else {
          addCount(out, "tree_moved", 1);
        }
      }
      return out;
    }

    case "moveItemsToBuffer": {
      for (const { rev, fwd } of entries) {
        if (isUpdateEntry(rev, fwd) && ("parent_id" in fwd || "rank" in fwd)) {
          addCount(out, "tree_moved", 1);
        }
      }
      return out;
    }

    case "reorderBufferNote": {
      if (entries.some((e) => isUpdateEntry(e.rev, e.fwd) && ("rank" in e.fwd || "parent_id" in e.fwd))) {
        addCount(out, "tree_moved", 1);
      }
      return out;
    }

    case "moveAgent":
    case "unparkAgent": {
      const placedFromBuffer = entries.some(
        ({ rev, fwd }) =>
          isUpdateEntry(rev, fwd) &&
          rev.parent_id === BUFFER_ROOT_ID &&
          typeof fwd.parent_id === "string" &&
          fwd.parent_id !== BUFFER_ROOT_ID &&
          fwd.parent_id !== UNPLACED_AGENTS_ROOT_ID
      );
      addCount(out, placedFromBuffer ? "buffer_placed" : "tree_moved", 1);
      return out;
    }

    case "assignSelfToItem":
    case "unassignItem":
    case "addDependency":
    case "removeDependency":
    case "applyLinkingDep": {
      addCount(out, "tree_moved", 1);
      return out;
    }

    case "setImportance":
    case "setImportanceSelected": {
      for (const { rev, fwd } of entries) {
        if (isAgentEntry(rev, fwd)) continue;
        if ("importance" in fwd && normImp(rev.importance) !== normImp(fwd.importance)) {
          addCount(out, "importance_rated", 1);
        }
      }
      return out;
    }

    case "nudgePriorityItem":
    case "rescaleImportances": {
      // Spread updates many items in one user click; count as 1 organization action.
      if (entries.some((e) => "importance" in e.fwd)) {
        addCount(out, "importance_rated", 1);
      }
      return out;
    }

    case "skipForToday": {
      addCount(out, "leeway_scheduled", 1);
      return out;
    }

    case "setDueDate": {
      const changed = entries.some(
        ({ rev, fwd }) =>
          "leeway_until" in fwd && normStr(rev.leeway_until) !== normStr(fwd.leeway_until)
      );
      if (changed) addCount(out, "leeway_scheduled", 1);
      return out;
    }

    case "setHostPeriodLeeway":
    case "setTemplateLeeway":
    case "setPeriodicState":
    case "togglePeriodicItem": {
      addCount(out, "leeway_scheduled", 1);
      return out;
    }

    case "togglePeriodicSelected": {
      const count = entries.filter((e) => !isAgentEntry(e.rev, e.fwd)).length;
      addCount(out, "leeway_scheduled", count);
      return out;
    }

    case "setIssueStatus":
    case "setDoneState":
    case "setRejectedState":
    case "toggleReadyItem":
    case "toggleDoneItem":
    case "toggleRejectItem":
    case "setFreezeState":
    case "toggleFreezeItem":
    case "setHotState":
    case "toggleHotItem":
    case "setPrivateState":
    case "togglePrivateItem":
    case "setItemKind":
    case "declineSuggestion": {
      addCount(out, "triaged", 1);
      return out;
    }

    case "toggleFreezeSelected":
    case "toggleHotSelected":
    case "togglePrivateSelected": {
      const count = entries.filter((e) => !isAgentEntry(e.rev, e.fwd)).length;
      addCount(out, "triaged", count);
      return out;
    }

    case "saveDetailDraft":
    case "setMetaEntry":
    case "deleteMetaEntry": {
      for (const { id, rev, fwd } of entries) {
        if (isProjectWorkspaceEntry(id, rev, fwd) || isAgentEntry(rev, fwd)) continue;
        classifyFieldDiff(rev, fwd, out);
      }
      return out;
    }

    case "deleteItem":
    case "deleteSelectedTreeItems":
    case "deleteNote": {
      const deleted = entries.filter(
        (e) => isDeleteEntry(e.rev, e.fwd) && !isSuggestionEntry(e.rev, e.fwd)
      );
      const deletedIds = new Set(deleted.map((e) => e.id));
      const rootDeletedCount = deleted.filter((e) => {
        const pid = typeof e.rev.parent_id === "string" ? e.rev.parent_id : "";
        return !deletedIds.has(pid);
      }).length;
      addCount(out, "cleaned_up", rootDeletedCount);
      return out;
    }

    case "setArchivedState": {
      const archived = entries.some(
        ({ rev, fwd }) => "archived_at" in fwd && !rev.archived_at && Boolean(fwd.archived_at)
      );
      if (archived) addCount(out, "cleaned_up", 1);
      return out;
    }

    case "acceptSuggestion": {
      const payload = entries.filter((e) => !isSuggestionEntry(e.rev, e.fwd));
      if (payload.length === 0) return out;
      const bufferPlaced = payload.filter(
        ({ rev, fwd }) =>
          isUpdateEntry(rev, fwd) &&
          rev.parent_id === BUFFER_ROOT_ID &&
          fwd.parent_id !== BUFFER_ROOT_ID
      ).length;
      if (bufferPlaced > 0) {
        addCount(out, "buffer_placed", bufferPlaced);
        return out;
      }
      if (payload.some(({ rev, fwd }) => isUpdateEntry(rev, fwd) && ("parent_id" in fwd || "rank" in fwd))) {
        addCount(out, "tree_moved", 1);
        return out;
      }
      if (payload.some(({ rev, fwd }) => "importance" in fwd && normImp(rev.importance) !== normImp(fwd.importance))) {
        addCount(out, "importance_rated", 1);
        return out;
      }
      if (payload.some(({ rev, fwd }) => "leeway_until" in fwd && normStr(rev.leeway_until) !== normStr(fwd.leeway_until))) {
        addCount(out, "leeway_scheduled", 1);
        return out;
      }
      if (payload.some(({ rev, fwd }) => isDeleteEntry(rev, fwd))) {
        addCount(out, "cleaned_up", 1);
        return out;
      }
      addCount(out, "triaged", 1);
      return out;
    }

    default:
      return out;
  }
}
