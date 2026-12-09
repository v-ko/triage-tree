import assert from "node:assert/strict";
import test from "node:test";
import {
  computeReviewAgenda,
  resolveReconciledReviewId,
  resolveSteppedReviewId,
  type ReviewTreeNodeInput,
} from "../src/model/reviewSession.ts";

function node(
  id: string,
  overrides: Partial<ReviewTreeNodeInput> = {}
): ReviewTreeNodeInput {
  return {
    id,
    nodeKind: "issue",
    status: "",
    importance: null,
    isFrozenSelf: false,
    leewayUntil: null,
    isPeriodicSelf: false,
    isArchivedSelf: false,
    isPrivateSelf: false,
    metadata: {},
    ...overrides,
  };
}

test("review session agenda tracks unrated items, keeps explicitly rated session items revisitable, and drops ancestor-inherited children", () => {
  const folder = node("f1", { nodeKind: "folder", importance: null });
  const childA = node("a", { importance: null });
  const childB = node("b", { importance: null });
  const other = node("c", { importance: null });
  const timedFreeze = node("tf", { isFrozenSelf: true, leewayUntil: "2099-01-01" });
  const barePeriodic = node("bp", { nodeKind: "folder", isPeriodicSelf: true });

  const tree = new Map<string, ReviewTreeNodeInput[]>([
    ["__root__", [folder, timedFreeze, other, barePeriodic]],
    ["f1", [childA, childB]],
  ]);

  // 1. Initial agenda skips regular folder & timed freeze, includes unrated children + other + bare periodic host
  const initial = computeReviewAgenda(tree, "__root__", { hidePrivate: false });
  assert.deepEqual(Array.from(initial.reviewableIds), ["a", "b", "c", "bp"]);

  // 2. Rating `a` directly keeps `a` in session (revisitable via ArrowUp) while clearing it from unrated count
  childA.importance = 2.0;
  const sessionSet = new Set(initial.reviewableIds);
  const afterRateA = computeReviewAgenda(tree, "__root__", {
    hidePrivate: false,
    sessionIds: sessionSet,
  });
  assert.deepEqual(Array.from(afterRateA.reviewableIds), ["b", "c", "bp"]);
  assert.equal(afterRateA.sessionIds.has("a"), true);

  // 3. Rating parent folder `f1` immediately drops unrated child `b` from the active session,
  // while explicitly rated `a` remains revisitable and cursor reconciles from `b` -> `c`
  folder.importance = 3.0;
  const afterRateFolder = computeReviewAgenda(tree, "__root__", {
    hidePrivate: false,
    sessionIds: sessionSet,
  });
  assert.equal(afterRateFolder.reviewableIds.has("b"), false);
  assert.equal(afterRateFolder.sessionIds.has("b"), false);
  assert.equal(afterRateFolder.sessionIds.has("a"), true);
  assert.equal(resolveReconciledReviewId(afterRateFolder, "b", 2), "c");

  // 4. Stepping navigates cleanly across session rows and clamps at edges
  const visIds = afterRateFolder.rows.map((r) => r.id);
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "a", 1), "c");
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "c", 1), "bp");
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "bp", 1), "bp");
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "c", -1), "a");
});
