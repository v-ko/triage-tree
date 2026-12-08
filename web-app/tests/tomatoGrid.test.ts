import assert from "node:assert/strict";
import test from "node:test";
import {
  clampTomatoes,
  computeStatusRollupGrid,
  computeTomatoGrid,
} from "../src/model/taskLogic.ts";

test("tomato count clamping and adaptive grid packing", () => {
  assert.equal(clampTomatoes(-3), 0);
  assert.equal(clampTomatoes(2.6), 3);
  assert.equal(clampTomatoes(1500), 999);

  // 0 tomatoes renders nothing; 1 fills the cell with one large icon; 2 packs side-by-side
  assert.equal(computeTomatoGrid(0).size, 0);
  const one = computeTomatoGrid(1);
  assert.equal(one.cols, 1);
  assert.equal(one.rows, 1);
  assert.equal(one.size, 26);

  const two = computeTomatoGrid(2);
  assert.equal(two.cols, 2);
  assert.equal(two.rows, 1);
  assert.equal(two.size, 26);

  // 4 packs into a 2x2 grid; 6 packs into 3x2; 12 packs into 4x3; >18 falls back to compact counter
  const four = computeTomatoGrid(4);
  assert.equal(four.cols, 2);
  assert.equal(four.rows, 2);
  assert.equal(four.compact, false);

  const six = computeTomatoGrid(6);
  assert.equal(six.cols, 3);
  assert.equal(six.rows, 2);

  const twelve = computeTomatoGrid(12);
  assert.equal(twelve.cols, 4);
  assert.equal(twelve.rows, 3);
  assert.ok(twelve.size >= 7);

  const many = computeTomatoGrid(24);
  assert.equal(many.compact, true);
});

test("collapsed project status rollup transitions 1 row -> 2 rows -> shrinking -> compact without overflow", () => {
  // Empty or zero-width renders nothing
  assert.equal(computeStatusRollupGrid(0, 260).size, 0);
  assert.equal(computeStatusRollupGrid(5, 0).size, 0);

  // Stage 1: fits comfortably on 1 row at full 20px badge size
  const single = computeStatusRollupGrid(8, 260, 28);
  assert.equal(single.compact, false);
  assert.equal(single.rows, 1);
  assert.equal(single.cols, 8);
  assert.equal(single.size, 20);

  // Stage 2: once 1 row fills up (12 * 20 + 11 * 3 = 273 > 260), switches to 2 rows at 13px
  const twoRow = computeStatusRollupGrid(12, 260, 28);
  assert.equal(twoRow.compact, false);
  assert.equal(twoRow.rows, 2);
  assert.equal(twoRow.cols, 6);
  assert.equal(twoRow.size, 13);

  // Stage 3: once 2 rows at 13px fill up, progressively shrinks (and switches to 3 rows when larger)
  const shrunk2 = computeStatusRollupGrid(44, 260, 28);
  assert.equal(shrunk2.compact, false);
  assert.equal(shrunk2.rows, 2);
  assert.ok(shrunk2.size < 13 && shrunk2.size >= 7);
  assert.ok(shrunk2.cols * shrunk2.size + (shrunk2.cols - 1) * shrunk2.gap <= 260);

  const shrunk3 = computeStatusRollupGrid(60, 260, 28);
  assert.equal(shrunk3.compact, false);
  assert.equal(shrunk3.rows, 3);
  assert.ok(shrunk3.size >= 7 && shrunk3.size <= 9);
  assert.ok(shrunk3.cols * shrunk3.size + (shrunk3.cols - 1) * shrunk3.gap <= 260);
  assert.ok(shrunk3.rows * shrunk3.size + (shrunk3.rows - 1) * shrunk3.gap <= 28);

  // Stage 4: extreme density falls back to compact grouped counts instead of overflowing
  const overflow = computeStatusRollupGrid(140, 260, 28);
  assert.equal(overflow.compact, true);
});
