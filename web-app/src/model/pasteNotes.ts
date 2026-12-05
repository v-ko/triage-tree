/**
 * Parse Pamet-style multi-note clipboard text (blocks separated by blank lines `\n\n`)
 * and resolve the target parent node in the TriageTree hierarchy.
 */

export const LARGE_PASTE_CONFIRM_THRESHOLD = 100;

export interface PasteTargetResolutionInput {
  detailId: string | null;
  reviewMode: boolean;
  reviewId: string | null;
  selectedId: string | null;
  isValidTreeParent: (id: string) => boolean;
}

/**
 * Split raw clipboard text into trimmed non-empty note blocks delimited by blank lines
 * (`\n\n`, `\r\n\r\n`, or lines containing only spaces/tabs), matching Pamet's paste behavior.
 * Single newlines inside a block are preserved (line 1 = title, remaining lines = note body).
 */
export function parsePastedNoteBlocks(rawText: string): string[] {
  if (!rawText) return [];
  return rawText
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Resolve which tree node should receive pasted items as children.
 * Returns `null` when nothing eligible is selected (meaning paste at tree root).
 */
export function resolvePasteTargetParentId(input: PasteTargetResolutionInput): string | null {
  if (input.reviewMode && input.reviewId && input.isValidTreeParent(input.reviewId)) {
    return input.reviewId;
  }
  if (input.selectedId && input.isValidTreeParent(input.selectedId)) {
    return input.selectedId;
  }
  if (input.detailId && input.isValidTreeParent(input.detailId)) {
    return input.detailId;
  }
  return null;
}
