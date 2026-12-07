import assert from "node:assert/strict";
import test from "node:test";
import {
  clearSelectionState,
  pruneSelection,
  selectRangeInOrder,
  setMultiSelection,
  setSingleSelection,
  toggleSelectionItem,
  type SelectionState,
} from "../src/model/selection.ts";

function emptySelection(): SelectionState {
  return {
    selectedId: null,
    selectedIds: new Set(),
    rangeAnchorId: null,
    detailOpen: false,
  };
}

test("selection transitions keep primary selection, anchor, and open properties in sync", () => {
  const s = emptySelection();

  // Opening properties on A, then creating/selecting B keeps detailOpen and moves focus to B
  setSingleSelection(s, "a", { openDetail: true });
  assert.equal(s.selectedId, "a");
  assert.equal(s.detailOpen, true);

  setSingleSelection(s, "b");
  assert.equal(s.selectedId, "b");
  assert.deepEqual([...s.selectedIds], ["b"]);
  assert.equal(s.rangeAnchorId, "b");
  assert.equal(s.detailOpen, true);

  // Ctrl+click adding C and then Ctrl+click removing C falls back cleanly to B (never leaves deselected C as selectedId)
  toggleSelectionItem(s, "c");
  assert.equal(s.selectedId, "c");
  assert.deepEqual([...s.selectedIds], ["b", "c"]);

  toggleSelectionItem(s, "c");
  assert.equal(s.selectedId, "b");
  assert.deepEqual([...s.selectedIds], ["b"]);
  assert.equal(s.rangeAnchorId, "b");
  assert.equal(s.detailOpen, true);

  // Removing the last selected item clears anchor and closes properties
  toggleSelectionItem(s, "b");
  assert.equal(s.selectedId, null);
  assert.equal(s.selectedIds.size, 0);
  assert.equal(s.rangeAnchorId, null);
  assert.equal(s.detailOpen, false);
});

test("multi-select, range selection, and pruning repair primary/anchor and close properties only when empty", () => {
  const s = emptySelection();

  // Multi-select (e.g. paste/move) preserves open properties and pins valid primary + anchor
  setSingleSelection(s, "r1", { openDetail: true });
  setMultiSelection(s, ["r2", "r3", "r2"]);
  assert.equal(s.selectedId, "r2");
  assert.deepEqual([...s.selectedIds], ["r2", "r3"]);
  assert.equal(s.detailOpen, true);

  // Range select focuses the active end while keeping rangeAnchorId at the anchor
  assert.equal(selectRangeInOrder(s, ["r1", "r2", "r3", "r4"], "r2", "r4"), true);
  assert.equal(s.selectedId, "r4");
  assert.equal(s.rangeAnchorId, "r2");
  assert.deepEqual([...s.selectedIds], ["r2", "r3", "r4"]);

  // Pruning the primary item and anchor keeps surviving items selected and properties open
  assert.equal(pruneSelection(s, (id) => id === "r4" || id === "r2"), true);
  assert.equal(s.selectedId, "r3");
  assert.equal(s.rangeAnchorId, "r3");
  assert.deepEqual([...s.selectedIds], ["r3"]);
  assert.equal(s.detailOpen, true);

  // Pruning the remaining item clears everything including detailOpen
  assert.equal(pruneSelection(s, (id) => id === "r3"), true);
  assert.equal(s.selectedId, null);
  assert.equal(s.selectedIds.size, 0);
  assert.equal(s.rangeAnchorId, null);
  assert.equal(s.detailOpen, false);

  // Explicit clearSelectionState always closes properties
  setSingleSelection(s, "r1", { openDetail: true });
  clearSelectionState(s);
  assert.equal(s.detailOpen, false);
  assert.equal(s.selectedId, null);
});
