import assert from "node:assert/strict";
import test from "node:test";
import {
  isNewItemShortcut,
  isPlainLetterShortcut,
  isSaveShortcut,
  parseDigitShortcut,
} from "../src/model/shortcuts.ts";

test("plain letter shortcuts match across Latin and non-Latin layouts without colliding with remapped Latin keys or modifiers", () => {
  const base = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };

  // Latin QWERTY (lowercase & Shift/CapsLock) and remapped Latin (e.g. Dvorak 'n' on KeyL, 'e' on KeyD)
  assert.equal(isNewItemShortcut({ ...base, key: "n", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, shiftKey: true, key: "N", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, key: "n", code: "KeyL" }), true);
  assert.equal(isPlainLetterShortcut({ ...base, key: "e", code: "KeyD" }, "e"), true);

  // Non-Latin layouts on physical KeyN / KeyE (Bulgarian Phonetic, BDS, Russian)
  assert.equal(isNewItemShortcut({ ...base, key: "н", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, shiftKey: true, key: "Н", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, key: "г", code: "KeyN" }), true);
  assert.equal(isNewItemShortcut({ ...base, key: "т", code: "KeyN" }), true);
  assert.equal(isPlainLetterShortcut({ ...base, key: "е", code: "KeyE" }, "e"), true);
  assert.equal(isPlainLetterShortcut({ ...base, key: "у", code: "KeyE" }, "e"), true);

  // Remapped Latin key on the physical key (e.g. Dvorak 'b' on KeyN, Colemak 'f' on KeyE) must not collide
  assert.equal(isNewItemShortcut({ ...base, key: "b", code: "KeyN" }), false);
  assert.equal(isPlainLetterShortcut({ ...base, key: "f", code: "KeyE" }, "e"), false);
  assert.equal(isNewItemShortcut({ ...base, key: "к", code: "KeyK" }), false);

  // Modifier combinations (Ctrl/Meta/Alt) must never trigger plain letter shortcuts
  assert.equal(isNewItemShortcut({ ...base, ctrlKey: true, key: "n", code: "KeyN" }), false);
  assert.equal(isNewItemShortcut({ ...base, metaKey: true, key: "н", code: "KeyN" }), false);
  assert.equal(isPlainLetterShortcut({ ...base, altKey: true, key: "е", code: "KeyE" }, "e"), false);
});

test("Ctrl+S / Cmd+S save shortcut works across layouts and ignores Shift/Alt/remapped Latin keys", () => {
  const ctrl = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
  const meta = { ctrlKey: false, metaKey: true, shiftKey: false, altKey: false };

  // Latin (lowercase, CapsLock uppercase, Dvorak remapped 's' on Semicolon) and macOS Cmd+S
  assert.equal(isSaveShortcut({ ...ctrl, key: "s", code: "KeyS" }), true);
  assert.equal(isSaveShortcut({ ...ctrl, key: "S", code: "KeyS" }), true);
  assert.equal(isSaveShortcut({ ...ctrl, key: "s", code: "Semicolon" }), true);
  assert.equal(isSaveShortcut({ ...meta, key: "s", code: "KeyS" }), true);

  // Non-Latin Cyrillic layouts on physical KeyS (Bulgarian Phonetic 'с', BDS 'я', Russian 'ы')
  assert.equal(isSaveShortcut({ ...ctrl, key: "с", code: "KeyS" }), true);
  assert.equal(isSaveShortcut({ ...ctrl, key: "я", code: "KeyS" }), true);
  assert.equal(isSaveShortcut({ ...meta, key: "ы", code: "KeyS" }), true);

  // Must not fire without Ctrl/Meta, with Shift/Alt, or when a Latin layout remaps physical KeyS (e.g. Dvorak 'o')
  assert.equal(isSaveShortcut({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, key: "s", code: "KeyS" }), false);
  assert.equal(isSaveShortcut({ ...ctrl, shiftKey: true, key: "S", code: "KeyS" }), false);
  assert.equal(isSaveShortcut({ ...ctrl, altKey: true, key: "s", code: "KeyS" }), false);
  assert.equal(isSaveShortcut({ ...ctrl, key: "o", code: "KeyS" }), false);
});

test("digit shortcuts parse across QWERTY, AZERTY/Czech unshifted top row, and Numpad without colliding with modifiers", () => {
  const base = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };

  assert.equal(parseDigitShortcut({ ...base, key: "5", code: "Digit5" }), 5);
  assert.equal(parseDigitShortcut({ ...base, key: "0", code: "Numpad0" }), 0);
  // AZERTY / Czech unshifted top row (symbols / accented letters) and shifted digit
  assert.equal(parseDigitShortcut({ ...base, key: '"', code: "Digit3" }), 3);
  assert.equal(parseDigitShortcut({ ...base, key: "ě", code: "Digit2" }), 2);
  assert.equal(parseDigitShortcut({ ...base, shiftKey: true, key: "3", code: "Digit3" }), 3);

  // Shifted symbol on QWERTY (#) and Ctrl+digit tab switching must not match
  assert.equal(parseDigitShortcut({ ...base, shiftKey: true, key: "#", code: "Digit3" }), null);
  assert.equal(parseDigitShortcut({ ...base, ctrlKey: true, key: "3", code: "Digit3" }), null);
});
