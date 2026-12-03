import assert from "node:assert/strict";
import test from "node:test";
import {
  formatItemChatRef,
  formatItemsChatRef,
  isCopyShortcut,
  resolveCopyTargetIds,
} from "../src/model/itemRef.ts";

test("item ref formatting, selection resolution, and Ctrl+C detection", () => {
  // Single issue nested under a project and folder formats inline for agent chat paste
  assert.equal(
    formatItemChatRef({
      id: "wuoxagh0",
      kind: "issue",
      title: "Selected item copy to clipboard (for agent chat ref paste)",
      ancestors: ["Triage tree", "Features"],
    }),
    "TriageTree issue `wuoxagh0`: **Selected item copy to clipboard (for agent chat ref paste)** (Triage tree › Features)"
  );

  // Root project omits empty path; buffer & archived items include location/state tags; note includes path/URL
  assert.equal(
    formatItemChatRef({
      id: "proj1",
      kind: "project",
      title: "Triage tree",
      ancestors: [],
    }),
    "TriageTree project `proj1`: **Triage tree**"
  );
  assert.equal(
    formatItemChatRef({
      id: "note1",
      kind: "note",
      title: "Design doc",
      ancestors: [],
      inBuffer: true,
      url: "https://example.com/design",
    }),
    "TriageTree note `note1`: **Design doc** (Buffer) — https://example.com/design"
  );
  assert.equal(
    formatItemChatRef({
      id: "old1",
      kind: "issue",
      title: "Old task\nwith newline",
      ancestors: ["Triage tree"],
      archived: true,
    }),
    "TriageTree issue `old1`: **Old task with newline** (Triage tree · archived)"
  );

  // Multiple selected items render as a Markdown bullet list
  assert.equal(
    formatItemsChatRef([
      { id: "a", kind: "issue", title: "First", ancestors: ["Proj"] },
      { id: "b", kind: "folder", title: "Second", ancestors: [] },
    ]),
    "- TriageTree issue `a`: **First** (Proj)\n- TriageTree folder `b`: **Second**"
  );

  // Selection resolution prioritizes open DetailPane, then Review Mode, then visual tree order
  const existing = new Set(["r1", "r2", "r3", "buf1"]);
  const hasNode = (id: string) => existing.has(id);

  assert.deepEqual(
    resolveCopyTargetIds({
      detailId: "buf1",
      reviewMode: false,
      reviewId: null,
      selectedIds: ["r1", "r2"],
      selectedId: "r1",
      visibleRowIds: ["r1", "r2", "r3"],
      hasNode,
    }),
    ["buf1"]
  );
  assert.deepEqual(
    resolveCopyTargetIds({
      detailId: null,
      reviewMode: true,
      reviewId: "r2",
      selectedIds: ["r1"],
      selectedId: "r1",
      visibleRowIds: ["r1", "r2", "r3"],
      hasNode,
    }),
    ["r2"]
  );
  assert.deepEqual(
    resolveCopyTargetIds({
      detailId: null,
      reviewMode: false,
      reviewId: null,
      selectedIds: ["r3", "r1", "missing"],
      selectedId: "r3",
      visibleRowIds: ["r1", "r2", "r3"],
      hasNode,
    }),
    ["r1", "r3"]
  );

  // Copy shortcut matches Latin Ctrl/Cmd+C and Cyrillic KeyC, while ignoring Shift/Alt/Dvorak J
  assert.equal(
    isCopyShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "c", code: "KeyC" }),
    true
  );
  assert.equal(
    isCopyShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "ц", code: "KeyC" }),
    true
  );
  assert.equal(
    isCopyShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, key: "C", code: "KeyC" }),
    false
  );
  assert.equal(
    isCopyShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "j", code: "KeyC" }),
    false
  );
});
