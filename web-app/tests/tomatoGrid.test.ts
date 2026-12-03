import assert from "node:assert/strict";
import test from "node:test";
import { clampTomatoes, computeTomatoGrid } from "../src/model/taskLogic.ts";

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
