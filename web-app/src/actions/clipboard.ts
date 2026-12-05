import type { AppViewState, TreeNodeViewState } from "../AppViewState";
import { noteActions } from "./notes";
import { treeActions } from "./tree";
import { BUFFER_ROOT_ID } from "../model/TaskItem";
import {
  formatItemsChatRef,
  type ItemRefInput,
  type ItemRefKind,
  resolveCopyTargetIds,
} from "../model/itemRef";
import {
  LARGE_PASTE_CONFIRM_THRESHOLD,
  parsePastedNoteBlocks,
  resolvePasteTargetParentId,
} from "../model/pasteNotes";

function nodeToRefInput(state: AppViewState, node: TreeNodeViewState): ItemRefInput {
  const kind: ItemRefKind =
    node.nodeKind === "folder"
      ? node.isPeriodicSelf
        ? "periodic"
        : node.isProject
          ? "project"
          : "folder"
      : node.nodeKind === "note"
        ? "note"
        : "issue";

  return {
    id: node.id,
    kind,
    title: node.title,
    ancestors: state.getAncestorChain(node.parentId),
    inBuffer: node.parentId === BUFFER_ROOT_ID,
    archived: node.isArchivedSelf,
    url: node.nodeKind === "note" ? node.url : undefined,
    filePath: node.nodeKind === "note" ? node.filePath : undefined,
  };
}

export function getSelectedCopyIds(state: AppViewState): string[] {
  return resolveCopyTargetIds({
    detailId: state.detailId,
    reviewMode: state.reviewMode,
    reviewId: state.reviewId,
    selectedIds: state.selectedIds,
    selectedId: state.selectedId,
    visibleRowIds: state.visibleTreeRows.map((r) => r.item.id),
    hasNode: (id) => Boolean(state.getTreeNode(id)),
  });
}

export function getContextMenuCopyIds(state: AppViewState, clickedItemId: string): string[] {
  if (state.selectedIds.has(clickedItemId) && state.selectedIds.size > 1) {
    const ids = resolveCopyTargetIds({
      detailId: null,
      reviewMode: false,
      reviewId: null,
      selectedIds: state.selectedIds,
      selectedId: clickedItemId,
      visibleRowIds: state.visibleTreeRows.map((r) => r.item.id),
      hasNode: (id) => Boolean(state.getTreeNode(id)),
    });
    if (ids.length > 0) return ids;
  }
  return state.getTreeNode(clickedItemId) ? [clickedItemId] : [];
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. non-secure context or clipboard permission error)
    }
  }

  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  const prevFocus = document.activeElement as HTMLElement | null;
  try {
    textarea.focus();
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
    prevFocus?.focus?.();
  }
}

export async function copyItemRefsToClipboard(
  state: AppViewState,
  ids: string[]
): Promise<boolean> {
  const uniqueNodes: TreeNodeViewState[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = state.getTreeNode(id);
    if (node) uniqueNodes.push(node);
  }
  if (uniqueNodes.length === 0) return false;

  const text = formatItemsChatRef(uniqueNodes.map((n) => nodeToRefInput(state, n)));
  const ok = await copyTextToClipboard(text);
  if (ok) {
    const label =
      uniqueNodes.length === 1
        ? `Copied ref: ${uniqueNodes[0].title || uniqueNodes[0].id}`
        : `Copied ${uniqueNodes.length} item refs`;
    noteActions.setStatusBanner(state, { kind: "info", message: label }, 2200);
  } else {
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: "Could not copy item reference to clipboard." },
      4000
    );
  }
  return ok;
}

export function getPasteTargetParentId(state: AppViewState): string | null {
  return resolvePasteTargetParentId({
    detailId: state.detailId,
    reviewMode: state.reviewMode,
    reviewId: state.reviewId,
    selectedId: state.selectedId,
    isValidTreeParent: (id) => {
      const node = state.getTreeNode(id);
      return Boolean(node && node.parentId !== BUFFER_ROOT_ID && !node.isArchivedSelf);
    },
  });
}

export function pasteTextAsChildItems(
  state: AppViewState,
  rawText: string,
  targetParentId: string | null = getPasteTargetParentId(state)
): number {
  const blocks = parsePastedNoteBlocks(rawText);
  if (blocks.length === 0) return 0;

  if (
    blocks.length > LARGE_PASTE_CONFIRM_THRESHOLD &&
    typeof window !== "undefined" &&
    !window.confirm(`Paste ${blocks.length} items as child notes?`)
  ) {
    return 0;
  }

  const created = treeActions.pasteNotesAsChildren(state, blocks, targetParentId);
  if (created.length === 0) return 0;

  const parentNode = targetParentId ? state.getTreeNode(targetParentId) : null;
  const countLabel = `${created.length} ${created.length === 1 ? "item" : "items"}`;
  const msg = parentNode
    ? `Pasted ${countLabel} under "${parentNode.title || parentNode.id}"`
    : `Pasted ${countLabel}`;
  noteActions.setStatusBanner(state, { kind: "info", message: msg }, 2600);
  return created.length;
}

export async function pasteClipboardAsChildItems(
  state: AppViewState,
  targetParentId: string | null = getPasteTargetParentId(state)
): Promise<number> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: "Clipboard read unavailable — press Ctrl+V instead." },
      4000
    );
    return 0;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (!text.trim()) {
      noteActions.setStatusBanner(
        state,
        { kind: "info", message: "Clipboard has no text to paste." },
        2400
      );
      return 0;
    }
    return pasteTextAsChildItems(state, text, targetParentId);
  } catch {
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: "Could not read clipboard — press Ctrl+V instead." },
      4000
    );
    return 0;
  }
}
