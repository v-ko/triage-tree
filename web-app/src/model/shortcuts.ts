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
 * Detect the N / Shift+N shortcut to create a new child item across Latin and
 * non-Latin keyboard layouts, while ignoring Ctrl/Meta/Alt combos and remapped
 * Latin letters on physical KeyN (e.g. Dvorak 'b').
 */
export function isNewItemShortcut(e: ShortcutKeyEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  return matchesLetterKey(e, "n");
}
