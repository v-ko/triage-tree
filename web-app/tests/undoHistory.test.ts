import assert from "node:assert/strict";
import test from "node:test";
import {
  formatActionLabel,
  isRedoShortcut,
  isUndoShortcut,
  pushUndoEntry,
  type UndoEntry,
} from "../src/model/undoHistory.ts";

test("undo stack coalesces inline creation, cancels empty Escape, caps history, and detects shortcuts", () => {
  // Action label mapping + custom override + fallback
  assert.equal(formatActionLabel("[user]deleteSelectedTreeItems"), "Delete items");
  assert.equal(formatActionLabel("[user]acceptSuggestion", "Move note into UI"), "Move note into UI");
  assert.equal(formatActionLabel("[user]customFancyAction"), "Custom fancy action");

  // Creating a blank item then finishing inline edit folds into a single undoable create
  let stack: UndoEntry[] = [];
  stack = pushUndoEntry(stack, {
    id: "u1",
    actionKey: "addTreeItem",
    label: "Create item",
    delta: { n1: ["n1", {}, { id: "n1", type_name: "Note", content: {} }] },
  });
  stack = pushUndoEntry(stack, {
    id: "u2",
    actionKey: "finishInlineEdit",
    label: "Rename item",
    delta: { n1: ["n1", { content: {} }, { content: { text: "Buy milk" } }] },
  });
  assert.equal(stack.length, 1);
  assert.equal(stack[0].id, "u1");
  assert.deepEqual(stack[0].delta.n1[2], {
    id: "n1",
    type_name: "Note",
    content: { text: "Buy milk" },
  });

  // Creating a blank item then Escape-cancelling (delete) pops the blank create off the stack
  stack = pushUndoEntry(stack, {
    id: "u3",
    actionKey: "addTreeItem",
    label: "Create item",
    delta: { n2: ["n2", {}, { id: "n2", type_name: "Note", content: {} }] },
  });
  assert.equal(stack.length, 2);
  stack = pushUndoEntry(stack, {
    id: "u4",
    actionKey: "finishInlineEdit",
    label: "Rename item",
    delta: { n2: ["n2", { id: "n2", type_name: "Note", content: {} }, {}] },
  });
  assert.equal(stack.length, 1);
  assert.equal(stack[0].id, "u1");

  // Stack enforces maxEntries cap
  for (let i = 0; i < 5; i++) {
    stack = pushUndoEntry(
      stack,
      {
        id: `cap-${i}`,
        actionKey: "stepTomatoes",
        label: "Update tomatoes",
        delta: { t1: ["t1", { tomatoes: i }, { tomatoes: i + 1 }] },
      },
      3
    );
  }
  assert.equal(stack.length, 3);
  assert.deepEqual(
    stack.map((e) => e.id),
    ["cap-2", "cap-3", "cap-4"]
  );

  // Undo/Redo shortcut detection across Latin & Cyrillic layouts
  assert.equal(
    isUndoShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "z", code: "KeyZ" }),
    true
  );
  assert.equal(
    isUndoShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "з", code: "KeyZ" }),
    true
  );
  assert.equal(
    isUndoShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, key: "Z", code: "KeyZ" }),
    false
  );
  assert.equal(
    isRedoShortcut({ ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, key: "Z", code: "KeyZ" }),
    true
  );
  assert.equal(
    isRedoShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "y", code: "KeyY" }),
    true
  );
  assert.equal(
    isRedoShortcut({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: "ъ", code: "KeyY" }),
    true
  );
});
