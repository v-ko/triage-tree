import assert from "node:assert/strict";
import test from "node:test";
import { computeAutoCollapsedKanbanColumns } from "../src/model/kanbanLayout.ts";

test("auto-collapses trailing Kanban columns when squeezing below min width and respects manual/recent overrides", () => {
  const cols = ["a", "b", "c", "d", "e"];

  // Wide container fits all 5 columns without auto-collapsing any
  assert.deepEqual([...computeAutoCollapsedKanbanColumns(cols, new Set(), 1500)], []);

  // Medium container (~940px) fits 3 expanded columns with 1 slip (4 cols), or 2 expanded with 3 slips (5 cols)
  const fourAt940 = computeAutoCollapsedKanbanColumns(cols.slice(0, 4), new Set(), 940);
  assert.deepEqual([...fourAt940], ["d"]);

  const fiveAt940 = computeAutoCollapsedKanbanColumns(cols, new Set(), 940);
  assert.deepEqual([...fiveAt940], ["e", "d", "c"]);

  // Manually collapsing 'a' frees space so 'd' automatically expands (no auto-collapse needed for 4 cols)
  const afterManualCollapse = computeAutoCollapsedKanbanColumns(
    cols.slice(0, 4),
    new Set(["a"]),
    940
  );
  assert.deepEqual([...afterManualCollapse], []);

  // Clicking an auto-collapsed trailing column ('d') keeps 'd' expanded and auto-collapses 'c' instead
  const afterExpandD = computeAutoCollapsedKanbanColumns(cols.slice(0, 4), new Set(), 940, ["d"]);
  assert.deepEqual([...afterExpandD], ["c"]);

  // Extreme narrow container still keeps at least 1 expanded column open
  const tiny = computeAutoCollapsedKanbanColumns(["a", "b", "c"], new Set(), 260);
  assert.equal(tiny.size, 2);
  assert.equal(tiny.has("a"), false);
});
