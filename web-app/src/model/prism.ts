/**
 * Pure log-scale importance math, adaptive formatting, keyboard stepping,
 * multiplicative importance prism + ancestor leeway inheritance, and incremental
 * log-space sample spreading (`0vxfl5h8`, `k9j2rquw`).
 */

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
 * Legacy softmax-rescale helper retained for compatibility.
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
