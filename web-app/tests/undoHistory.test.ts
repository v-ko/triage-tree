import assert from "node:assert/strict";
import test from "node:test";
import {
  formatActionLabel,
  isRedoShortcut,
  isUndoShortcut,
  pushUndoEntry,
  pushUndoEntryWithReceipt,
  rollbackUndoPush,
  rollbackUndoStacks,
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

test("rollbackUndoPush accurately reverses pushed, coalesced rename, and Escape-cancel mutations without erasing prior history", () => {
  const older: UndoEntry = {
    id: "u0",
    actionKey: "renameItem",
    label: "Rename item",
    delta: { x1: ["x1", { title: "Old" }, { title: "New" }] },
  };
  const createBlank: UndoEntry = {
    id: "u1",
    actionKey: "addTreeItem",
    label: "Create item",
    delta: { n1: ["n1", {}, { id: "n1", type_name: "Note", content: {} }] },
  };

  // 1. Failed coalesced inline rename restores the acknowledged blank-create entry
  let stack: UndoEntry[] = [older, createBlank];
  const renameRes = pushUndoEntryWithReceipt(stack, {
    id: "u2",
    actionKey: "finishInlineEdit",
    label: "Rename item",
    delta: { n1: ["n1", { content: {} }, { content: { text: "Draft" } }] },
  });
  assert.equal(renameRes.receipt.kind, "coalesced");
  const afterFailedRename = rollbackUndoPush(renameRes.stack, renameRes.receipt);
  assert.equal(afterFailedRename.length, 2);
  assert.deepEqual(afterFailedRename[1].delta.n1[2], { id: "n1", type_name: "Note", content: {} });

  // 2. Failed Escape-cancel restores the acknowledged create entry at its original index even if newer entries exist
  const cancelRes = pushUndoEntryWithReceipt(stack, {
    id: "u3",
    actionKey: "finishInlineEdit",
    label: "Rename item",
    delta: { n1: ["n1", { id: "n1", type_name: "Note", content: {} }, {}] },
  });
  assert.equal(cancelRes.receipt.kind, "cancelled_create");
  assert.deepEqual(cancelRes.stack.map((e) => e.id), ["u0"]);
  const newer: UndoEntry = {
    id: "u4",
    actionKey: "renameItem",
    label: "Rename item",
    delta: { x2: ["x2", { title: "A" }, { title: "B" }] },
  };
  const afterFailedCancel = rollbackUndoPush([...cancelRes.stack, newer], cancelRes.receipt);
  assert.deepEqual(afterFailedCancel.map((e) => e.id), ["u0", "u1", "u4"]);

  // 3. Coalesced rollback with readEntity preserves acknowledged subsequent edits (e.g. A fails after B acked)
  const afterA = pushUndoEntryWithReceipt(stack, {
    id: "u-a",
    actionKey: "finishInlineEdit",
    label: "Rename item",
    delta: { n1: ["n1", { content: {} }, { content: { text: "A" } }] },
  });
  const afterB = pushUndoEntryWithReceipt(afterA.stack, {
    id: "u-b",
    actionKey: "finishInlineEdit",
    label: "Rename item",
    delta: { n1: ["n1", { content: { text: "A" } }, { content: { text: "B" } }] },
  });
  const rebuilt = rollbackUndoStacks(afterB.stack, [], afterA.receipt, {
    readEntity: (id) =>
      id === "n1" ? { id: "n1", type_name: "Note", content: { text: "B" } } : null,
  });
  assert.deepEqual(rebuilt.undoStack[1].delta.n1[2], {
    id: "n1",
    type_name: "Note",
    content: { text: "B" },
  });

  // 4. Failed user push restores cleared redoStack; failed undo/redo pushes move entries back
  const pushedRes = pushUndoEntryWithReceipt([older], newer);
  assert.equal(pushedRes.receipt.kind, "pushed");
  const restoredRedo = rollbackUndoStacks(pushedRes.stack, [], {
    ...pushedRes.receipt,
    prevRedoStack: [createBlank],
  });
  assert.deepEqual(restoredRedo.undoStack.map((e) => e.id), ["u0"]);
  assert.deepEqual(restoredRedo.redoStack.map((e) => e.id), ["u1"]);

  const afterFailedUndo = rollbackUndoStacks([older], [createBlank], {
    kind: "undid",
    undoEntry: createBlank,
    redoEntryId: createBlank.id,
  });
  assert.deepEqual(afterFailedUndo.undoStack.map((e) => e.id), ["u0", "u1"]);
  assert.deepEqual(afterFailedUndo.redoStack, []);

  const afterFailedRedo = rollbackUndoStacks([older, createBlank], [], {
    kind: "redid",
    redoEntry: createBlank,
    undoEntryId: createBlank.id,
  });
  assert.deepEqual(afterFailedRedo.undoStack.map((e) => e.id), ["u0"]);
  assert.deepEqual(afterFailedRedo.redoStack.map((e) => e.id), ["u1"]);
});
