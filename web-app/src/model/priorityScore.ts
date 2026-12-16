import { formatEuroDate, parsePeriodDays, parsePeriodSpec } from "./taskLogic.ts";

export type PriorityFormulaId = "z" | "h" | "w" | "e" | "c" | "i" | "l";

export interface PriorityScoreInput {
  /** Task importance rating (0..10). */
  importance: number;
  /** Days from today until start date (negative = past start date, 0 = today, null = unscheduled). */
  daysToStart: number | null;
  /** Reference deferral / cadence span in days (P >= 1), or null when unscheduled. */
  periodDays: number | null;
  /** Source of the reference period P, for human-readable tooltips. */
  periodSource: string;
}

export interface PriorityScoreResult {
  formulaId: PriorityFormulaId;
  letter: string;
  score: number;
  tau: number | null;
  daysToStart: number | null;
  periodDays: number | null;
  deltaLabel: string;
  impLabel: string;
  scoreLabel: string;
  /** Compact card representation, e.g. `z(1d, 5.7)=6.9` or `z(—, 5.7)=5.7`. */
  repr: string;
  tooltip: string;
}

export interface PriorityFormulaSpec {
  id: PriorityFormulaId;
  letter: string;
  name: string;
  shortName: string;
  formulaText: string;
  reasoning: string;
  /** Score for a scheduled task given clamped importance I in [0, 10] and normalized τ = Δt / P. */
  evaluateScheduled: (importance: number, tau: number) => number;
  /** Optional score when leeway is unset (defaults to `importance`). */
  evaluateUnscheduled?: (importance: number) => number;
}

const DAY_MS = 86_400_000;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function daysBetweenIso(fromIso: string, toIso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIso) || !/^\d{4}-\d{2}-\d{2}$/.test(toIso)) {
    return null;
  }
  const a = Date.parse(fromIso + "T00:00:00Z");
  const b = Date.parse(toIso + "T00:00:00Z");
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / DAY_MS);
}

export function formatDeltaDaysCompact(daysToStart: number | null): string {
  if (daysToStart === null) return "—";
  if (daysToStart === 0) return "0d";
  const sign = daysToStart < 0 ? "-" : "";
  const abs = Math.abs(daysToStart);
  if (abs < 28) return `${sign}${abs}d`;
  if (abs < 90) return `${sign}${Math.round(abs / 7)}w`;
  if (abs < 365) return `${sign}${Math.max(1, Math.round(abs / 30))}m`;
  return `${sign}${Math.max(1, Math.round(abs / 365))}y`;
}

/**
 * Determine the reference deferral/cadence span P (in days) for a task:
 * - Periodic tasks: cadence interval (accounting for multi-weekday slots on weekly specs).
 * - Deferred / start-dated tasks: deferral duration `startDate - deferredSince` (fallback: createdAt -> startDate, then horizon or 14d).
 * - Unscheduled tasks: null.
 */
export function computeReferencePeriodDays(opts: {
  isPeriodic: boolean;
  periodSpec?: string | null;
  periodDaysRaw?: string | null;
  startDate?: string | null;
  leewaySince?: string | null;
  createdAt?: string | null;
  horizonDays?: number;
  horizonLabel?: string;
  fallbackDays?: number;
}): { days: number | null; source: string } {
  const start = (opts.startDate || "").trim();
  const since = (opts.leewaySince || "").trim();

  // Spawned periodic items carry their own leeway window (`leewaySince` -> `startDate`);
  // use that span directly so custom periodic leeways (e.g. 3d on a monthly task) scale cleanly.
  if (
    opts.isPeriodic &&
    start &&
    /^\d{4}-\d{2}-\d{2}$/.test(start) &&
    since &&
    /^\d{4}-\d{2}-\d{2}$/.test(since)
  ) {
    const span = daysBetweenIso(since, start);
    if (span !== null && span >= 0) {
      return span === 0
        ? { days: 1, source: "same-day leeway (1d)" }
        : { days: span, source: `leeway span ${span}d` };
    }
  }

  if (opts.isPeriodic) {
    const parsed = parsePeriodSpec(opts.periodSpec);
    if (parsed) {
      if (parsed.unit === "d") {
        return { days: Math.max(1, parsed.count), source: `period ${parsed.count}d` };
      }
      if (parsed.unit === "w") {
        const weekdays = parsePeriodDays(opts.periodDaysRaw);
        const totalDays = parsed.count * 7;
        const avgGap = weekdays.length > 1 ? Math.max(1, totalDays / weekdays.length) : totalDays;
        return {
          days: Math.round(avgGap * 10) / 10,
          source:
            weekdays.length > 1
              ? `period ${parsed.count}w (${weekdays.length}×/cycle ≈ ${Math.round(avgGap * 10) / 10}d)`
              : `period ${parsed.count}w`,
        };
      }
      if (parsed.unit === "m") {
        return { days: parsed.count * 30, source: `period ${parsed.count}m` };
      }
      return { days: parsed.count * 365, source: `period ${parsed.count}y` };
    }
  }

  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    return { days: null, source: "unscheduled" };
  }

  if (opts.horizonDays && opts.horizonDays > 0) {
    return {
      days: opts.horizonDays,
      source: opts.horizonLabel
        ? `horizon ${opts.horizonLabel} (${opts.horizonDays}d)`
        : `horizon ${opts.horizonDays}d`,
    };
  }

  if (since && /^\d{4}-\d{2}-\d{2}$/.test(since)) {
    const span = daysBetweenIso(since, start);
    if (span !== null && span >= 1) {
      return {
        days: span,
        source: `leeway ${span}d (${formatEuroDate(since)} → ${formatEuroDate(start)})`,
      };
    }
  }

  const created = opts.createdAt ? opts.createdAt.slice(0, 10) : "";
  if (created && /^\d{4}-\d{2}-\d{2}$/.test(created)) {
    const span = daysBetweenIso(created, start);
    if (span !== null && span >= 1) {
      return { days: span, source: `wait ${span}d (created → ${formatEuroDate(start)})` };
    }
  }

  const fallback = Math.max(7, opts.fallbackDays || 14);
  return { days: fallback, source: `default window ${fallback}d` };
}

export const PRIORITY_FORMULAS: readonly PriorityFormulaSpec[] = [
  {
    id: "z",
    letter: "z",
    name: "Logistic / Critical Ratio",
    shortName: "Logistic (CR)",
    formulaText: "0.5·I + 0.5·(10 / (1 + e^(4·(τ − 0.5))))",
    reasoning:
      "Operations Research Critical Ratio (τ = Δt/P) mapped through a bounded S-curve. Steepest right as leeway runs out, fades smoothly when far away, and saturates cleanly once past leeway instead of exploding.",
    evaluateScheduled: (I, tau) => {
      const urgency = 10 / (1 + Math.exp(4 * (tau - 0.5)));
      return clamp(0.5 * I + 0.5 * urgency, 0, 10);
    },
  },
  {
    id: "h",
    letter: "h",
    name: "Hyperbolic (Mazur / Steel)",
    shortName: "Hyperbolic",
    formulaText: "τ ≥ 0: max(I,1)·1.35/(1 + 1.5τ)  |  τ < 0: max(I,1)·(1.35 + min(0.65, 0.5|τ|))",
    reasoning:
      "Ainslie (1975), Mazur (1987), and Piers Steel's Temporal Motivation Theory (2007). Models human hyperbolic discounting: distant tasks stay quiet, then urgency spikes sharply near the leeway cliff and grows per overdue span.",
    evaluateScheduled: (I, tau) => {
      const base = Math.max(I, 1);
      const mult =
        tau >= 0 ? 1.35 / (1 + 1.5 * tau) : 1.35 + Math.min(0.65, 0.5 * Math.abs(tau));
      return clamp(base * mult, 0, 10);
    },
  },
  {
    id: "w",
    letter: "w",
    name: "Weighted Linear (Taskwarrior)",
    shortName: "Taskwarrior",
    formulaText: "0.55·I + 0.45·clamp(7 − 5τ, 0, 10)",
    reasoning:
      "Inspired by Taskwarrior's additive urgency model (2006+). Urgency ramps linearly across the leeway/period span P and caps past leeway. Transparent, predictable, and surfaces overdue unrated (I=0) tasks.",
    evaluateScheduled: (I, tau) => {
      const urgency = clamp(7 - 5 * tau, 0, 10);
      return clamp(0.55 * I + 0.45 * urgency, 0, 10);
    },
  },
  {
    id: "e",
    letter: "e",
    name: "Eisenhower Product (Cobb–Douglas)",
    shortName: "Eisenhower",
    formulaText: "max(I, 0.5)^0.55 · clamp(8 − 6τ, 0.5, 10)^0.45",
    reasoning:
      "Eisenhower/Covey matrix formalized via MCDA weighted geometric mean (Cobb–Douglas). Enforces Quadrant-I synergy so urgent-but-trivial chores cannot outrank genuinely important work.",
    evaluateScheduled: (I, tau) => {
      const urgency = clamp(8 - 6 * tau, 0.5, 10);
      return clamp(Math.pow(Math.max(I, 0.5), 0.55) * Math.pow(urgency, 0.45), 0, 10);
    },
  },
  {
    id: "c",
    letter: "c",
    name: "Cost of Delay (Exponential / Samuelson)",
    shortName: "Cost of Delay",
    formulaText: "min(10, max(I, 1)·1.25·e^(−0.75τ))",
    reasoning:
      "Samuelson's exponential discounting (1937) & Reinertsen's Cost of Delay / WSJF (2009). Time-consistent: equal-period tasks keep their relative priority ratio as days pass without preference reversals.",
    evaluateScheduled: (I, tau) => {
      const base = Math.max(I, 1);
      return clamp(base * 1.25 * Math.exp(-0.75 * tau), 0, 10);
    },
  },
  {
    id: "i",
    letter: "i",
    name: "Importance (Passthrough)",
    shortName: "Importance",
    formulaText: "I",
    reasoning:
      "Direct passthrough using Importance alone (0–10), ignoring leeway dates so the queue ranks purely by rated importance.",
    evaluateScheduled: (I) => Math.max(0, I),
    evaluateUnscheduled: (I) => Math.max(0, I),
  },
  {
    id: "l",
    letter: "l",
    name: "Leeway (Passthrough)",
    shortName: "Leeway",
    formulaText: "clamp(10·(1 − τ), 0, 10)  |  no leeway: 0",
    reasoning:
      "Direct passthrough using Leeway urgency alone (10 at/past leeway end, 0 at/beyond full span P or when no leeway is set), ignoring importance.",
    evaluateScheduled: (_I, tau) => clamp(10 * (1 - tau), 0, 10),
    evaluateUnscheduled: () => 0,
  },
];

const FORMULA_BY_ID: Record<PriorityFormulaId, PriorityFormulaSpec> = {
  z: PRIORITY_FORMULAS[0],
  h: PRIORITY_FORMULAS[1],
  w: PRIORITY_FORMULAS[2],
  e: PRIORITY_FORMULAS[3],
  c: PRIORITY_FORMULAS[4],
  i: PRIORITY_FORMULAS[5],
  l: PRIORITY_FORMULAS[6],
};

export function formatFormulaTooltip(spec: PriorityFormulaSpec): string {
  return [
    `${spec.letter} — ${spec.name}`,
    `Formula (τ = Δt / P): ${spec.formulaText}`,
    `Where Δt = leeway end − today, P = period or leeway span, I = importance (0–10).`,
    ``,
    spec.reasoning,
  ].join("\n");
}

export function getPriorityFormula(id: PriorityFormulaId): PriorityFormulaSpec {
  return FORMULA_BY_ID[id] ?? PRIORITY_FORMULAS[0];
}

export function parsePriorityFormula(raw: unknown): PriorityFormulaId | undefined {
  if (typeof raw === "string" && raw in FORMULA_BY_ID) {
    return raw as PriorityFormulaId;
  }
  return undefined;
}

export function computePriorityScore(
  formulaId: PriorityFormulaId,
  input: PriorityScoreInput
): PriorityScoreResult {
  const spec = getPriorityFormula(formulaId);
  const rawImp = Number.isFinite(input.importance) ? Math.max(0, input.importance) : 0;
  // Importance passthrough ("i") reflects full prism-multiplied scores; blended formulas clamp I to [0, 10].
  const effectiveImp = formulaId === "i" ? rawImp : clamp(rawImp, 0, 10);

  let rawScore: number;
  let tau: number | null = null;

  if (input.daysToStart !== null && input.periodDays !== null && input.periodDays > 0) {
    tau = input.daysToStart / input.periodDays;
    rawScore = spec.evaluateScheduled(effectiveImp, tau);
  } else {
    rawScore = spec.evaluateUnscheduled ? spec.evaluateUnscheduled(effectiveImp) : effectiveImp;
  }

  const score = Math.round(rawScore * 10) / 10;
  const deltaLabel = formatDeltaDaysCompact(input.daysToStart);
  const impLabel = effectiveImp.toFixed(1);
  const scoreLabel = score.toFixed(1);
  const repr = `${spec.letter}(${deltaLabel}, ${impLabel})=${scoreLabel}`;

  const lines: string[] = [
    `${spec.letter} — ${spec.name}`,
    `Formula: ${spec.formulaText}`,
  ];
  if (spec.id === "i") {
    lines.push("Inputs: passthrough — ignores leeway, priority equals importance");
  } else if (tau !== null && input.daysToStart !== null && input.periodDays !== null) {
    const leewayDesc =
      input.daysToStart === 0
        ? "0d (no leeway left)"
        : input.daysToStart > 0
          ? `${input.daysToStart}d leeway left`
          : `${Math.abs(input.daysToStart)}d past leeway`;
    lines.push(
      `Inputs: Δt = ${leewayDesc}, P = ${input.periodDays}d (${input.periodSource}) → τ = Δt/P = ${tau.toFixed(2)}`
    );
  } else if (spec.id === "l") {
    lines.push("Inputs: no leeway → priority 0.0 (Leeway passthrough)");
  } else {
    lines.push("Inputs: no leeway → priority equals importance");
  }
  lines.push(`Importance: I = ${impLabel}`);
  lines.push(`Result: ${repr}`);
  lines.push("");
  lines.push(spec.reasoning);

  return {
    formulaId: spec.id,
    letter: spec.letter,
    score,
    tau,
    daysToStart: input.daysToStart,
    periodDays: input.periodDays,
    deltaLabel,
    impLabel,
    scoreLabel,
    repr,
    tooltip: lines.join("\n"),
  };
}
