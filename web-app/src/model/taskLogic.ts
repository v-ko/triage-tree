/**
 * Pure domain helpers for TaskItem metadata, durations, phase scales,
 * float importance + softmax rescaling, container rollup, and reviewability.
 */

export type ItemMetadata = Record<string, string>;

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

export type IssueStatus = "" | "ready" | "in-progress" | "done" | "rejected";

export function getIssueStatus(meta: ItemMetadata | undefined): IssueStatus {
  const s = meta?.status;
  if (s === "ready" || s === "in-progress" || s === "done" || s === "rejected") {
    return s;
  }
  return "";
}

export function isReadyMeta(meta: ItemMetadata | undefined): boolean {
  return meta?.status === "ready";
}

export function isInProgressMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  if (isClosedMeta(meta)) return false;
  return meta.status === "in-progress" || Boolean(meta.assignee);
}

export function isRejectedMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.status === "rejected";
}

export function isClosedMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.status === "done" || meta.status === "rejected";
}

export const SELF_ASSIGNEE_URI = "user:me";

export function isSelfAssigneeUri(uri: string | undefined): boolean {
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

export function parsePeriodSpec(raw: string | undefined): PeriodSpec | null {
  const clean = (raw || "").trim().toLowerCase();
  const m = clean.match(/^(\d+)\s*([dwmy])$/);
  if (!m) return null;
  const count = Number.parseInt(m[1], 10);
  if (!Number.isFinite(count) || count <= 0 || count > 999) return null;
  return { count, unit: m[2] as PeriodSpec["unit"] };
}

export function normalizePeriodSpec(raw: string | undefined): string {
  const parsed = parsePeriodSpec(raw);
  return parsed ? `${parsed.count}${parsed.unit}` : "";
}

export function addPeriodIso(
  spec: string,
  baseIso: string = todayIso(),
  direction: 1 | -1 = 1
): string {
  const parsed = parsePeriodSpec(spec);
  if (!parsed) return baseIso;
  const n = parsed.count * direction;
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
  const js = d.getUTCDay(); // 0=Sun..6=Sat
  return js === 0 ? 7 : js;
}

export function parsePeriodDays(raw: string | undefined): number[] {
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
  spec: string | undefined,
  nextDue?: string,
  periodDaysRaw?: string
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

export function nextPeriodicDueDate(
  period: string,
  currentNextDue: string | undefined,
  today: string = todayIso(),
  periodDaysRaw?: string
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
      // Jump `count` weeks to the first selected weekday of that cycle
      const mondayOfBaseWeek = addDaysIso(-(baseWd - 1), base);
      const targetMonday = addDaysIso(parsed.count * 7, mondayOfBaseWeek);
      return addDaysIso(days[0] - 1, targetMonday);
    }
  }
  return addPeriodIso(period, base, 1);
}

export function isPeriodicMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return Boolean(parsePeriodSpec(meta.period));
}

export function isPeriodicDueMeta(
  meta: ItemMetadata | undefined,
  today: string = todayIso()
): boolean {
  if (!meta || !isPeriodicMeta(meta) || isClosedMeta(meta)) return false;
  const due = meta["next-due"];
  return Boolean(!due || due <= today);
}

export function isFrozenRipenedMeta(meta: ItemMetadata | undefined, today: string = todayIso()): boolean {
  if (!meta) return false;
  const until = meta["frozen-until"];
  return Boolean(until && until <= today && !isClosedMeta(meta));
}

export function isPrivateMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.private === "true";
}

export type ItemKind = "issue" | "project";

export function getItemKind(meta: ItemMetadata | undefined): ItemKind {
  return meta?.kind === "project" ? "project" : "issue";
}

export function isProjectMeta(meta: ItemMetadata | undefined): boolean {
  return meta?.kind === "project";
}

export function isArchivedMeta(meta: ItemMetadata | undefined): boolean {
  if (!meta) return false;
  return meta.archived === "true";
}

export interface DerivedNodeState {
  done: boolean;
  rejected: boolean;
  ready: boolean;
  inProgress: boolean;
  periodic: boolean;
  frozen: boolean;
  /** Container with >=1 child, zero pending items, and not all frozen (e.g. done/periodic/ready + frozen). */
  settled: boolean;
  /** Defined only when a container derives frozen from children (string = earliest until, null = indefinite). */
  derivedFrozenUntil?: string | null;
  derivedFrozenSince?: string;
}

export interface RollupNodeInput {
  id: string;
  metadata: ItemMetadata;
}

/**
 * Bottom-up container state derivation:
 * - A container with >=1 child where every child is non-pending (done, active, frozen, or settled):
 *   - if all children are frozen -> container appears frozen
 *   - otherwise (at least one done/active/settled, zero pending) -> container appears settled (light green)
 * Works recursively for nested containers.
 */
export function computeDerivedNodeStates(
  nodesById: ReadonlyMap<string, RollupNodeInput>,
  childrenByParentId: ReadonlyMap<string, readonly RollupNodeInput[]>,
  today: string = todayIso()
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
        periodic: false,
        frozen: false,
        settled: false,
      };
    }
    visiting.add(id);

    const meta = node.metadata;
    const ownDone = meta.status === "done";
    const ownRejected = meta.status === "rejected";
    const ownClosed = ownDone || ownRejected;
    const ownInProgress = !ownClosed && isInProgressMeta(meta);
    const ownReady = !ownClosed && !ownInProgress && isReadyMeta(meta);
    const ownPeriodic = !ownClosed && isPeriodicMeta(meta) && !isPeriodicDueMeta(meta, today);
    const ownFrozen = !ownClosed && isFrozenMeta(meta) && !isFrozenRipenedMeta(meta, today);

    let result: DerivedNodeState = {
      done: ownDone,
      rejected: ownRejected,
      ready: ownReady,
      inProgress: ownInProgress,
      periodic: ownPeriodic,
      frozen: ownFrozen,
      settled: false,
    };

    if (isProjectMeta(meta)) {
      const kids = (childrenByParentId.get(id) || []).filter(
        (k) => !isArchivedMeta(k.metadata)
      );
      if (kids.length > 0) {
        const kidResults = kids.map((k) => ({ node: k, state: evalNode(k.id) }));
        const allHandled = kidResults.every(
          (kr) =>
            kr.state.done ||
            kr.state.rejected ||
            kr.state.ready ||
            kr.state.inProgress ||
            kr.state.periodic ||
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
            !kr.state.periodic &&
            !kr.state.settled
        );

        const frozen = !ownClosed && !ownPeriodic && !ownInProgress && !ownReady && (ownFrozen || allFrozen);
        const settled = !ownClosed && !frozen && allHandled && !allFrozen;

        if (frozen && !ownFrozen) {
          let earliestUntil: string | null = null;
          let earliestSince: string | undefined;
          for (const kr of kidResults) {
            const childUntil =
              kr.node.metadata["frozen-until"] ??
              (kr.state.derivedFrozenUntil !== undefined ? kr.state.derivedFrozenUntil : null);
            const childSince =
              kr.node.metadata["frozen-since"] ?? kr.state.derivedFrozenSince;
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
            periodic: false,
            frozen: true,
            settled: false,
            derivedFrozenUntil: earliestUntil,
            derivedFrozenSince: earliestSince,
          };
        } else {
          result = {
            done: ownDone,
            rejected: ownRejected,
            ready: ownReady,
            inProgress: ownInProgress,
            periodic: ownPeriodic,
            frozen,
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

export function parseImportance(meta: ItemMetadata | undefined): number {
  const raw = meta?.importance;
  if (!raw) return 0;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(10, Math.round(n * 10) / 10);
}

export function formatImportance(value: number): string {
  const clamped = Math.max(0, Math.min(10, Math.round(value * 10) / 10));
  return clamped.toFixed(1);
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

export interface PeriodPhaseInfo {
  kind: "periodic" | "frozen";
  /** Fill fraction 0..1 for the cell; null for indefinite freeze. */
  fill: number | null;
  overflow: boolean;
  ripened: boolean;
  label: string;
  tooltip: string;
}

const DAY_MS = 86_400_000;

function formatRemainingDays(daysLeft: number): string {
  if (daysLeft <= 0) return "due";
  if (daysLeft <= 14) return `${daysLeft}d`;
  if (daysLeft <= 49) return `${Math.round(daysLeft / 7)}w`;
  return `${Math.max(1, Math.round(daysLeft / 30))}m`;
}

export function computePeriodPhase(
  meta: ItemMetadata | undefined,
  scale: PhaseScale = "1m",
  createdAt?: string,
  today: string = todayIso()
): PeriodPhaseInfo | null {
  if (!meta || isClosedMeta(meta)) return null;

  const scaleDays = PHASE_SCALE_OPTIONS.find((o) => o.value === scale)?.days ?? null;

  const evalTimed = (
    kind: "periodic" | "frozen",
    until: string,
    sinceMeta: string | undefined,
    ripened: boolean,
    periodSpec?: string
  ): PeriodPhaseInfo => {
    const kindLabel =
      kind === "periodic"
        ? formatPeriodSummary(periodSpec, until, meta["period-days"])
        : "Frozen";
    const endMs = Date.parse(until + "T00:00:00Z");
    const todayMs = Date.parse(today + "T00:00:00Z");
    if (Number.isNaN(endMs) || Number.isNaN(todayMs)) {
      return {
        kind,
        fill: ripened ? 1 : 0.5,
        overflow: false,
        ripened,
        label: until,
        tooltip: `${kindLabel} until ${until}`,
      };
    }

    let startIso = sinceMeta && /^\d{4}-\d{2}-\d{2}$/.test(sinceMeta) ? sinceMeta : "";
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
    } else {
      const ratio = daysLeft / scaleDays;
      overflow = ratio > 1;
      fill = Math.min(1, Math.max(0, ratio));
    }

    return {
      kind,
      fill,
      overflow,
      ripened,
      label: ripened ? "due" : formatRemainingDays(daysLeft),
      tooltip: ripened
        ? `${kindLabel} due ${until}`
        : `${kindLabel}: next ${until} (${daysLeft}d left, ${pct}% of cycle)`,
    };
  };

  if (isPeriodicMeta(meta)) {
    const periodSpec = normalizePeriodSpec(meta.period);
    const due = meta["next-due"];
    if (due) {
      return evalTimed(
        "periodic",
        due,
        meta["last-done"],
        isPeriodicDueMeta(meta, today),
        periodSpec
      );
    }
    return {
      kind: "periodic",
      fill: 1,
      overflow: false,
      ripened: true,
      label: "due",
      tooltip: `Periodic (${periodSpec}) — due now`,
    };
  }

  if (isFrozenMeta(meta)) {
    const until = meta["frozen-until"];
    if (until) {
      return evalTimed("frozen", until, meta["frozen-since"], isFrozenRipenedMeta(meta, today));
    }
    return {
      kind: "frozen",
      fill: null,
      overflow: false,
      ripened: false,
      label: "∞",
      tooltip: "Frozen indefinitely",
    };
  }

  return null;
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
  if (isProjectMeta(m)) return false;
  if (isClosedMeta(m)) return false;
  if (isReadyMeta(m) || isInProgressMeta(m)) return false;
  if (m["skip-review"] === "true") return false;
  if (isBlocked) return false;
  if (effFrozen && !isFrozenRipenedMeta(m, today)) return false;
  if (isPeriodicMeta(m) && !isPeriodicDueMeta(m, today)) return false;
  return true;
}
