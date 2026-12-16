import assert from "node:assert/strict";
import test from "node:test";
import {
  computePriorityScore,
  computeReferencePeriodDays,
  parsePriorityFormula,
} from "../src/model/priorityScore.ts";
import {
  clampPriorityThreshold,
  classifyLeewayForHorizon,
  computeNudgeBounds,
  computeNudgedImportance,
  computeValidNudgedLocal,
  effectiveQueueImportance,
  formatPriorityThreshold,
  parseLeewaySortMode,
  partitionPriorityQueue,
  type PriorityQueueSortable,
} from "../src/model/priorityQueue.ts";
import {
  clampImportance,
  computeTreePrismMap,
  formatImportance,
  formatImportancePrecise,
  horizonCutoffIso,
  importanceToLogSliderPos,
  isReviewableNode,
  logSliderPosToImportance,
  type NodePrismInput,
  normalizeImportance,
  solveLocalImportance,
  spreadImportancesIncremental,
  stepImportanceKeyboard,
} from "../src/model/taskLogic.ts";

test("passthrough priority formulas i (Importance) and l (Leeway) work directly while blended formulas stay intact", () => {
  assert.equal(parsePriorityFormula("i"), "i");
  assert.equal(parsePriorityFormula("l"), "l");

  // Importance passthrough ignores leeway completely
  const impWithLeeway = computePriorityScore("i", {
    importance: 6.4,
    daysToStart: 0,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.equal(impWithLeeway.score, 6.4);
  assert.equal(impWithLeeway.repr, "i(0d, 6.4)=6.4");

  // Leeway passthrough scores purely from τ and returns 0 when leeway is unset
  const leewayMid = computePriorityScore("l", {
    importance: 9.5,
    daysToStart: 7,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.equal(leewayMid.score, 5.0);

  const leewayDue = computePriorityScore("l", {
    importance: 0,
    daysToStart: 0,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.equal(leewayDue.score, 10.0);

  const leewayUnscheduled = computePriorityScore("l", {
    importance: 9.5,
    daysToStart: null,
    periodDays: null,
    periodSource: "unscheduled",
  });
  assert.equal(leewayUnscheduled.score, 0.0);

  // Existing blended formula z remains unchanged when I = 0
  const blendedZeroImp = computePriorityScore("z", {
    importance: 0,
    daysToStart: 0,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.ok(blendedZeroImp.score < 5.1);
});

test("explicit leeway spans on spawned periodic items scale P cleanly", () => {
  // Spawned periodic item with explicit 3d leeway uses 3d as P, not 30d
  const customRef = computeReferencePeriodDays({
    isPeriodic: true,
    periodSpec: "1m",
    startDate: "2026-04-04",
    leewaySince: "2026-04-01",
    horizonDays: 14,
  });
  assert.equal(customRef.days, 3);

  // Same-day (0d) leeway uses P=1d
  const sameDayRef = computeReferencePeriodDays({
    isPeriodic: true,
    periodSpec: "1m",
    startDate: "2026-04-01",
    leewaySince: "2026-04-01",
    horizonDays: 14,
  });
  assert.equal(sameDayRef.days, 1);
});

function makeQueueEntry(
  id: string,
  rawImportance: number,
  leewayUntil: string,
  today: string,
  horizonCutoff: string,
  treeOrder: number
): PriorityQueueSortable {
  const bucket = classifyLeewayForHorizon(leewayUntil, horizonCutoff);
  return {
    id,
    queueImportance: effectiveQueueImportance(rawImportance),
    leewayBucket: bucket,
    reviewNeeded: false,
    qaNeeded: false,
    inProgress: false,
    ready: false,
    dueNow: Boolean(leewayUntil && leewayUntil <= today),
    dueUpcoming: Boolean(leewayUntil && leewayUntil > today),
    dependantCount: 0,
    startDate: leewayUntil,
    treeOrder,
  };
}

test("priority queue uses Horizon to split Actionable vs Leeway without hiding items, and positions unrated at 1.00", () => {
  const today = "2026-04-10";
  const todayCutoff = horizonCutoffIso("today", today); // 2026-04-10
  const weekCutoff = horizonCutoffIso("1w", today); // 2026-04-17

  // Horizon "today": <= today is actionable, anything > today is pushed into the Leeway group (never hidden)
  assert.equal(classifyLeewayForHorizon("", todayCutoff), "actionable");
  assert.equal(classifyLeewayForHorizon("2026-04-10", todayCutoff), "actionable");
  assert.equal(classifyLeewayForHorizon("2026-04-11", todayCutoff), "upcoming");
  assert.equal(classifyLeewayForHorizon("2026-05-01", todayCutoff), "upcoming");

  // Horizon "1w": <= 2026-04-17 pulls items into Actionable (ordered by importance);
  // > 2026-04-17 is pushed into the Leeway group (ordered by earliest leeway first);
  // < threshold items (including unrated 0 -> 1.00) go into the single Below-threshold list.
  const raw: Array<[string, number, string]> = [
    ["a-mid", 5.5, ""],
    ["a-within-1w", 8.0, "2026-04-15"], // within 1w horizon -> actionable by importance
    ["l-far", 9.5, "2026-05-01"], // beyond 1w -> Leeway group (later, higher importance)
    ["l-sooner", 4.5, "2026-04-20"], // beyond 1w -> Leeway group (earlier, lower importance)
    ["l-tie-later", 4.5, "2026-04-28"], // beyond 1w -> same importance as l-sooner, later leeway
    ["low-rated", 2.5, ""],
    ["low-unrated", 0, ""], // stored 0, positioned at 1.00
    ["low-far", 3.0, "2026-05-10"], // below threshold -> stays in single below-threshold list (never hidden)
  ];
  const entries = raw.map(([id, imp, leeway], idx) =>
    makeQueueEntry(id, imp, leeway, today, weekCutoff, idx)
  );

  // Default Leeway sort ("leeway"): earliest leeway first
  const zones = partitionPriorityQueue(entries, 4.0);
  assert.deepEqual(
    zones.actionable.map((e) => e.id),
    ["a-within-1w", "a-mid"]
  );
  assert.deepEqual(
    zones.upcoming.map((e) => e.id),
    ["l-sooner", "l-tie-later", "l-far"]
  );
  assert.deepEqual(
    zones.belowThreshold.map((e) => e.id),
    ["low-far", "low-rated", "low-unrated"]
  );
  assert.equal(zones.belowThreshold[2].queueImportance, 1.0);

  // Priority sort ("priority"): Leeway items ordered by importance desc, tie-breaking by earliest leeway
  const byPriority = partitionPriorityQueue(entries, 4.0, "priority");
  assert.deepEqual(
    byPriority.actionable.map((e) => e.id),
    ["a-within-1w", "a-mid"]
  );
  assert.deepEqual(
    byPriority.upcoming.map((e) => e.id),
    ["l-far", "l-sooner", "l-tie-later"]
  );
  assert.deepEqual(
    byPriority.belowThreshold.map((e) => e.id),
    ["low-far", "low-rated", "low-unrated"]
  );

  // Persisted sort mode parser accepts only valid modes
  assert.equal(parseLeewaySortMode("leeway"), "leeway");
  assert.equal(parseLeewaySortMode("priority"), "priority");
  assert.equal(parseLeewaySortMode("invalid"), undefined);
});

test("review eligibility includes bare periodic hosts and unrated periodic template children", () => {
  // Bare periodic host (0 template children) is reviewable until rated; regular folder is not
  assert.equal(
    isReviewableNode(
      { nodeKind: "folder", status: "", importance: 0, metadata: {}, isBarePeriodicHost: true },
      false
    ),
    true
  );
  assert.equal(
    isReviewableNode(
      { nodeKind: "folder", status: "", importance: 3.2, metadata: {}, isBarePeriodicHost: true },
      false
    ),
    false
  );
  assert.equal(
    isReviewableNode(
      { nodeKind: "folder", status: "", importance: 0, metadata: {}, isBarePeriodicHost: false },
      false
    ),
    false
  );

  // Template child inside a periodic host is reviewable when both child and host are unrated,
  // and cleared once either child or host has importance set
  assert.equal(
    isReviewableNode(
      { nodeKind: "note", status: "", importance: 0, inheritedImportance: 0, metadata: {} },
      false
    ),
    true
  );
  assert.equal(
    isReviewableNode(
      { nodeKind: "note", status: "", importance: 0, inheritedImportance: 5.0, metadata: {} },
      false
    ),
    false
  );
});

test("midpoint nudging walks cleanly across neighbors, threshold boundary, ties, and fine float precision", () => {
  const threshold = 4.0;
  let scores = new Map<string, number>([
    ["a", 8.0],
    ["b", 6.0],
    ["c", 4.5],
    ["d", 3.0],
    ["e", 1.0], // unrated positioned at 1.00
  ]);

  const buildLadder = () =>
    Array.from(scores.entries())
      .map(([id, score]) => ({ id, score, belowThreshold: score < threshold }))
      .sort((x, y) => y.score - x.score);

  const step = (id: string, dir: "up" | "down") => {
    const next = computeNudgedImportance(buildLadder(), id, dir, threshold);
    assert.ok(next !== null);
    scores.set(id, next);
    return next;
  };

  // Nudge "e" up: overtakes "d" while staying below threshold, then crosses threshold, then climbs between c/b/a
  assert.equal(step("e", "up"), 3.5);
  assert.equal(step("e", "up"), 4.25);
  assert.equal(step("e", "up"), 5.25);
  assert.equal(step("e", "up"), 7.0);
  assert.equal(step("e", "up"), 8.5);

  // Nudge "e" back down: crosses back below threshold cleanly
  assert.equal(step("e", "down"), 7.0);
  assert.equal(step("e", "down"), 5.25);
  assert.equal(step("e", "down"), 4.25);
  assert.equal(step("e", "down"), 3.5);
  assert.equal(step("e", "down"), 2.5);

  // Fine precision survives repeated midpoint bisections (not truncated to 0.1)
  assert.equal(clampImportance(5.1234), 5.1234);
  const tight = computeNudgedImportance(
    [
      { id: "hi", score: 5.1, belowThreshold: false },
      { id: "mid", score: 5.05, belowThreshold: false },
      { id: "lo", score: 5.0, belowThreshold: false },
    ],
    "lo",
    "up",
    0
  );
  assert.equal(tight, 5.075);

  // Edge caps disable further nudging
  assert.equal(
    computeNudgedImportance([{ id: "max", score: 10, belowThreshold: false }], "max", "up", 0),
    null
  );
  assert.equal(
    computeNudgedImportance([{ id: "min", score: 0.01, belowThreshold: false }], "min", "down", 0),
    null
  );
});

test("nullable log-scale importance: symmetric mapping, center 1.0 snap, adaptive formatting, and incremental spread", () => {
  // Null / <= 0 normalize to null; positive values preserve 4-decimal precision
  assert.equal(normalizeImportance(null), null);
  assert.equal(normalizeImportance(0), null);
  assert.equal(normalizeImportance(-2), null);
  assert.equal(normalizeImportance(0.35), 0.35);
  assert.equal(normalizeImportance(1), 1);

  // Symmetric log slider: 0.10 at 0, 1.0 at 0.5, 10.0 at 1.0, magnetic snap to 1.0 near center
  assert.equal(importanceToLogSliderPos(0.1), 0);
  assert.equal(importanceToLogSliderPos(1.0), 0.5);
  assert.equal(importanceToLogSliderPos(10.0), 1);
  assert.equal(logSliderPosToImportance(0), 0.1);
  assert.equal(logSliderPosToImportance(0.5), 1.0);
  assert.equal(logSliderPosToImportance(0.53), 1.0); // snapped within ±0.04
  assert.equal(logSliderPosToImportance(0.47), 1.0); // snapped within ±0.04
  assert.ok(logSliderPosToImportance(0.25) < 0.4 && logSliderPosToImportance(0.25) > 0.25);
  assert.equal(logSliderPosToImportance(1.0), 10.0);

  // Adaptive formatting: 2 decimals below 1, 1 decimal at/above 1 (precise shows 2nd decimal if non-zero)
  assert.equal(formatImportance(null), "");
  assert.equal(formatImportance(0.35), "0.35");
  assert.equal(formatImportance(0.5), "0.50");
  assert.equal(formatImportance(1.0), "1.0");
  assert.equal(formatImportance(4.26), "4.3");
  assert.equal(formatImportancePrecise(1.0), "1.0");
  assert.equal(formatImportancePrecise(1.25), "1.25");
  assert.equal(formatImportancePrecise(0.35), "0.35");

  // Incremental spread preserves rank order, separates ties, and widens further on repeated steps
  const clustered = [
    { id: "a", value: 2.0 },
    { id: "b", value: 2.0 },
    { id: "c", value: 2.1 },
    { id: "d", value: 2.2 },
  ];
  const step1 = spreadImportancesIncremental(clustered, 0.25);
  assert.ok(step1.get("a")! < step1.get("b")!);
  assert.ok(step1.get("b")! < step1.get("c")!);
  assert.ok(step1.get("c")! < step1.get("d")!);
  const span1 = step1.get("d")! / step1.get("a")!;
  assert.ok(span1 > 2.2 / 2.0);

  const step2 = spreadImportancesIncremental(
    clustered.map((it) => ({ id: it.id, value: step1.get(it.id)! })),
    0.25
  );
  const span2 = step2.get("d")! / step2.get("a")!;
  assert.ok(span2 > span1);
});

test("multiplicative prism, ancestor leeway inheritance, review exclusion, and prism-aware midpoint nudging", () => {
  // Tree:
  //   root
  //     ├─ f-unset (imp=null) -> i-unrated (imp=null)
  //     ├─ f-one   (imp=1.0)  -> i-under-one (imp=null)
  //     └─ f-prism (imp=2.0, leeway="2026-05-01")
  //         ├─ i-inherited (imp=null, leeway=null)
  //         └─ i-override  (imp=0.35, leeway="2026-04-15") -> i-grandchild (imp=null, leeway=null)
  const childrenByParent = new Map<string, NodePrismInput[]>([
    [
      "__root__",
      [
        { id: "f-unset", importance: null, leewayUntil: null, leewaySince: null },
        { id: "f-one", importance: 1.0, leewayUntil: null, leewaySince: null },
        { id: "f-prism", importance: 2.0, leewayUntil: "2026-05-01", leewaySince: "2026-04-01" },
      ],
    ],
    ["f-unset", [{ id: "i-unrated", importance: null, leewayUntil: null, leewaySince: null }]],
    ["f-one", [{ id: "i-under-one", importance: null, leewayUntil: null, leewaySince: null }]],
    [
      "f-prism",
      [
        { id: "i-inherited", importance: null, leewayUntil: null, leewaySince: null },
        { id: "i-override", importance: 0.35, leewayUntil: "2026-04-15", leewaySince: "2026-04-01" },
      ],
    ],
    [
      "i-override",
      [{ id: "i-grandchild", importance: null, leewayUntil: null, leewaySince: null }],
    ],
  ]);

  const prism = computeTreePrismMap(childrenByParent, ["__root__"]);

  // Unset ancestor stays quiet and keeps children unrated & reviewable
  const underUnset = prism.get("i-unrated")!;
  assert.equal(underUnset.effectiveImportance, null);
  assert.equal(underUnset.hasRatedAncestor, false);
  assert.equal(underUnset.isInheritedImportance, false);
  assert.equal(
    isReviewableNode(
      {
        nodeKind: "issue",
        status: "",
        importance: underUnset.localImportance,
        inheritedImportance: underUnset.hasRatedAncestor ? underUnset.parentMultiplier : null,
        metadata: {},
      },
      false
    ),
    true
  );

  // Explicit 1.0 ancestor marks unrated child as inherited (excluded from review)
  const underOne = prism.get("i-under-one")!;
  assert.equal(underOne.effectiveImportance, 1.0);
  assert.equal(underOne.hasRatedAncestor, true);
  assert.equal(underOne.isInheritedImportance, true);
  assert.equal(
    isReviewableNode(
      {
        nodeKind: "issue",
        status: "",
        importance: underOne.localImportance,
        inheritedImportance: underOne.hasRatedAncestor ? underOne.parentMultiplier : null,
        metadata: {},
      },
      false
    ),
    false
  );

  // Multiplicative prism + leeway inheritance cascade down to child & grandchild
  const inherited = prism.get("i-inherited")!;
  assert.equal(inherited.effectiveImportance, 2.0);
  assert.equal(inherited.isInheritedImportance, true);
  assert.deepEqual(inherited.ratedAncestorIds, ["f-prism"]);
  assert.equal(inherited.effectiveLeewayUntil, "2026-05-01");
  assert.equal(inherited.inheritedLeewayAncestorId, "f-prism");

  const override = prism.get("i-override")!;
  assert.equal(override.effectiveImportance, 0.7);
  assert.equal(override.isInheritedImportance, false);
  assert.equal(override.effectiveLeewayUntil, "2026-04-15");
  assert.equal(override.inheritedLeewayAncestorId, null);

  const grandchild = prism.get("i-grandchild")!;
  assert.equal(grandchild.effectiveImportance, 0.7);
  assert.deepEqual(grandchild.ratedAncestorIds, ["f-prism", "i-override"]);
  assert.equal(grandchild.effectiveLeewayUntil, "2026-04-15");
  assert.equal(grandchild.inheritedLeewayAncestorId, "i-override");

  // Prism-aware midpoint nudging scales past 10.0 and solves local = targetEffective / parentMultiplier
  const parentMult = 4.0;
  const bounds = computeNudgeBounds(parentMult);
  assert.equal(bounds.maxScore, 40);
  const targetEff = computeNudgedImportance(
    [
      { id: "top", score: 16.0, belowThreshold: false },
      { id: "mid", score: 12.0, belowThreshold: false },
      { id: "child", score: 8.0, belowThreshold: false },
    ],
    "child",
    "up",
    0,
    bounds
  );
  assert.equal(targetEff, 14.0);
  const localSolved = solveLocalImportance(targetEff, parentMult);
  assert.equal(localSolved, 3.5);
  assert.equal(localSolved! * parentMult, 14.0);

  // Unclamped log-space propagation: 4 nested 10.0 folders + 0.1 leaf -> 1000 (not 100)
  const deepTree = new Map<string, NodePrismInput[]>([
    ["__root__", [{ id: "d1", importance: 10, leewayUntil: "2026-09-01", leewaySince: "2026-04-01" }]],
    ["d1", [{ id: "d2", importance: 10, leewayUntil: null, leewaySince: null }]],
    ["d2", [{ id: "d3", importance: 10, leewayUntil: null, leewaySince: null }]],
    ["d3", [{ id: "d4", importance: 10, leewayUntil: null, leewaySince: null }]],
    [
      "d4",
      [
        {
          id: "leaf",
          importance: 0.1,
          leewayUntil: null,
          leewaySince: null,
          metadata: { "leeway-override": "none" },
        },
      ],
    ],
  ]);
  const deepPrism = computeTreePrismMap(deepTree, ["__root__"]);
  assert.equal(deepPrism.get("leaf")!.effectiveImportance, 1000);
  // Explicit "leeway-override": "none" blocks ancestor leeway inheritance
  assert.equal(deepPrism.get("leaf")!.effectiveLeewayUntil, "");

  // Validated nudging disables unreachable moves (parent=1000, local=0.0001 -> eff=0.1 cannot go lower)
  assert.equal(
    computeValidNudgedLocal(
      [{ id: "min-leaf", score: 0.1, belowThreshold: false }],
      "min-leaf",
      "down",
      0,
      { parentMultiplier: 1000, hasRatedAncestor: true }
    ),
    null
  );
  // Nudging a Folder down skips its co-moving rated child and overtakes the next unrelated card
  const folderNudge = computeValidNudgedLocal(
    [
      { id: "folder", score: 2.0, belowThreshold: false },
      { id: "rated-kid", score: 1.8, belowThreshold: false },
      { id: "unrelated", score: 1.4, belowThreshold: false },
    ],
    "folder",
    "down",
    0,
    { parentMultiplier: 1, hasRatedAncestor: false, descendantIds: new Set(["rated-kid"]) }
  );
  assert.ok(folderNudge !== null && folderNudge < 1.4);

  // Keyboard stepping moves cleanly past 1.0, 0.10, and 10.0 without trapping
  assert.equal(stepImportanceKeyboard(1.0, 1), 1.2);
  assert.equal(stepImportanceKeyboard(1.0, -1), 0.9);
  assert.equal(stepImportanceKeyboard(0.1, 1), 0.12);
  assert.equal(stepImportanceKeyboard(0.1, -1), null);
  assert.equal(stepImportanceKeyboard(10.0, -1), 9.0);

  // Importance passthrough ("i") preserves prism-multiplied scores above 10
  const passthroughHigh = computePriorityScore("i", {
    importance: 20.0,
    daysToStart: null,
    periodDays: null,
    periodSource: "unscheduled",
  });
  assert.equal(passthroughHigh.score, 20.0);
});

test("priority threshold preserves 2-decimal precision without coarse rounding", () => {
  // Fine 2-decimal threshold values survive clamping & formatting intact
  assert.equal(clampPriorityThreshold(0.01), 0.01);
  assert.equal(clampPriorityThreshold(3.47), 3.47);
  assert.equal(clampPriorityThreshold(9.99), 9.99);
  assert.equal(clampPriorityThreshold(-1.5), 0);
  assert.equal(clampPriorityThreshold(12.34), 10);
  assert.equal(clampPriorityThreshold(Number.NaN), 0);

  assert.equal(formatPriorityThreshold(0.01), "0.01");
  assert.equal(formatPriorityThreshold(3.47), "3.47");
  assert.equal(formatPriorityThreshold(9.5), "9.50");
  assert.equal(formatPriorityThreshold(10), "10.00");

  // Partitioning honors exact 0.01 separation around the threshold boundary
  const today = "2026-04-10";
  const cutoff = horizonCutoffIso("1w", today);
  const entries = [
    makeQueueEntry("at-cutoff", 3.47, "", today, cutoff, 0),
    makeQueueEntry("just-below", 3.46, "", today, cutoff, 1),
  ];
  const zones = partitionPriorityQueue(entries, clampPriorityThreshold(3.47));
  assert.deepEqual(
    zones.actionable.map((e) => e.id),
    ["at-cutoff"]
  );
  assert.deepEqual(
    zones.belowThreshold.map((e) => e.id),
    ["just-below"]
  );
});
