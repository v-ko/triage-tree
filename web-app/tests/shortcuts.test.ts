import assert from "node:assert/strict";
import test from "node:test";
import { isNewItemShortcut } from "../src/model/shortcuts.ts";

test("N shortcut matches across Latin and non-Latin layouts without colliding with remapped Latin keys or modifiers", () => {
  const base = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };

  // Latin QWERTY (lowercase & Shift/CapsLock) and remapped Latin (e.g. Dvorak 'n' on KeyL)
  assert.equal(isNewItemShortcut({ ...base, key: "n", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, shiftKey: true, key: "N", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, key: "n", code: "KeyL" }), true);

  // Non-Latin layouts on physical KeyN (Bulgarian Phonetic 'н'/'Н', BDS 'г', Russian 'т')
  assert.equal(isNewItemShortcut({ ...base, key: "н", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, shiftKey: true, key: "Н", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, key: "г", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, key: "т", code: "KeyN" }), true);

  // Remapped Latin key on physical KeyN (e.g. Dvorak 'b') and non-N Cyrillic keys must not match
  assert.equal(isNewItemShortcut({ ...base, key: "b", code: "KeyN" }), false);
  assert.equal(isNewItemShortcut({ ...base, key: "к", code: "KeyK" }), false);

  // Modifier combinations (Ctrl/Meta/Alt) must never trigger N
  assert.equal(isNewItemShortcut({ ...base, ctrlKey: true, key: "n", code: "KeyN" }), false);
  assert.equal(isNewItemShortcut({ ...base, metaKey: true, key: "н", code: "KeyN" }), false);
  assert.equal(isNewItemShortcut({ ...base, altKey: true, key: "н", code: "KeyN" }), false);
});
