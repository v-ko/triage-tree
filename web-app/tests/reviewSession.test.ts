import assert from "node:assert/strict";
import test from "node:test";
import {
  computeReviewAgenda,
  folderReviewStatus,
  isFolderPeriodicSelf,
  resolveReconciledReviewId,
  resolveSteppedReviewId,
  resolveSurvivingNeighborId,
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
  const prevRowIds = afterRateA.rows.map((r) => r.id);
  folder.importance = 3.0;
  const afterRateFolder = computeReviewAgenda(tree, "__root__", {
    hidePrivate: false,
    sessionIds: sessionSet,
  });
  assert.equal(afterRateFolder.reviewableIds.has("b"), false);
  assert.equal(afterRateFolder.sessionIds.has("b"), false);
  assert.equal(afterRateFolder.sessionIds.has("a"), true);
  assert.equal(resolveReconciledReviewId(afterRateFolder, "b", prevRowIds), "c");

  // 4. Stepping navigates cleanly across session rows and clamps at edges
  const visIds = afterRateFolder.rows.map((r) => r.id);
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "a", 1), "c");
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "c", 1), "bp");
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "bp", 1), "bp");
  assert.equal(resolveSteppedReviewId(visIds, afterRateFolder.sessionIds, "c", -1), "a");
});

test("expanded timed-freeze descendants stay in row order as ineligible, batch delete & redo reconcile consistently, and completed bare periodic folders are excluded", () => {
  const tfFolder = node("tf", { nodeKind: "folder", isFrozenSelf: true, leewayUntil: "2099-01-01" });
  const tfChild = node("tf-child");
  const ratedX = node("x", { importance: 2.0 });
  const a = node("a");
  const b = node("b");
  const c = node("c");
  const d = node("d");
  const e = node("e");
  const donePeriodic = node("dp", {
    nodeKind: "folder",
    status: folderReviewStatus(true),
    isPeriodicSelf: isFolderPeriodicSelf(false, "1w"),
  });

  const tree = new Map<string, ReviewTreeNodeInput[]>([
    ["__root__", [tfFolder, ratedX, a, b, c, d, e, donePeriodic]],
    ["tf", [tfChild]],
  ]);

  // 1. Timed-freeze child stays in visual rows (not reviewable); done periodic folder excluded from review
  const before = computeReviewAgenda(tree, "__root__", { hidePrivate: false });
  assert.deepEqual(
    before.rows.map((r) => r.id),
    ["tf", "tf-child", "x", "a", "b", "c", "d", "e", "dp"]
  );
  assert.equal(before.reviewableIds.has("tf-child"), false);
  assert.equal(before.reviewableIds.has("dp"), false);
  assert.deepEqual(Array.from(before.reviewableIds), ["a", "b", "c", "d", "e"]);

  // 2. Deleting `x` resolves its immediate surviving neighbor `a` (not shifted by timed-freeze descendants)
  const prevRowIds = before.rows.map((r) => r.id);
  const afterDeleteX = prevRowIds.filter((id) => id !== "x");
  assert.equal(resolveSurvivingNeighborId(afterDeleteX, prevRowIds, "x"), "a");

  // 3. Batch deleting `x` + review bookmark `c` reconciles bookmark to `d` (identical for batch Delete & Redo)
  tree.set("__root__", [tfFolder, a, b, d, e, donePeriodic]);
  const afterBatch = computeReviewAgenda(tree, "__root__", { hidePrivate: false });
  assert.equal(resolveReconciledReviewId(afterBatch, "c", prevRowIds), "d");

  // 4. Deleting the last session bookmark falls back to its nearest surviving predecessor `d`
  const prevWithE = afterBatch.rows.map((r) => r.id);
  tree.set("__root__", [tfFolder, a, b, d, donePeriodic]);
  const afterDeleteLast = computeReviewAgenda(tree, "__root__", { hidePrivate: false });
  assert.equal(resolveReconciledReviewId(afterDeleteLast, "e", prevWithE), "d");
});
