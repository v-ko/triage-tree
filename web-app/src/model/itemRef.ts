export type ItemRefKind = "project" | "folder" | "periodic" | "issue" | "note";

export interface ItemRefInput {
  id: string;
  kind: ItemRefKind;
  title: string;
  ancestors: string[];
  inBuffer?: boolean;
  archived?: boolean;
  url?: string;
  filePath?: string | null;
}

export interface CopyTargetResolutionInput {
  detailId: string | null;
  reviewMode: boolean;
  reviewId: string | null;
  selectedIds: Iterable<string>;
  selectedId: string | null;
  visibleRowIds: string[];
  hasNode: (id: string) => boolean;
}

function cleanSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const KIND_LABELS: Record<ItemRefKind, string> = {
  project: "Project",
  folder: "Folder",
  periodic: "Periodic",
  issue: "Issue",
  note: "Note",
};

/**
 * Format a single TriageTree node as a concise reference suitable
 * for pasting directly into an agent chat prompt.
 */
export function formatItemChatRef(item: ItemRefInput): string {
  const title = cleanSingleLine(item.title) || "Untitled";
  const ancestors = item.ancestors.map(cleanSingleLine).filter(Boolean);

  const locParts: string[] = [];
  if (item.inBuffer) {
    locParts.push("Buffer");
  } else if (ancestors.length > 0) {
    locParts.push(ancestors.join(" › "));
  }
  if (item.archived) {
    locParts.push("archived");
  }

  let ref = `${KIND_LABELS[item.kind]} id: ${item.id} — ${title}`;
  if (locParts.length > 0) {
    ref += ` (${locParts.join(" · ")})`;
  }

  if (item.kind === "note") {
    const filePath = item.filePath?.trim() || "";
    const url = item.url?.trim() || "";
    if (filePath && filePath !== title) {
      ref += ` — ${filePath}`;
    } else if (url && url !== title) {
      ref += ` — ${url}`;
    }
  }

  return ref;
}

/**
 * Format one or more TriageTree nodes for clipboard copy.
 * Multiple items are separated by blank lines with no bullet prefix.
 */
export function formatItemsChatRef(items: ItemRefInput[]): string {
  if (items.length === 0) return "";
  return items.map((item) => formatItemChatRef(item)).join("\n\n");
}

/**
 * Resolve which node IDs should be copied for the current UI selection state.
 * Priority: open DetailPane item > Review Mode item > Tree selection (visual order).
 */
export function resolveCopyTargetIds(input: CopyTargetResolutionInput): string[] {
  if (input.detailId && input.hasNode(input.detailId)) {
    return [input.detailId];
  }
  if (input.reviewMode && input.reviewId && input.hasNode(input.reviewId)) {
    return [input.reviewId];
  }

  const selectedSet = new Set(input.selectedIds);
  if (selectedSet.size > 0) {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of input.visibleRowIds) {
      if (selectedSet.has(id) && !seen.has(id) && input.hasNode(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const id of selectedSet) {
      if (!seen.has(id) && input.hasNode(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    if (ordered.length > 0) return ordered;
  }

  if (input.selectedId && input.hasNode(input.selectedId)) {
    return [input.selectedId];
  }

  return [];
}

/**
 * Detect Ctrl+C / Cmd+C across both Latin and non-Latin (e.g. Cyrillic) keyboard layouts
 * without colliding with remapped Latin layouts like Dvorak.
 */
export function isCopyShortcut(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  code: string;
}): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return false;
  return e.key.toLowerCase() === "c" || (e.code === "KeyC" && !/^[a-z]$/i.test(e.key));
}
