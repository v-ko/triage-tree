/**
 * Pure domain helpers for TaskItem / Project / Note state, durations,
 * phase scales, float importance + softmax rescaling, project rollup, and reviewability.
 */

export type ItemMetadata = Record<string, string>;
export type IssueStatus =
  | ""
  | "ready"
  | "in-progress"
  | "review-needed"
  | "qa-needed"
  | "done"
  | "rejected";
export type ItemKind = "issue" | "folder" | "note";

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

export const SELF_ASSIGNEE_URI = "user:me";

export function isSelfAssigneeUri(uri: string | null | undefined): boolean {
  return (uri || "").trim().toLowerCase() === SELF_ASSIGNEE_URI;
}

export interface PeriodSpec {
  count: number;
  unit: "d" | "w" | "m" | "y";
}

export const PERIOD_PRESETS: readonly { value: string; label: string }[] = [
  { value: "1d", label: "Daily" },
  { value: "3d", label: "3 days" },
  { value: "1w", label: "Weekly" },
  { value: "2w", label: "2 weeks" },
  { value: "1m", label: "Monthly" },
  { value: "3m", label: "Quarterly" },
  { value: "1y", label: "Yearly" },
];

export function parsePeriodSpec(raw: string | null | undefined): PeriodSpec | null {
  const clean = (raw || "").trim().toLowerCase();
  const m = clean.match(/^(\d+)\s*([dwmy])$/);
  if (!m) return null;
  const count = Number.parseInt(m[1], 10);
  if (!Number.isFinite(count) || count <= 0 || count > 999) return null;
  return { count, unit: m[2] as PeriodSpec["unit"] };
}

export function normalizePeriodSpec(raw: string | null | undefined): string {
  const parsed = parsePeriodSpec(raw);
  return parsed ? `${parsed.count}${parsed.unit}` : "";
}

/**
 * Normalize a relative periodic leeway duration:
 * - `"none"` -> explicitly no leeway date on spawned occurrences
 * - `"0d"` -> due on occurrence day itself (0 days leeway)
 * - `"<N><d|w|m|y>"` -> add duration from occurrence date
 * - `"cycle"` (when `allowCycle` is true) -> explicit full cycle override
 * - `""` -> inherit / default (full cycle on host)
 */
export function normalizeLeewaySpec(
  raw: string | null | undefined,
  allowCycle: boolean = false
): string {
  const clean = (raw || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean === "none") return "none";
  if (clean === "cycle") return allowCycle ? "cycle" : "";
  if (clean === "0" || clean === "0d") return "0d";
  const parsed = parsePeriodSpec(clean);
  return parsed ? `${parsed.count}${parsed.unit}` : "";
}

export function resolvePeriodicLeeway(
  occIso: string,
  nextOccIso: string,
  leewaySpec: string | null | undefined
): { leewayUntil: string | null; leewaySince: string | null } {
  const norm = normalizeLeewaySpec(leewaySpec, true);
  if (norm === "none") {
    return { leewayUntil: null, leewaySince: null };
  }
  if (norm === "0d") {
    return { leewayUntil: occIso, leewaySince: occIso };
  }
  if (norm && norm !== "cycle") {
    return { leewayUntil: addPeriodIso(norm, occIso, 1), leewaySince: occIso };
  }
  return { leewayUntil: nextOccIso, leewaySince: occIso };
}

export function formatLeewaySpecShort(raw: string | null | undefined): string {
  const norm = normalizeLeewaySpec(raw, true);
  if (!norm || norm === "cycle") return "cycle";
  if (norm === "none") return "none";
  return norm;
}

export function formatLeewaySpecHuman(raw: string | null | undefined): string {
  const norm = normalizeLeewaySpec(raw, true);
  if (!norm || norm === "cycle") return "Full cycle (until next occurrence)";
  if (norm === "none") return "No leeway";
  if (norm === "0d") return "Same day (0d)";
  const parsed = parsePeriodSpec(norm);
  if (!parsed) return norm;
  const { count, unit } = parsed;
  if (unit === "d") return count === 1 ? "1 day" : `${count} days`;
  if (unit === "w") return count === 1 ? "1 week" : `${count} weeks`;
  if (unit === "m") return count === 1 ? "1 month" : `${count} months`;
  return count === 1 ? "1 year" : `${count} years`;
}

export function durationStepToLeewaySpec(stepIdx: number): string {
  const step = DURATION_STEPS[stepIdx];
  if (!step || (step.days === null && step.months === null)) return "";
  if (step.months !== null) return step.months === 12 ? "1y" : `${step.months}m`;
  if (step.days !== null && step.days >= 21 && step.days % 7 === 0) {
    return `${step.days / 7}w`;
  }
  return `${step.days}d`;
}

export function leewaySpecToDurationStep(raw: string | null | undefined): number {
  const norm = normalizeLeewaySpec(raw, false);
  if (!norm || norm === "none" || norm === "0d") return 0;
  const parsed = parsePeriodSpec(norm);
  if (!parsed) return 0;
  const targetDays =
    parsed.unit === "d"
      ? parsed.count
      : parsed.unit === "w"
        ? parsed.count * 7
        : parsed.unit === "m"
          ? parsed.count * 30
          : parsed.count * 365;
  let bestIdx = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < DURATION_STEPS.length; i++) {
    const step = DURATION_STEPS[i];
    const stepDays = step.months !== null ? step.months * 30 : (step.days ?? 0);
    const diff = Math.abs(stepDays - targetDays);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function addPeriodIso(
  spec: string,
  baseIso: string = todayIso(),
  multiplier: number = 1
): string {
  const parsed = parsePeriodSpec(spec);
  if (!parsed) return baseIso;
  const n = parsed.count * multiplier;
  if (parsed.unit === "d") return addDaysIso(n, baseIso);
  if (parsed.unit === "w") return addDaysIso(n * 7, baseIso);
  if (parsed.unit === "m") return addMonthsIso(n, baseIso);
  return addMonthsIso(n * 12, baseIso);
}

export const WEEKDAY_LABELS: readonly { iso: number; short: string; letter: string; full: string }[] = [
  { iso: 1, short: "Mon", letter: "M", full: "Monday" },
  { iso: 2, short: "Tue", letter: "T", full: "Tuesday" },
  { iso: 3, short: "Wed", letter: "W", full: "Wednesday" },
  { iso: 4, short: "Thu", letter: "T", full: "Thursday" },
  { iso: 5, short: "Fri", letter: "F", full: "Friday" },
  { iso: 6, short: "Sat", letter: "S", full: "Saturday" },
  { iso: 7, short: "Sun", letter: "S", full: "Sunday" },
];

const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** Return ISO weekday 1 (Monday) .. 7 (Sunday) for a YYYY-MM-DD date string. */
export function isoWeekday(dateIso: string): number {
  const d = new Date(dateIso + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return 1;
  const js = d.getUTCDay();
  return js === 0 ? 7 : js;
}

export function parsePeriodDays(raw: string | null | undefined): number[] {
  if (!raw) return [];
  const set = new Set<number>();
  for (const part of raw.split(",")) {
    const n = Number.parseInt(part.trim(), 10);
    if (Number.isInteger(n) && n >= 1 && n <= 7) set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function formatPeriodDays(days: readonly number[]): string {
  const unique = Array.from(new Set(days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))).sort(
    (a, b) => a - b
  );
  return unique.join(",");
}

export function formatShortHumanDate(dateIso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return dateIso;
  const d = new Date(dateIso + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return dateIso;
  const wd = WEEKDAY_LABELS[isoWeekday(dateIso) - 1]?.short ?? "";
  const mo = MONTH_SHORT[d.getUTCMonth()] ?? "";
  return `${wd}, ${mo} ${d.getUTCDate()}`;
}

export function formatPeriodSummary(
  spec: string | null | undefined,
  nextDue?: string | null,
  periodDaysRaw?: string | null
): string {
  const parsed = parsePeriodSpec(spec);
  if (!parsed) return "Does not repeat";
  const { count, unit } = parsed;
  const days = unit === "w" ? parsePeriodDays(periodDaysRaw) : [];
  const anchor = nextDue && /^\d{4}-\d{2}-\d{2}$/.test(nextDue) ? nextDue : todayIso();

  if (unit === "d") {
    return count === 1 ? "Daily" : `Every ${count} days`;
  }
  if (unit === "w") {
    const base = count === 1 ? "Weekly" : `Every ${count} weeks`;
    if (days.length === 1) {
      const full = WEEKDAY_LABELS[days[0] - 1]?.full ?? "";
      return `${base} on ${full}`;
    }
    if (days.length > 1) {
      const list = days.map((d) => WEEKDAY_LABELS[d - 1]?.short ?? "").join(", ");
      return `${base} on ${list}`;
    }
    const wd = WEEKDAY_LABELS[isoWeekday(anchor) - 1]?.full ?? "";
    return wd ? `${base} on ${wd}` : base;
  }
  if (unit === "m") {
    const dayNum = new Date(anchor + "T00:00:00Z").getUTCDate();
    const base = count === 1 ? "Monthly" : `Every ${count} months`;
    return Number.isFinite(dayNum) ? `${base} on day ${dayNum}` : base;
  }
  const d = new Date(anchor + "T00:00:00Z");
  const base = count === 1 ? "Annually" : `Every ${count} years`;
  if (!Number.isNaN(d.getTime())) {
    return `${base} on ${MONTH_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
  }
  return base;
}

export interface PeriodHistoryEntry {
  due: string;
  completed_at: string;
}

const DAY_MS = 86_400_000;

export function nextPeriodicDueDate(
  period: string,
  currentNextDue: string | null | undefined,
  today: string = todayIso(),
  periodDaysRaw?: string | null
): string {
  const parsed = parsePeriodSpec(period);
  const cur = (currentNextDue || "").trim();
  const base = cur && /^\d{4}-\d{2}-\d{2}$/.test(cur) && cur > today ? cur : today;

  if (parsed && parsed.unit === "w") {
    const days = parsePeriodDays(periodDaysRaw);
    if (days.length > 0) {
      const baseWd = isoWeekday(base);
      const laterSameWeek = days.find((d) => d > baseWd);
      if (laterSameWeek !== undefined) {
        return addDaysIso(laterSameWeek - baseWd, base);
      }
      const mondayOfBaseWeek = addDaysIso(-(baseWd - 1), base);
      const targetMonday = addDaysIso(parsed.count * 7, mondayOfBaseWeek);
      return addDaysIso(days[0] - 1, targetMonday);
    }
  }
  return addPeriodIso(period, base, 1);
}

/**
 * Compute the start/due date of the next cycle after completing the current one.
 * Advances strictly past `max(currentNextDue, completedOn)` while preserving the
 * cadence anchor (weekday set / week-stride for weekly specs, day-of-month for
 * monthly/yearly specs) so late completions do not cause schedule drift.
 */
export function upcomingPeriodicDueDate(
  period: string | null | undefined,
  currentNextDue: string | null | undefined,
  completedOn: string | null | undefined,
  periodDaysRaw?: string | null,
  today: string = todayIso()
): string {
  const parsed = parsePeriodSpec(period);
  const cur =
    currentNextDue && /^\d{4}-\d{2}-\d{2}$/.test(currentNextDue.trim())
      ? currentNextDue.trim()
      : "";
  const done =
    completedOn && /^\d{4}-\d{2}-\d{2}$/.test(completedOn.trim())
      ? completedOn.trim()
      : "";
  const anchor = cur || done || today;
  const threshold = cur && done ? (cur >= done ? cur : done) : cur || done || today;

  if (!parsed) {
    return addDaysIso(1, threshold);
  }

  if (parsed.unit === "w") {
    const days = parsePeriodDays(periodDaysRaw);
    if (days.length > 0) {
      const anchorWd = isoWeekday(anchor);
      const thresholdWd = isoWeekday(threshold);
      const anchorMonday = addDaysIso(-(anchorWd - 1), anchor);
      const thresholdMonday = addDaysIso(-(thresholdWd - 1), threshold);
      const anchorMs = Date.parse(anchorMonday + "T00:00:00Z");
      const thresholdMs = Date.parse(thresholdMonday + "T00:00:00Z");
      const weeksDiff = Math.floor((thresholdMs - anchorMs) / (7 * DAY_MS));
      let bucket = Math.max(0, Math.floor(weeksDiff / parsed.count));
      while (true) {
        const bucketMonday = addDaysIso(bucket * parsed.count * 7, anchorMonday);
        for (const wd of days) {
          const cand = addDaysIso(wd - 1, bucketMonday);
          if (cand > threshold) return cand;
        }
        bucket += 1;
      }
    }
  }

  const spec = `${parsed.count}${parsed.unit}`;
  let k = 1;
  while (true) {
    const cand = addPeriodIso(spec, anchor, k);
    if (cand > threshold) return cand;
    k += 1;
  }
}

export function previousPeriodicDueDate(
  period: string | null | undefined,
  currentDue: string,
  periodDaysRaw?: string | null
): string {
  const parsed = parsePeriodSpec(period);
  if (!parsed || !/^\d{4}-\d{2}-\d{2}$/.test(currentDue)) {
    return addDaysIso(-1, currentDue);
  }
  if (parsed.unit === "w") {
    const days = parsePeriodDays(periodDaysRaw);
    if (days.length > 0) {
      const wd = isoWeekday(currentDue);
      const earlier = days.filter((d) => d < wd);
      if (earlier.length > 0) {
        return addDaysIso(-(wd - earlier[earlier.length - 1]), currentDue);
      }
      const curMonday = addDaysIso(-(wd - 1), currentDue);
      const prevMonday = addDaysIso(-parsed.count * 7, curMonday);
      return addDaysIso(days[days.length - 1] - 1, prevMonday);
    }
  }
  return addPeriodIso(`${parsed.count}${parsed.unit}`, currentDue, -1);
}

export interface PeriodicScheduleDates {
  /** Latest scheduled occurrence <= today. */
  current: string;
  /** Earliest scheduled occurrence > today. */
  next: string;
  /** Earliest scheduled occurrence > next (leeway cutoff for `next`). */
  following: string;
  /** Occurrence immediately preceding `current`. */
  currentSince: string;
  /** Occurrence immediately preceding `next` (== `current`). */
  nextSince: string;
}

/**
 * Purely compute `(current <= today, next > today, following > next)` for a periodic schedule
 * from `(period, periodDays, anchor)` without any mutable cursor.
 */
export function computePeriodicSchedule(
  period: string | null | undefined,
  periodDaysRaw?: string | null,
  anchorRaw?: string | null,
  today: string = todayIso()
): PeriodicScheduleDates | null {
  const parsed = parsePeriodSpec(period);
  if (!parsed) return null;
  const { count, unit } = parsed;
  const cleanAnchor = (anchorRaw || "").trim().slice(0, 10);
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(cleanAnchor) ? cleanAnchor : today;

  let current = today;
  let next = addDaysIso(1, today);
  let following = addDaysIso(2, today);

  if (unit === "d") {
    const diffDays = Math.round(
      (Date.parse(today + "T00:00:00Z") - Date.parse(anchor + "T00:00:00Z")) / DAY_MS
    );
    const k = Math.floor(diffDays / count);
    current = addDaysIso(k * count, anchor);
    next = addDaysIso((k + 1) * count, anchor);
    following = addDaysIso((k + 2) * count, anchor);
  } else if (unit === "w") {
    const parsedDays = parsePeriodDays(periodDaysRaw);
    const days = parsedDays.length > 0 ? parsedDays : [isoWeekday(anchor)];
    const anchorMonday = addDaysIso(-(isoWeekday(anchor) - 1), anchor);
    const todayMonday = addDaysIso(-(isoWeekday(today) - 1), today);
    const weeksDiff = Math.floor(
      Math.round(
        (Date.parse(todayMonday + "T00:00:00Z") - Date.parse(anchorMonday + "T00:00:00Z")) / DAY_MS
      ) / 7
    );
    const b0 = Math.floor(weeksDiff / count);
    const cands: string[] = [];
    for (const b of [b0 - 1, b0, b0 + 1, b0 + 2]) {
      const bucketMonday = addDaysIso(b * count * 7, anchorMonday);
      for (const wd of days) {
        cands.push(addDaysIso(wd - 1, bucketMonday));
      }
    }
    cands.sort();
    const past = cands.filter((d) => d <= today);
    const future = cands.filter((d) => d > today);
    current = past[past.length - 1] ?? today;
    next = future[0] ?? addDaysIso(7 * count, current);
    following = future[1] ?? addDaysIso(7 * count, next);
  } else {
    const step = unit === "m" ? count : count * 12;
    const anchorDate = new Date(anchor + "T00:00:00Z");
    const todayDate = new Date(today + "T00:00:00Z");
    const monthsDiff =
      (todayDate.getUTCFullYear() - anchorDate.getUTCFullYear()) * 12 +
      (todayDate.getUTCMonth() - anchorDate.getUTCMonth());
    const k0 = Math.floor(monthsDiff / step);
    const spec = `${count}${unit}`;
    const cands: string[] = [];
    for (const k of [k0 - 1, k0, k0 + 1, k0 + 2, k0 + 3]) {
      cands.push(addPeriodIso(spec, anchor, k));
    }
    cands.sort();
    const past = cands.filter((d) => d <= today);
    const future = cands.filter((d) => d > today);
    current = past[past.length - 1] ?? today;
    next = future[0] ?? addPeriodIso(spec, current, 1);
    following = future[1] ?? addPeriodIso(spec, next, 1);
  }

  const currentSince = previousPeriodicDueDate(`${count}${unit}`, current, periodDaysRaw);
  return {
    current,
    next,
    following,
    currentSince,
    nextSince: current,
  };
}

export interface TaskFieldsInput {
  status: IssueStatus;
  frozen: boolean;
  leewayUntil: string | null;
  leewaySince: string | null;
  period: string | null;
  periodDays: string | null;
  periodAnchor: string | null;
  hasAssignee?: boolean;
  metadata?: ItemMetadata;
}

export function isClosedStatus(status: IssueStatus): boolean {
  return status === "done" || status === "rejected";
}

export function isFrozenTask(task: Pick<TaskFieldsInput, "frozen">): boolean {
  return Boolean(task.frozen);
}

export function isLeewayRipenedTask(
  task: Pick<TaskFieldsInput, "status" | "leewayUntil">,
  today: string = todayIso()
): boolean {
  return Boolean(task.leewayUntil && task.leewayUntil <= today && !isClosedStatus(task.status));
}

export function isPeriodicTask(task: Pick<TaskFieldsInput, "period">): boolean {
  return Boolean(parsePeriodSpec(task.period));
}

export interface DerivedNodeState {
  done: boolean;
  rejected: boolean;
  ready: boolean;
  inProgress: boolean;
  reviewNeeded: boolean;
  qaNeeded: boolean;
  periodic: boolean;
  frozen: boolean;
  /** Project with >=1 child, zero pending items, and not all frozen. */
  settled: boolean;
  /** Defined only when a Project derives frozen from children (string = earliest until, null = indefinite). */
  derivedLeewayUntil?: string | null;
  derivedLeewaySince?: string;
}

export interface RollupNodeInput extends TaskFieldsInput {
  id: string;
  nodeKind: ItemKind;
  archivedAt: string | null;
}

/**
 * Bottom-up Project state derivation:
 * - A Project with >=1 non-archived child where every child is non-pending:
 *   - if all children are frozen -> Project appears frozen
 *   - otherwise (at least one done/ready/in-progress/periodic/settled, zero pending) -> Project appears settled
 */
export function computeDerivedNodeStates(
  nodesById: ReadonlyMap<string, RollupNodeInput>,
  childrenByParentId: ReadonlyMap<string, readonly RollupNodeInput[]>,
  _today: string = todayIso()
): Map<string, DerivedNodeState> {
  const memo = new Map<string, DerivedNodeState>();
  const visiting = new Set<string>();

  const evalNode = (id: string): DerivedNodeState => {
    const cached = memo.get(id);
    if (cached) return cached;
    const node = nodesById.get(id);
    if (!node || visiting.has(id)) {
      return {
        done: false,
        rejected: false,
        ready: false,
        inProgress: false,
        reviewNeeded: false,
        qaNeeded: false,
        periodic: false,
        frozen: false,
        settled: false,
      };
    }
    visiting.add(id);

    const ownDone = node.status === "done";
    const ownRejected = node.status === "rejected";
    const ownClosed = ownDone || ownRejected;
    const ownInProgress = !ownClosed && node.status === "in-progress";
    const ownReviewNeeded = !ownClosed && !ownInProgress && node.status === "review-needed";
    const ownQaNeeded =
      !ownClosed && !ownInProgress && !ownReviewNeeded && node.status === "qa-needed";
    const ownReady =
      !ownClosed &&
      !ownInProgress &&
      !ownReviewNeeded &&
      !ownQaNeeded &&
      node.status === "ready";
    const ownPeriodic = !ownClosed && isPeriodicTask(node);
    const ownFrozen = !ownClosed && isFrozenTask(node);

    let result: DerivedNodeState = {
      done: ownDone,
      rejected: ownRejected,
      ready: ownReady,
      inProgress: ownInProgress,
      reviewNeeded: ownReviewNeeded,
      qaNeeded: ownQaNeeded,
      periodic: ownPeriodic,
      frozen: ownFrozen,
      settled: false,
    };

    if (node.nodeKind === "folder" && !ownDone && !ownFrozen && !ownPeriodic) {
      const kids = (childrenByParentId.get(id) || []).filter((k) => !k.archivedAt);
      if (kids.length > 0) {
        const kidResults = kids.map((k) => ({ node: k, state: evalNode(k.id) }));
        const allHandled = kidResults.every(
          (kr) =>
            kr.state.done ||
            kr.state.rejected ||
            kr.state.ready ||
            kr.state.inProgress ||
            kr.state.reviewNeeded ||
            kr.state.qaNeeded ||
            kr.state.frozen ||
            kr.state.settled
        );
        const allFrozen = kidResults.every(
          (kr) =>
            kr.state.frozen &&
            !kr.state.done &&
            !kr.state.rejected &&
            !kr.state.ready &&
            !kr.state.inProgress &&
            !kr.state.reviewNeeded &&
            !kr.state.qaNeeded &&
            !kr.state.settled
        );

        const frozen = allFrozen;
        const settled = !frozen && allHandled && !allFrozen;

        if (frozen) {
          let earliestUntil: string | null = null;
          let earliestSince: string | undefined;
          for (const kr of kidResults) {
            const childUntil =
              kr.node.leewayUntil ??
              (kr.state.derivedLeewayUntil !== undefined ? kr.state.derivedLeewayUntil : null);
            const childSince =
              kr.node.leewaySince ?? kr.state.derivedLeewaySince;
            if (childUntil) {
              if (earliestUntil === null || childUntil < earliestUntil) {
                earliestUntil = childUntil;
                earliestSince = childSince;
              }
            }
          }
          result = {
            done: false,
            rejected: false,
            ready: false,
            inProgress: false,
            reviewNeeded: false,
            qaNeeded: false,
            periodic: false,
            frozen: true,
            settled: false,
            derivedLeewayUntil: earliestUntil,
            derivedLeewaySince: earliestSince,
          };
        } else {
          result = {
            done: false,
            rejected: false,
            ready: false,
            inProgress: false,
            reviewNeeded: false,
            qaNeeded: false,
            periodic: false,
            frozen: false,
            settled,
          };
        }
      }
    }

    visiting.delete(id);
    memo.set(id, result);
    return result;
  };

  for (const id of nodesById.keys()) {
    evalNode(id);
  }
  return memo;
}

export const DEFAULT_IMPORTANCE = 1.0;
export const UNRATED_QUEUE_IMPORTANCE = DEFAULT_IMPORTANCE;
export const LOG_SLIDER_MIN = 0.1;
export const LOG_SLIDER_MAX = 10.0;
export const MIN_IMPORTANCE = 0.0001;
export const MAX_IMPORTANCE = 1000.0;

/**
 * Normalize an importance value: `null`, `undefined`, non-finite, or `<= 0` means unset (`null`);
 * positive values clamp to `[MIN_IMPORTANCE, MAX_IMPORTANCE]` rounded to 4 decimal places.
 */
export function normalizeImportance(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.min(MAX_IMPORTANCE, Math.max(MIN_IMPORTANCE, Math.round(value * 10_000) / 10_000));
}

export function clampImportance(value: number | null | undefined): number {
  return normalizeImportance(value) ?? 0;
}

/**
 * Map a positive importance value onto the symmetric log10 slider `[0, 1]`
 * where `0.10 -> 0.0`, `1.00 -> 0.5`, and `10.0 -> 1.0`.
 */
export function importanceToLogSliderPos(value: number): number {
  const clamped = Math.max(LOG_SLIDER_MIN, Math.min(LOG_SLIDER_MAX, value));
  return Math.max(0, Math.min(1, (Math.log10(clamped) + 1) / 2));
}

/**
 * Map a normalized log10 slider position `t ∈ [0, 1]` back to an importance value in `[0.10, 10.0]`:
 * - Snaps magnetically to `1.0` within `±snapCenterRadius` of `0.5` (default `0.04`).
 * - Rounds to 2 decimals below `1.0` and 1 decimal at/above `1.0`.
 */
export function logSliderPosToImportance(
  t: number,
  opts?: { snapCenterRadius?: number }
): number {
  const clampedT = Math.max(0, Math.min(1, t));
  const snapRadius = opts?.snapCenterRadius ?? 0.04;
  if (snapRadius > 0 && Math.abs(clampedT - 0.5) <= snapRadius) {
    return DEFAULT_IMPORTANCE;
  }
  const raw = Math.pow(10, 2 * clampedT - 1);
  if (raw < 1) {
    return Math.max(LOG_SLIDER_MIN, Math.round(raw * 100) / 100);
  }
  return Math.min(LOG_SLIDER_MAX, Math.round(raw * 10) / 10);
}

/** Discrete log-spaced stops for keyboard arrow stepping (never trapped by snap or rounding). */
export const IMPORTANCE_KEYBOARD_STEPS: readonly number[] = [
  0.1, 0.12, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.75, 0.9, 1.0, 1.2, 1.5, 2.0, 2.5, 3.0, 4.0,
  5.0, 6.0, 7.5, 9.0, 10.0,
];

export function stepImportanceKeyboard(
  current: number | null,
  direction: 1 | -1
): number | null {
  const cur = normalizeImportance(current);
  if (direction > 0) {
    if (cur === null) return IMPORTANCE_KEYBOARD_STEPS[0];
    for (const stop of IMPORTANCE_KEYBOARD_STEPS) {
      if (stop > cur + 1e-6) return stop;
    }
    return IMPORTANCE_KEYBOARD_STEPS[IMPORTANCE_KEYBOARD_STEPS.length - 1];
  }
  if (cur === null) return null;
  for (let i = IMPORTANCE_KEYBOARD_STEPS.length - 1; i >= 0; i--) {
    if (IMPORTANCE_KEYBOARD_STEPS[i] < cur - 1e-6) return IMPORTANCE_KEYBOARD_STEPS[i];
  }
  return null;
}

export interface NodePrismInput {
  id: string;
  importance: number | null;
  leewayUntil: string | null;
  leewaySince: string | null;
  isPeriodicSelf?: boolean;
  isArchivedSelf?: boolean;
  metadata?: Record<string, unknown>;
}

export interface NodePrismState {
  /** Stored local importance multiplier on the node itself (`null` if unset). */
  localImportance: number | null;
  /** Unclamped product of explicit importance values on all ancestors (`1.0` when no ancestor is rated). */
  parentMultiplier: number;
  /** Effective multiplied importance: `null` if neither self nor any ancestor is rated; else clamped `(local ?? 1) × parentMultiplier`. */
  effectiveImportance: number | null;
  /** True iff at least one ancestor has explicit `importance !== null`. */
  hasRatedAncestor: boolean;
  /** Ancestor IDs (from root-most down) that have explicit `importance !== null`. */
  ratedAncestorIds: string[];
  /** True iff `localImportance === null` and `hasRatedAncestor` (inherits from parent prism). */
  isInheritedImportance: boolean;
  /** Own `leewayUntil` if set, otherwise nearest ancestor's `leewayUntil` (or `""` if none / `"leeway-override": "none"`). */
  effectiveLeewayUntil: string;
  /** Paired `leewaySince` matching `effectiveLeewayUntil`. */
  effectiveLeewaySince: string;
  /** Nearest ancestor ID providing inherited leeway, or `null` if own/none/overridden. */
  inheritedLeewayAncestorId: string | null;
}

export const EMPTY_NODE_PRISM: NodePrismState = {
  localImportance: null,
  parentMultiplier: DEFAULT_IMPORTANCE,
  effectiveImportance: null,
  hasRatedAncestor: false,
  ratedAncestorIds: [],
  isInheritedImportance: false,
  effectiveLeewayUntil: "",
  effectiveLeewaySince: "",
  inheritedLeewayAncestorId: null,
};

export function computeEffectiveImportance(
  localImportance: number | null,
  parentMultiplier: number,
  hasRatedAncestor: boolean
): number | null {
  const local = normalizeImportance(localImportance);
  if (local === null && !hasRatedAncestor) return null;
  const mult = Number.isFinite(parentMultiplier) && parentMultiplier > 0 ? parentMultiplier : 1;
  return normalizeImportance((local ?? DEFAULT_IMPORTANCE) * mult);
}

export function solveLocalImportance(
  targetEffective: number | null,
  parentMultiplier: number
): number | null {
  const eff = normalizeImportance(targetEffective);
  if (eff === null) return null;
  const mult = Number.isFinite(parentMultiplier) && parentMultiplier > 0 ? parentMultiplier : 1;
  return normalizeImportance(eff / mult);
}

/**
 * Walk a tree from `rootIds` (e.g. `[TREE_ROOT_ID]`) and compute multiplicative prism
 * importance (carrying unclamped log10 products across levels and clamping only at output)
 * and inherited leeway (respecting explicit `"leeway-override": "none"`) for every reachable node.
 */
export function computeTreePrismMap<T extends NodePrismInput>(
  childrenByParent: ReadonlyMap<string, readonly T[]>,
  rootIds: readonly string[],
  importanceOverride?: { itemId: string; importance: number | null }
): Map<string, NodePrismState> {
  const result = new Map<string, NodePrismState>();
  const visited = new Set<string>();

  const walk = (
    parentId: string,
    ancLog10Sum: number,
    hasRatedAncestor: boolean,
    ratedAncestorIds: string[],
    ancLeewayUntil: string,
    ancLeewaySince: string,
    ancLeewayId: string | null
  ) => {
    const kids = childrenByParent.get(parentId) || [];
    for (const node of kids) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      if (node.isArchivedSelf) continue;

      const rawImp =
        importanceOverride && node.id === importanceOverride.itemId
          ? importanceOverride.importance
          : node.importance;
      const localImp = normalizeImportance(rawImp);
      const parentMultiplier = ancLog10Sum === 0 ? DEFAULT_IMPORTANCE : Math.pow(10, ancLog10Sum);
      const effectiveImportance =
        localImp === null && !hasRatedAncestor
          ? null
          : normalizeImportance(
              Math.pow(10, ancLog10Sum + (localImp !== null ? Math.log10(localImp) : 0))
            );

      const ownLeewayUntil = node.isPeriodicSelf ? "" : (node.leewayUntil || "").trim();
      const ownLeewaySince = node.isPeriodicSelf ? "" : (node.leewaySince || "").trim();
      const blocksLeewayInheritance =
        !ownLeewayUntil && String(node.metadata?.["leeway-override"] ?? "").trim() === "none";
      const effectiveLeewayUntil = ownLeewayUntil || (blocksLeewayInheritance ? "" : ancLeewayUntil);
      const effectiveLeewaySince = ownLeewayUntil
        ? ownLeewaySince
        : blocksLeewayInheritance
          ? ""
          : ancLeewaySince;
      const inheritedLeewayAncestorId =
        !ownLeewayUntil && !blocksLeewayInheritance && ancLeewayUntil ? ancLeewayId : null;

      result.set(node.id, {
        localImportance: localImp,
        parentMultiplier,
        effectiveImportance,
        hasRatedAncestor,
        ratedAncestorIds,
        isInheritedImportance: localImp === null && hasRatedAncestor,
        effectiveLeewayUntil,
        effectiveLeewaySince,
        inheritedLeewayAncestorId,
      });

      const nextLog10Sum = localImp !== null ? ancLog10Sum + Math.log10(localImp) : ancLog10Sum;
      const nextHasRated = hasRatedAncestor || localImp !== null;
      const nextRatedIds =
        localImp !== null ? [...ratedAncestorIds, node.id] : ratedAncestorIds;
      const nextLeewayUntil = effectiveLeewayUntil;
      const nextLeewaySince = effectiveLeewaySince;
      const nextLeewayId = ownLeewayUntil
        ? node.id
        : blocksLeewayInheritance
          ? null
          : ancLeewayId;

      walk(
        node.id,
        nextLog10Sum,
        nextHasRated,
        nextRatedIds,
        nextLeewayUntil,
        nextLeewaySince,
        nextLeewayId
      );
    }
  };

  for (const rootId of rootIds) {
    walk(rootId, 0, false, [], "", "", null);
  }
  return result;
}

export function clampTomatoes(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(999, Math.round(n));
}

export interface TomatoGridLayout {
  cols: number;
  rows: number;
  size: number;
  gap: number;
  compact: boolean;
}

/**
 * Compute optimal tomato grid packing to fill a narrow cell (`boxW × boxH`)
 * as count grows: 1 big tomato, 2 side-by-side, 3 in a row, 2×2, 3×2, 4×2,
 * up to 3 rows, switching to a compact `icon × N` counter above 18.
 */
export function computeTomatoGrid(
  count: number,
  boxW: number = 58,
  boxH: number = 28
): TomatoGridLayout {
  const n = clampTomatoes(count);
  if (n <= 0) return { cols: 0, rows: 0, size: 0, gap: 0, compact: false };
  if (n > 18) return { cols: 1, rows: 1, size: 15, gap: 3, compact: true };

  let bestCols = n;
  let bestRows = 1;
  let bestSize = 0;
  let bestGap = 2;

  for (let rows = 1; rows <= Math.min(3, n); rows++) {
    const cols = Math.ceil(n / rows);
    const gap = rows >= 3 || cols >= 5 ? 1 : 2;
    const maxW = (boxW - gap * (cols - 1)) / cols;
    const maxH = (boxH - gap * (rows - 1)) / rows;
    const size = Math.floor(Math.min(maxW, maxH));
    if (size <= 0) continue;
    // Prefer larger icons; on a tie (e.g. n=4: 4x1 vs 2x2), prefer a tighter grid (fewer cols)
    if (size > bestSize || (size === bestSize && cols < bestCols)) {
      bestSize = size;
      bestCols = cols;
      bestRows = rows;
      bestGap = gap;
    }
  }

  return {
    cols: bestCols,
    rows: bestRows,
    size: Math.max(7, Math.min(26, bestSize)),
    gap: bestGap,
    compact: false,
  };
}

export interface StatusRollupGridLayout {
  cols: number;
  rows: number;
  size: number;
  gap: number;
  compact: boolean;
}

/**
 * Adaptive packing for collapsed project child status indicators inside `boxW × boxH`:
 * 1. Fits on a single row at full badge size (20px) when space permits.
 * 2. Switches to 2 rows (up to 13px in a 28px row) when 1 row fills up.
 * 3. Progressively shrinks across 2..3 rows (down to 7px, like `computeTomatoGrid`)
 *    once 2 rows fill up, falling back to compact grouped counts only when even
 *    7px icons would overflow `boxW`.
 */
export function computeStatusRollupGrid(
  count: number,
  boxW: number,
  boxH: number = 28
): StatusRollupGridLayout {
  if (count <= 0 || boxW <= 0 || boxH <= 0) {
    return { cols: 0, rows: 0, size: 0, gap: 0, compact: false };
  }

  const singleGap = 3;
  const singleSize = Math.min(20, Math.floor(boxH));
  if (singleSize >= 14 && count * singleSize + (count - 1) * singleGap <= boxW) {
    return { cols: count, rows: 1, size: singleSize, gap: singleGap, compact: false };
  }

  const minSize = 7;
  const maxMultiRowSize = Math.min(13, Math.floor((boxH - 2) / 2));
  let bestCols = 0;
  let bestRows = 0;
  let bestSize = 0;
  let bestGap = 2;

  const minRows = count === 1 ? 1 : 2;
  const maxRows = Math.min(3, count);
  for (let rows = minRows; rows <= maxRows; rows++) {
    const cols = Math.ceil(count / rows);
    for (const gap of rows >= 3 ? [1] : [2, 1]) {
      const maxW = (boxW - gap * (cols - 1)) / cols;
      const maxH = (boxH - gap * (rows - 1)) / rows;
      const cap = rows === 1 ? singleSize : maxMultiRowSize;
      const size = Math.min(cap, Math.floor(Math.min(maxW, maxH)));
      if (size < minSize) continue;
      if (
        size > bestSize ||
        (size === bestSize && rows < bestRows) ||
        (size === bestSize && rows === bestRows && gap > bestGap)
      ) {
        bestCols = cols;
        bestRows = rows;
        bestSize = size;
        bestGap = gap;
      }
    }
  }

  if (bestSize >= minSize) {
    return {
      cols: bestCols,
      rows: bestRows,
      size: bestSize,
      gap: bestGap,
      compact: false,
    };
  }

  return { cols: 0, rows: 1, size: 13, gap: 3, compact: true };
}

/**
 * Adaptive importance formatting (`0vxfl5h8`):
 * - `null` / `<= 0` -> `""`
 * - `< 1` -> 2 decimals (`0.35`, `0.10`)
 * - `>= 1` -> 1 decimal (`1.0`, `2.5`, `10.0`)
 */
export function formatImportance(value: number | null | undefined): string {
  const norm = normalizeImportance(value);
  if (norm === null) return "";
  return norm < 1 ? norm.toFixed(2) : norm.toFixed(1);
}

/**
 * Precise adaptive formatting for Priority Queue cards & scrub pills:
 * - `< 1` -> 2 decimals (`0.35`, `0.50`)
 * - `>= 1` -> 1 decimal when clean (`1.0`, `2.5`), 2 decimals when fine-nudged (`2.55`)
 */
export function formatImportancePrecise(value: number | null | undefined): string {
  const norm = normalizeImportance(value);
  if (norm === null) return DEFAULT_IMPORTANCE.toFixed(1);
  if (norm < 1) return norm.toFixed(2);
  const tenths = Math.round(norm * 10) / 10;
  return Math.abs(norm - tenths) > 0.0049 ? norm.toFixed(2) : tenths.toFixed(1);
}

/**
 * Incremental log-space sample spreader (`k9j2rquw`):
 * Moves rated importances a fractional `step` (default 0.25) toward evenly spaced
 * log10 quantiles in `[minVal, maxVal]` (default `0.15 .. 6.8`, symmetric around `1.0`).
 * Preserves rank order, separates ties strictly on the first click, and leaves headroom
 * at both ends of `[0.10, 10.0]`.
 */
export function spreadImportancesIncremental(
  entries: readonly { id: string; value: number }[],
  opts?: { step?: number; minVal?: number; maxVal?: number }
): Map<string, number> {
  const out = new Map<string, number>();
  if (entries.length === 0) return out;
  if (entries.length === 1) {
    const only = normalizeImportance(entries[0].value);
    if (only !== null) out.set(entries[0].id, only);
    return out;
  }

  const step = Math.max(0.05, Math.min(1, opts?.step ?? 0.25));
  const logMin = Math.log10(opts?.minVal ?? 0.15);
  const logMax = Math.log10(opts?.maxVal ?? 6.8);

  const indexed = entries.map((e, origIdx) => ({
    id: e.id,
    value: Math.max(MIN_IMPORTANCE, e.value),
    origIdx,
  }));
  indexed.sort((a, b) => a.value - b.value || a.origIdx - b.origIdx);

  const n = indexed.length;
  for (let i = 0; i < n; i++) {
    const curLog = Math.log10(indexed[i].value);
    const targetLog = logMin + (i / (n - 1)) * (logMax - logMin);
    const blendedLog = (1 - step) * curLog + step * targetLog;
    const raw = Math.pow(10, blendedLog);
    const rounded = normalizeImportance(raw) ?? DEFAULT_IMPORTANCE;
    out.set(indexed[i].id, rounded);
  }
  return out;
}

/**
 * Softmax-rescale a list of positive importances so their sum equals `targetSum`
 * (default 10.0), preserving ordering while deflating importance creep.
 */
export function softmaxRescaleImportances(
  entries: readonly { id: string; value: number }[],
  targetSum: number = 10.0,
  temperature: number = 2.5
): Map<string, number> {
  const out = new Map<string, number>();
  if (entries.length === 0) return out;

  const maxVal = Math.max(...entries.map((e) => e.value));
  const weights = entries.map((e) => Math.exp((e.value - maxVal) / temperature));
  const weightSum = weights.reduce((acc, w) => acc + w, 0) || 1;

  const rounded = entries.map((e, i) => {
    const raw = (weights[i] / weightSum) * targetSum;
    return {
      id: e.id,
      raw,
      val: Math.max(0.1, Math.min(10, Math.round(raw * 10) / 10)),
    };
  });

  const roundedSum = Math.round(rounded.reduce((acc, r) => acc + r.val, 0) * 10) / 10;
  const residual = Math.round((targetSum - roundedSum) * 10) / 10;
  if (residual !== 0 && rounded.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < rounded.length; i++) {
      if (rounded[i].raw > rounded[bestIdx].raw) bestIdx = i;
    }
    const candidate = Math.round((rounded[bestIdx].val + residual) * 10) / 10;
    if (candidate >= 0.1 && candidate <= 10) {
      rounded[bestIdx].val = candidate;
    }
  }

  for (const r of rounded) {
    out.set(r.id, r.val);
  }
  return out;
}

export type PhaseScale = "relative" | "1w" | "2w" | "1m" | "3m" | "1y";

export const PHASE_SCALE_OPTIONS: readonly { value: PhaseScale; label: string; days: number | null }[] = [
  { value: "relative", label: "%", days: null },
  { value: "1w", label: "1w", days: 7 },
  { value: "2w", label: "2w", days: 14 },
  { value: "1m", label: "1m", days: 30 },
  { value: "3m", label: "3m", days: 90 },
  { value: "1y", label: "1y", days: 365 },
];

export type PriorityHorizon = "today" | "3d" | "1w" | "2w" | "1m" | "3m" | "1y";

export const PRIORITY_HORIZON_OPTIONS: readonly {
  value: PriorityHorizon;
  label: string;
  days: number;
}[] = [
  { value: "today", label: "Today", days: 0 },
  { value: "3d", label: "3d", days: 3 },
  { value: "1w", label: "1w", days: 7 },
  { value: "2w", label: "2w", days: 14 },
  { value: "1m", label: "1m", days: 30 },
  { value: "3m", label: "3m", days: 90 },
  { value: "1y", label: "1y", days: 365 },
];

export function horizonDays(horizon: PriorityHorizon): number {
  return PRIORITY_HORIZON_OPTIONS.find((o) => o.value === horizon)?.days ?? 14;
}

/** Positive day span used for 2D Priority diagram X-axis and formula period scaling. */
export function horizonSpanDays(horizon: PriorityHorizon): number {
  const days = horizonDays(horizon);
  return days > 0 ? days : 7;
}

export function horizonLabel(horizon: PriorityHorizon): string {
  return PRIORITY_HORIZON_OPTIONS.find((o) => o.value === horizon)?.label ?? horizon;
}

export function horizonCutoffIso(horizon: PriorityHorizon, today: string = todayIso()): string {
  const days = horizonDays(horizon);
  return days > 0 ? addDaysIso(days, today) : today;
}

export interface PeriodPhaseInfo {
  kind: "periodic" | "due";
  /** Fill fraction 0..1 for the cell. */
  fill: number | null;
  overflow: boolean;
  ripened: boolean;
  label: string;
  tooltip: string;
}

function formatRemainingDays(daysLeft: number): string {
  if (daysLeft <= 0) return "now";
  if (daysLeft <= 14) return `${daysLeft}d`;
  if (daysLeft <= 49) return `${Math.round(daysLeft / 7)}w`;
  return `${Math.max(1, Math.round(daysLeft / 30))}m`;
}

export function computePeriodPhase(
  task: TaskFieldsInput,
  scale: PriorityHorizon | PhaseScale = "2w",
  createdAt?: string,
  today: string = todayIso()
): PeriodPhaseInfo | null {
  if (isClosedStatus(task.status)) return null;

  const horizonOpt = PRIORITY_HORIZON_OPTIONS.find((o) => o.value === scale);
  const scaleDays =
    horizonOpt !== undefined
      ? horizonOpt.days
      : (PHASE_SCALE_OPTIONS.find((o) => o.value === scale)?.days ?? null);

  const evalTimed = (
    kind: "periodic" | "due",
    until: string,
    sinceIso: string | null | undefined,
    ripened: boolean,
    periodSpec?: string
  ): PeriodPhaseInfo => {
    const kindLabel =
      kind === "periodic"
        ? formatPeriodSummary(periodSpec, until, task.periodDays)
        : "Leeway";
    const endMs = Date.parse(until + "T00:00:00Z");
    const todayMs = Date.parse(today + "T00:00:00Z");
    if (Number.isNaN(endMs) || Number.isNaN(todayMs)) {
      return {
        kind,
        fill: ripened ? 1 : 0.5,
        overflow: false,
        ripened,
        label: until,
        tooltip: `${kindLabel} ${until}`,
      };
    }

    let startIso = sinceIso && /^\d{4}-\d{2}-\d{2}$/.test(sinceIso) ? sinceIso : "";
    if (!startIso || startIso >= until) {
      if (kind === "periodic" && periodSpec) {
        startIso = addPeriodIso(periodSpec, until, -1);
      } else {
        const createdIso = createdAt ? createdAt.slice(0, 10) : "";
        if (createdIso && /^\d{4}-\d{2}-\d{2}$/.test(createdIso) && createdIso < until) {
          startIso = createdIso;
        } else {
          startIso = addDaysIso(-14, until);
        }
      }
    }
    const startMs = Date.parse(startIso + "T00:00:00Z");
    const spanMs = Math.max(DAY_MS, endMs - startMs);
    const elapsedMs = Math.max(0, todayMs - startMs);
    const elapsedFrac = ripened ? 1 : Math.min(1, Math.max(0, elapsedMs / spanMs));
    const daysLeft = Math.max(0, Math.ceil((endMs - todayMs) / DAY_MS));
    const pct = Math.round(elapsedFrac * 100);

    let fill: number;
    let overflow = false;
    if (ripened) {
      fill = 1;
    } else if (scaleDays === null) {
      fill = elapsedFrac;
    } else if (scaleDays === 0) {
      overflow = daysLeft > 0;
      fill = daysLeft > 0 ? 1 : 0;
    } else {
      const ratio = daysLeft / scaleDays;
      overflow = ratio > 1;
      fill = Math.min(1, Math.max(0, ratio));
    }

    const baseTooltip = ripened
      ? kind === "periodic"
        ? `${kindLabel} · next spawn ${until}`
        : `${kindLabel} ended ${until}`
      : kind === "periodic"
        ? `${kindLabel} · next spawn ${until} (${daysLeft}d left)`
        : `${kindLabel} until ${until} (${daysLeft}d left, ${pct}% of span)`;

    return {
      kind,
      fill,
      overflow,
      ripened,
      label: ripened ? "now" : formatRemainingDays(daysLeft),
      tooltip: baseTooltip,
    };
  };

  if (isPeriodicTask(task)) {
    const periodSpec = normalizePeriodSpec(task.period);
    const anchor = task.periodAnchor || (createdAt ? createdAt.slice(0, 10) : today);
    const sched = computePeriodicSchedule(periodSpec, task.periodDays, anchor, today);
    if (sched) {
      return evalTimed("periodic", sched.next, sched.current, false, periodSpec);
    }
    return {
      kind: "periodic",
      fill: 1,
      overflow: false,
      ripened: true,
      label: "now",
      tooltip: `${formatPeriodSummary(periodSpec, "", task.periodDays)} · ready to spawn`,
    };
  }

  if (task.leewayUntil) {
    return evalTimed("due", task.leewayUntil, task.leewaySince, isLeewayRipenedTask(task, today));
  }

  return null;
}

export function isReviewEligibleIgnoringImportance(
  node: {
    nodeKind: ItemKind;
    status: IssueStatus;
    metadata: Record<string, unknown>;
    /** True for a Periodic Folder with no template children (it spawns itself as a task). */
    isBarePeriodicHost?: boolean;
  },
  hasTimedFreeze: boolean
): boolean {
  return (
    (node.nodeKind !== "folder" || Boolean(node.isBarePeriodicHost)) &&
    !isClosedStatus(node.status) &&
    String(node.metadata["skip-review"]) !== "true" &&
    !hasTimedFreeze
  );
}

export function isReviewableNode(
  node: {
    nodeKind: ItemKind;
    status: IssueStatus;
    importance: number | null;
    /** Inherited importance from an enclosing rated ancestor or Periodic host. */
    inheritedImportance?: number | null;
    metadata: Record<string, unknown>;
    isBarePeriodicHost?: boolean;
  },
  hasTimedFreeze: boolean
): boolean {
  const ownImp = normalizeImportance(node.importance);
  const inhImp = normalizeImportance(node.inheritedImportance);
  return (
    isReviewEligibleIgnoringImportance(node, hasTimedFreeze) &&
    ownImp === null &&
    inhImp === null
  );
}

export interface DepRowNode {
  id: string;
  parentId: string;
  isArchivedSelf: boolean;
  isPrivateSelf: boolean;
}

export interface ResolvedDepRowTarget {
  rowId: string;
  viaCollapsed: boolean;
}

/**
 * Resolve which rendered tree row should anchor a dependency arrow for `targetId`.
 * - Returns `null` if `targetId` or any ancestor is archived or hidden by `hidePrivate`.
 * - Returns `{ rowId: targetId, viaCollapsed: false }` when `targetId` itself is rendered.
 * - Falls back to the nearest rendered ancestor (`viaCollapsed: true`) only when that
 *   ancestor is collapsed, so archived/hidden/unmounted items never point to a parent folder.
 */
export function resolveDependencyRowTarget(
  targetId: string,
  opts: {
    getNode: (id: string) => DepRowNode | undefined;
    visibleRowIds: ReadonlySet<string>;
    collapsedIds: ReadonlySet<string>;
    hidePrivate: boolean;
  }
): ResolvedDepRowTarget | null {
  const { getNode, visibleRowIds, collapsedIds, hidePrivate } = opts;

  const chain: DepRowNode[] = [];
  const seen = new Set<string>();
  let curId: string | undefined = targetId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const node = getNode(curId);
    if (!node) break;
    if (node.isArchivedSelf) return null;
    if (hidePrivate && node.isPrivateSelf) return null;
    chain.push(node);
    curId = node.parentId;
  }

  if (chain.length === 0) return null;

  if (visibleRowIds.has(targetId)) {
    return { rowId: targetId, viaCollapsed: false };
  }

  for (let i = 1; i < chain.length; i++) {
    const anc = chain[i];
    if (visibleRowIds.has(anc.id)) {
      return collapsedIds.has(anc.id) ? { rowId: anc.id, viaCollapsed: true } : null;
    }
  }

  return null;
}
