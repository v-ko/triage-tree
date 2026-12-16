/**
 * Pure Priority Queue partitioning, ordering, and relative midpoint nudging.
 *
 * Queue zones (Horizon never hides items; it splits Actionable vs. Leeway):
 * 1. `actionable`: queueImportance >= threshold, no leeway or leeway <= horizonCutoff (ordered by importance desc)
 * 2. `upcoming`: queueImportance >= threshold, leeway > horizonCutoff (ordered by earliest leeway asc or importance desc)
 * 3. `belowThreshold`: queueImportance < threshold (ordered by importance desc)
 *
 * Unrated items (stored importance === 0) are positioned at `UNRATED_QUEUE_IMPORTANCE` (1.00)
 * without mutating their stored `0` until explicitly rated or nudged.
 */

import {
  clampImportance,
  computeEffectiveImportance,
  MAX_IMPORTANCE,
  MIN_IMPORTANCE,
  normalizeImportance,
  solveLocalImportance,
  UNRATED_QUEUE_IMPORTANCE,
} from "./taskLogic.ts";

export type PriorityQueueZone = "actionable" | "upcoming" | "belowThreshold";
export type LeewayHorizonBucket = "actionable" | "upcoming";
export type LeewaySortMode = "leeway" | "priority";

export function parseLeewaySortMode(val: unknown): LeewaySortMode | undefined {
  return val === "leeway" || val === "priority" ? val : undefined;
}

export interface PriorityQueueSortable {
  id: string;
  queueImportance: number;
  leewayBucket: "actionable" | "upcoming";
  reviewNeeded: boolean;
  qaNeeded: boolean;
  inProgress: boolean;
  ready: boolean;
  dueNow: boolean;
  dueUpcoming: boolean;
  dependantCount: number;
  startDate: string;
  treeOrder: number;
}

export interface PriorityQueuePartition<T> {
  actionable: T[];
  upcoming: T[];
  belowThreshold: T[];
}

export const MIN_RATED_IMPORTANCE = 0.01;
const MIN_IMPORTANCE_EPS = 0.0001;
const EDGE_STEP = 0.5;

export const PRIORITY_THRESHOLD_MIN = 0;
export const PRIORITY_THRESHOLD_MAX = 10;
export const PRIORITY_THRESHOLD_STEP = 0.01;

/** Clamp a priority threshold into `[0, 10]` at 2-decimal precision (`0.00` – `10.00`). */
export function clampPriorityThreshold(value: number): number {
  if (!Number.isFinite(value)) return PRIORITY_THRESHOLD_MIN;
  const clamped = Math.max(PRIORITY_THRESHOLD_MIN, Math.min(PRIORITY_THRESHOLD_MAX, value));
  return Math.round(clamped * 100) / 100;
}

/** Format a priority threshold with full 2-decimal precision (`3.47`, `9.50`). */
export function formatPriorityThreshold(value: number): string {
  return clampPriorityThreshold(value).toFixed(2);
}

export function isUnratedImportance(rawImportance: number | null | undefined): boolean {
  return normalizeImportance(rawImportance) === null;
}

export function effectiveQueueImportance(rawImportance: number | null | undefined): number {
  return normalizeImportance(rawImportance) ?? UNRATED_QUEUE_IMPORTANCE;
}

/**
 * Classify an item's `leewayUntil` date against `horizonCutoff`:
 * - Empty or `<= horizonCutoff` -> `"actionable"` (no leeway, or leeway within Horizon)
 * - `> horizonCutoff` -> `"upcoming"` (pushed into the Leeway group; never hidden)
 */
export function classifyLeewayForHorizon(
  leewayUntil: string | null | undefined,
  horizonCutoff: string
): LeewayHorizonBucket {
  const clean = (leewayUntil || "").trim();
  if (!clean || clean <= horizonCutoff) return "actionable";
  return "upcoming";
}

function statusTier(e: PriorityQueueSortable): number {
  if (e.reviewNeeded) return 6;
  if (e.qaNeeded) return 5;
  if (e.inProgress) return 4;
  if (e.ready) return 3;
  if (e.dueNow) return 2;
  if (e.dueUpcoming) return 1;
  return 0;
}

/** Primary comparator for importance-ranked zones (`actionable` and `belowThreshold`). */
export function compareImportanceEntries(
  a: PriorityQueueSortable,
  b: PriorityQueueSortable
): number {
  if (b.queueImportance !== a.queueImportance) {
    return b.queueImportance - a.queueImportance;
  }
  const tierDiff = statusTier(b) - statusTier(a);
  if (tierDiff !== 0) return tierDiff;
  if (a.startDate && b.startDate && a.startDate !== b.startDate) {
    return a.startDate.localeCompare(b.startDate);
  }
  if (b.dependantCount !== a.dependantCount) {
    return b.dependantCount - a.dependantCount;
  }
  return a.treeOrder - b.treeOrder;
}

/** Primary comparator for the `upcoming` leeway zone (earliest leeway first, then importance). */
export function compareUpcomingEntries(
  a: PriorityQueueSortable,
  b: PriorityQueueSortable
): number {
  if (a.startDate && b.startDate && a.startDate !== b.startDate) {
    return a.startDate.localeCompare(b.startDate);
  }
  return compareImportanceEntries(a, b);
}

/** Partition Horizon-eligible entries into the 3 queue zones. */
export function partitionPriorityQueue<T extends PriorityQueueSortable>(
  entries: readonly T[],
  threshold: number,
  leewaySort: LeewaySortMode = "leeway"
): PriorityQueuePartition<T> {
  const thresh = Math.max(0, threshold);
  const actionable: T[] = [];
  const upcoming: T[] = [];
  const belowThreshold: T[] = [];

  for (const entry of entries) {
    if (thresh > 0 && entry.queueImportance < thresh) {
      belowThreshold.push(entry);
    } else if (entry.leewayBucket === "upcoming") {
      upcoming.push(entry);
    } else {
      actionable.push(entry);
    }
  }

  actionable.sort(compareImportanceEntries);
  upcoming.sort(
    leewaySort === "priority" ? compareImportanceEntries : compareUpcomingEntries
  );
  belowThreshold.sort(compareImportanceEntries);

  return { actionable, upcoming, belowThreshold };
}

export interface NudgeBounds {
  minScore?: number;
  maxScore?: number;
}

/**
 * Reachable effective importance bounds for nudging a node whose ancestors contribute
 * `parentMultiplier`. Ensures every score in `[minScore, maxScore]` is actually achievable
 * via a stored local multiplier in `[MIN_IMPORTANCE, MAX_IMPORTANCE]`.
 */
export function computeNudgeBounds(parentMultiplier: number = 1): {
  minScore: number;
  maxScore: number;
} {
  const mult = Number.isFinite(parentMultiplier) && parentMultiplier > 0 ? parentMultiplier : 1;
  const reachableMin = Math.min(
    MAX_IMPORTANCE,
    Math.max(MIN_IMPORTANCE, Math.round(MIN_IMPORTANCE * mult * 10_000) / 10_000)
  );
  const preferredMin = Math.min(
    MIN_RATED_IMPORTANCE,
    Math.max(MIN_IMPORTANCE, Math.round(MIN_RATED_IMPORTANCE * mult * 10_000) / 10_000)
  );
  const minScore = Math.max(reachableMin, preferredMin);
  const reachableMax = Math.min(MAX_IMPORTANCE, Math.max(MIN_IMPORTANCE, MAX_IMPORTANCE * mult));
  const preferredMax = Math.min(
    MAX_IMPORTANCE,
    Math.max(10, Math.round(10 * mult * 10_000) / 10_000)
  );
  const maxScore = Math.max(minScore, Math.min(reachableMax, preferredMax));
  return { minScore, maxScore };
}

function stepUpFrom(base: number, ceiling: number = 10): number {
  const hi = Math.min(MAX_IMPORTANCE, ceiling);
  if (base >= hi) return clampImportance(hi);
  const room = hi - base;
  const step = base >= 10 ? Math.max(EDGE_STEP, base * 0.25) : EDGE_STEP;
  const candidate = room <= step * 2 ? base + room / 2 : base + step;
  const rounded = clampImportance(candidate);
  if (rounded > base && rounded <= hi) return rounded;
  return clampImportance(Math.min(hi, base + MIN_IMPORTANCE_EPS));
}

function stepDownFrom(base: number, floor: number = MIN_RATED_IMPORTANCE): number {
  const lo = Math.max(MIN_IMPORTANCE, floor);
  if (base <= lo) return clampImportance(lo);
  const room = base - lo;
  const step = base > 10 ? Math.max(EDGE_STEP, base * 0.2) : EDGE_STEP;
  const candidate = room <= step * 2 ? base - room / 2 : base - step;
  const rounded = clampImportance(candidate);
  if (rounded < base && rounded >= lo) return rounded;
  return clampImportance(Math.max(lo, base - MIN_IMPORTANCE_EPS));
}

function midpointBetween(lo: number, hi: number): number {
  const mid = clampImportance((lo + hi) / 2);
  if (mid > lo && mid < hi) return mid;
  const nudge = clampImportance(lo + MIN_IMPORTANCE_EPS);
  return nudge < hi ? nudge : clampImportance(hi);
}

export interface ImportanceLadderItem {
  id: string;
  score: number;
  /** Whether the item currently belongs to the `belowThreshold` zone. */
  belowThreshold: boolean;
}

/**
 * Compute the new effective importance when nudging `itemId` one slot `"up"` or `"down"`
 * along the importance ladder (`[...actionable, ...belowThreshold]`).
 *
 * - Each tick places the item at the midpoint between its two new adjacent neighbors.
 * - When `threshold > 0`, nudging across the threshold boundary first lands on the
 *   other side of the threshold line before overtaking the next card.
 * - At the top/bottom edges, steps smoothly toward `maxScore` (default `10.0`) or `minScore` (`0.01`).
 * - Returns `null` when already at the extreme cap.
 */
export function computeNudgedImportance(
  ladder: readonly ImportanceLadderItem[],
  itemId: string,
  direction: "up" | "down",
  threshold: number = 0,
  bounds?: NudgeBounds
): number | null {
  const idx = ladder.findIndex((item) => item.id === itemId);
  if (idx < 0) return null;

  const minScore = Math.max(MIN_IMPORTANCE, bounds?.minScore ?? MIN_RATED_IMPORTANCE);
  const maxScore = Math.min(MAX_IMPORTANCE, Math.max(minScore, bounds?.maxScore ?? 10));
  const thresh = Math.max(0, Math.min(maxScore, threshold));
  const cur = ladder[idx];
  const aboveCount = ladder.filter((item) => !item.belowThreshold).length;

  if (direction === "up") {
    // Crossing UP across the threshold line (top of belowThreshold -> bottom of actionable)
    if (thresh > 0 && cur.belowThreshold && idx === aboveCount) {
      if (aboveCount === 0) {
        return stepUpFrom(thresh, maxScore);
      }
      const lowestAbove = ladder[aboveCount - 1].score;
      if (lowestAbove > thresh) {
        return midpointBetween(thresh, lowestAbove);
      }
      // lowestAbove === thresh: move above lowestAbove (and any ties)
      let upperBound: number | null = null;
      for (let j = aboveCount - 2; j >= 0; j--) {
        if (ladder[j].score > lowestAbove) {
          upperBound = ladder[j].score;
          break;
        }
      }
      return upperBound !== null
        ? midpointBetween(lowestAbove, upperBound)
        : stepUpFrom(lowestAbove, maxScore);
    }

    // Already at the very top of the ladder
    if (idx === 0) {
      if (cur.score >= maxScore) return null;
      return stepUpFrom(cur.score, maxScore);
    }

    // Move strictly above neighbor `idx - 1`
    const neighborAbove = ladder[idx - 1];
    const lo = neighborAbove.score;
    const stayBelowThreshold = thresh > 0 && cur.belowThreshold && neighborAbove.belowThreshold;

    let upperBound: number | null = null;
    for (let j = idx - 2; j >= 0; j--) {
      const cand = ladder[j];
      if (stayBelowThreshold && !cand.belowThreshold) {
        // Cap at threshold so we reach top of belowThreshold before crossing on the next tick
        if (thresh > lo) upperBound = thresh;
        break;
      }
      if (cand.score > lo) {
        upperBound = cand.score;
        break;
      }
    }

    if (upperBound !== null) {
      return midpointBetween(lo, upperBound);
    }
    if (stayBelowThreshold && thresh > lo) {
      return midpointBetween(lo, thresh);
    }
    if (lo >= maxScore) return cur.score >= maxScore ? null : maxScore;
    return stepUpFrom(lo, maxScore);
  }

  // direction === "down"
  // Crossing DOWN across the threshold line (bottom of actionable -> top of belowThreshold)
  if (thresh > 0 && !cur.belowThreshold && idx === aboveCount - 1) {
    if (aboveCount >= ladder.length) {
      return stepDownFrom(thresh, minScore);
    }
    const highestBelow = ladder[aboveCount].score;
    if (highestBelow < thresh) {
      return midpointBetween(highestBelow, thresh);
    }
    return stepDownFrom(thresh, minScore);
  }

  // Already at the very bottom of the ladder
  if (idx === ladder.length - 1) {
    if (cur.score <= minScore) return null;
    return stepDownFrom(cur.score, minScore);
  }

  // Move strictly below neighbor `idx + 1`
  const neighborBelow = ladder[idx + 1];
  const hi = neighborBelow.score;
  const stayAboveThreshold = thresh > 0 && !cur.belowThreshold && !neighborBelow.belowThreshold;

  let lowerBound: number | null = null;
  for (let j = idx + 2; j < ladder.length; j++) {
    const cand = ladder[j];
    if (stayAboveThreshold && cand.belowThreshold) {
      if (hi > thresh) lowerBound = thresh;
      break;
    }
    if (cand.score < hi) {
      lowerBound = cand.score;
      break;
    }
  }

  if (lowerBound !== null) {
    return midpointBetween(lowerBound, hi);
  }
  if (stayAboveThreshold && hi > thresh) {
    return midpointBetween(thresh, hi);
  }
  if (hi <= minScore) {
    return cur.score <= minScore ? null : minScore;
  }
  return stepDownFrom(hi, minScore);
}

/**
 * Compute and validate the stored **local** importance multiplier for nudging `itemId`
 * `"up"` or `"down"`, accounting for:
 * - Co-moving descendants (`descendantIds`) that scale proportionally with `itemId` and
 *   therefore cannot be overtaken by changing `itemId`'s importance alone.
 * - Reachable effective bounds & 4-decimal local quantization (rejecting no-op nudges or
 *   quantization-defeated threshold crossings).
 *
 * Shared by both UI button enablement (`PriorityPane`) and mutation (`treeActions.nudgePriorityItem`).
 */
export function computeValidNudgedLocal(
  ladder: readonly ImportanceLadderItem[],
  itemId: string,
  direction: "up" | "down",
  threshold: number,
  opts: {
    parentMultiplier: number;
    hasRatedAncestor: boolean;
    descendantIds?: ReadonlySet<string>;
  }
): number | null {
  const filteredLadder =
    opts.descendantIds && opts.descendantIds.size > 0
      ? ladder.filter((e) => e.id === itemId || !opts.descendantIds!.has(e.id))
      : ladder;
  const idx = filteredLadder.findIndex((e) => e.id === itemId);
  if (idx < 0) return null;

  const cur = filteredLadder[idx];
  const bounds = computeNudgeBounds(opts.parentMultiplier);
  const targetEffective = computeNudgedImportance(
    filteredLadder,
    itemId,
    direction,
    threshold,
    bounds
  );
  if (targetEffective === null) return null;

  const local = solveLocalImportance(targetEffective, opts.parentMultiplier);
  if (local === null) return null;

  const actualEffective = computeEffectiveImportance(
    local,
    opts.parentMultiplier,
    opts.hasRatedAncestor
  );
  if (actualEffective === null) return null;

  if (direction === "up") {
    if (actualEffective <= cur.score) return null;
    // Verify threshold crossing succeeded after quantization when crossing from below to above
    if (threshold > 0 && cur.belowThreshold && targetEffective >= threshold && actualEffective < threshold) {
      return null;
    }
  } else {
    if (actualEffective >= cur.score) return null;
    if (threshold > 0 && !cur.belowThreshold && targetEffective < threshold && actualEffective >= threshold) {
      return null;
    }
  }
  return local;
}
