export interface ShortcutKeyEvent {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  code: string;
}

/**
 * Match an ASCII letter shortcut across Latin layouts (by logical key, so Dvorak/Colemak
 * remappings stay intact) and non-Latin layouts like Cyrillic (by physical QWERTY code).
 */
export function matchesLetterKey(
  e: Pick<ShortcutKeyEvent, "key" | "code">,
  letter: string
): boolean {
  const lower = letter.toLowerCase();
  const code = `Key${lower.toUpperCase()}`;
  return e.key.toLowerCase() === lower || (e.code === code && !/^[a-z]$/i.test(e.key));
}

/**
 * Match a plain single-letter shortcut (no Ctrl/Meta/Alt) across Latin and non-Latin layouts.
 */
export function isPlainLetterShortcut(e: ShortcutKeyEvent, letter: string): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  return matchesLetterKey(e, letter);
}

/**
 * Detect Ctrl+S / Cmd+S across Latin and non-Latin keyboard layouts,
 * ignoring Alt/Shift combos and remapped Latin keys on physical KeyS.
 */
export function isSaveShortcut(e: ShortcutKeyEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return false;
  return matchesLetterKey(e, "s");
}

/**
 * Detect the N / Shift+N shortcut to create a new child item across Latin and
 * non-Latin keyboard layouts, while ignoring Ctrl/Meta/Alt combos and remapped
 * Latin letters on physical KeyN (e.g. Dvorak 'b').
 */
export function isNewItemShortcut(e: ShortcutKeyEvent): boolean {
  return isPlainLetterShortcut(e, "n");
}

/**
 * Parse a 0–9 digit shortcut across layouts (including layouts like AZERTY/Czech
 * where unshifted top-row Digit0–Digit9 keys emit symbols or accented letters).
 */
export function parseDigitShortcut(e: ShortcutKeyEvent): number | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (/^[0-9]$/.test(e.key)) return Number(e.key);
  if (!e.shiftKey && !/^[a-z]$/i.test(e.key)) {
    const match = /^Digit([0-9])$/.exec(e.code);
    if (match) return Number(match[1]);
  }
  return null;
}
