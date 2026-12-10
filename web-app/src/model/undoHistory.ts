import type { DeltaData } from "sivkit/model/Delta";

export const MAX_UNDO_ENTRIES = 50;

export interface UndoEntry {
  id: string;
  actionKey: string;
  label: string;
  delta: DeltaData;
}

const ACTION_LABELS: Record<string, string> = {
  addTreeItem: "Create item",
  pasteNotesAsChildren: "Paste child items",
  finishInlineEdit: "Rename item",
  deleteItem: "Delete item",
  deleteSelectedTreeItems: "Delete items",
  moveItemsToTree: "Move items",
  moveItemsToBuffer: "Move to Buffer",
  saveDetailDraft: "Edit details",
  setIssueStatus: "Change status",
  setDoneState: "Toggle done",
  setRejectedState: "Toggle rejected",
  toggleReadyItem: "Toggle ready",
  toggleDoneItem: "Toggle done",
  toggleRejectItem: "Toggle rejected",
  toggleFreezeItem: "Toggle freeze",
  toggleFreezeSelected: "Toggle freeze",
  toggleHotItem: "Toggle hot",
  toggleHotSelected: "Toggle hot",
  togglePrivateItem: "Toggle private",
  togglePrivateSelected: "Toggle private",
  togglePeriodicSelected: "Toggle periodic",
  spawnCurrentPeriodicOccurrence: "Spawn current occurrence",
  spawnNextPeriodicOccurrence: "Spawn next occurrence",
  setDueDate: "Set leeway",
  setImportance: "Set importance",
  setImportanceSelected: "Set importance",
  rescaleImportances: "Rescale importance",
  setTomatoes: "Update tomatoes",
  stepTomatoes: "Update tomatoes",
  addDependency: "Add blocker",
  removeDependency: "Remove blocker",
  applyLinkingDep: "Add blocker",
  setArchivedState: "Archive item",
  archiveSettled: "Archive settled",
  convertItemKind: "Change item kind",
  addBufferNote: "Add buffer note",
  addNote: "Attach note",
  deleteNote: "Delete note",
  addComment: "Add comment",
  updateComment: "Edit comment",
  deleteComment: "Delete comment",
  reparentNote: "Move note",
  reorderBufferNote: "Reorder buffer note",
  moveBufferNoteToTree: "Move note to tree",
  moveAgent: "Move agent",
  assignSelfToItem: "Assign to self",
  unassignItem: "Unassign item",
  unparkAgent: "Unpark agent",
  dismissAgentPending: "Hide next action",
  restoreAgentPending: "Show next action",
  acceptSuggestion: "Accept suggestion",
  declineSuggestion: "Decline suggestion",
  updateSuggestionEntity: "Edit suggestion",
  addColumn: "Add Kanban column",
  renameColumn: "Rename Kanban column",
  moveColumn: "Move Kanban column",
  deleteColumn: "Delete Kanban column",
  addCard: "Add Kanban card",
  addOrMoveTaskCard: "Move Kanban card",
  addTaskToSelectedColumn: "Add to Kanban",
  renameCard: "Rename Kanban card",
  moveCard: "Move Kanban card",
  completeCard: "Mark Kanban item done",
  deleteCard: "Delete Kanban card",
};

export function extractActionKey(actionName: string): string {
  const idx = actionName.indexOf("]");
  return idx >= 0 ? actionName.slice(idx + 1) : actionName;
}

export function formatActionLabel(actionName: string, overrideLabel?: string | null): string {
  const custom = (overrideLabel || "").trim();
  if (custom) return custom;
  const key = extractActionKey(actionName);
  if (ACTION_LABELS[key]) return ACTION_LABELS[key];
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  if (!spaced) return "Edit";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function isComponentEmpty(comp: Record<string, any> | null | undefined): boolean {
  return !comp || Object.keys(comp).length === 0;
}

function isDeltaDataEmpty(data: DeltaData): boolean {
  for (const [, oldState, newState] of Object.values(data)) {
    if (!isComponentEmpty(oldState) || !isComponentEmpty(newState)) return false;
  }
  return true;
}

function singleCreatedEntityId(deltaData: DeltaData): string | null {
  const keys = Object.keys(deltaData);
  if (keys.length !== 1) return null;
  const [, rev, fwd] = deltaData[keys[0]];
  return isComponentEmpty(rev) && Boolean(fwd && Object.prototype.hasOwnProperty.call(fwd, "id"))
    ? keys[0]
    : null;
}

export type UndoPushReceipt =
  | { kind: "noop" }
  | { kind: "pushed"; id: string; prevRedoStack?: UndoEntry[] }
  | {
      kind: "coalesced";
      id: string;
      entityId: string;
      prevEntry: UndoEntry;
      prevRedoStack?: UndoEntry[];
    }
  | {
      kind: "cancelled_create";
      removedEntry: UndoEntry;
      removedIndex: number;
      prevRedoStack?: UndoEntry[];
    }
  | { kind: "undid"; undoEntry: UndoEntry; redoEntryId: string }
  | { kind: "redid"; redoEntry: UndoEntry; undoEntryId: string };

/**
 * Append a new user delta to the undo stack, coalescing `finishInlineEdit`
 * immediately after `addTreeItem` for the same newly created entity (and
 * dropping the entry entirely if Escape-cancel deletes the brand-new entity),
 * returning a receipt that can reverse the exact stack change if push fails.
 */
export function pushUndoEntryWithReceipt(
  stack: readonly UndoEntry[],
  entry: UndoEntry,
  maxEntries: number = MAX_UNDO_ENTRIES
): { stack: UndoEntry[]; receipt: UndoPushReceipt } {
  const incomingData = structuredClone(entry.delta);
  if (isDeltaDataEmpty(incomingData)) {
    return { stack: [...stack], receipt: { kind: "noop" } };
  }

  const prev = stack.length > 0 ? stack[stack.length - 1] : null;
  if (prev && prev.actionKey === "addTreeItem" && entry.actionKey === "finishInlineEdit") {
    const createdId = singleCreatedEntityId(prev.delta);
    const incomingKeys = Object.keys(incomingData);
    if (createdId && incomingKeys.length === 1 && incomingKeys[0] === createdId) {
      const [, prevRev, prevFwd] = prev.delta[createdId];
      const [, nextRev, nextFwd] = incomingData[createdId];
      if (isComponentEmpty(prevRev) && !isComponentEmpty(prevFwd)) {
        // Brand-new entity was immediately deleted (Escape-cancel): cancel out both
        if (isComponentEmpty(nextFwd) && Object.prototype.hasOwnProperty.call(nextRev, "id")) {
          return {
            stack: stack.slice(0, -1),
            receipt: {
              kind: "cancelled_create",
              removedEntry: prev,
              removedIndex: stack.length - 1,
            },
          };
        }
        // Brand-new entity was immediately renamed/updated: fold into the initial create
        const mergedFwd: Record<string, any> = { ...prevFwd };
        if (nextRev && typeof nextRev === "object") {
          for (const key of Object.keys(nextRev)) {
            if (!Object.prototype.hasOwnProperty.call(nextFwd, key)) {
              delete mergedFwd[key];
            }
          }
        }
        Object.assign(mergedFwd, nextFwd);
        return {
          stack: [
            ...stack.slice(0, -1),
            {
              ...prev,
              delta: { [createdId]: [createdId, {}, mergedFwd] },
            },
          ],
          receipt: { kind: "coalesced", id: prev.id, entityId: createdId, prevEntry: prev },
        };
      }
    }
  }

  const trimmed =
    stack.length >= maxEntries ? stack.slice(stack.length - maxEntries + 1) : [...stack];
  trimmed.push({ ...entry, delta: incomingData });
  return { stack: trimmed, receipt: { kind: "pushed", id: entry.id } };
}

/**
 * Reverse the exact undo/redo stack transition described by `receipt` when a server push fails.
 */
export function rollbackUndoStacks(
  undoStack: readonly UndoEntry[],
  redoStack: readonly UndoEntry[],
  receipt: UndoPushReceipt,
  opts: {
    maxEntries?: number;
    readEntity?: (entityId: string) => Record<string, any> | null;
  } = {}
): { undoStack: UndoEntry[]; redoStack: UndoEntry[] } {
  const maxEntries = opts.maxEntries ?? MAX_UNDO_ENTRIES;
  const restoreRedoIfCleared = (saved?: UndoEntry[]): UndoEntry[] =>
    redoStack.length === 0 && saved && saved.length > 0 ? [...saved] : [...redoStack];

  if (receipt.kind === "noop") {
    return { undoStack: [...undoStack], redoStack: [...redoStack] };
  }
  if (receipt.kind === "pushed") {
    const idx = undoStack.findIndex((e) => e.id === receipt.id);
    if (idx < 0) return { undoStack: [...undoStack], redoStack: [...redoStack] };
    return {
      undoStack: [...undoStack.slice(0, idx), ...undoStack.slice(idx + 1)],
      redoStack: restoreRedoIfCleared(receipt.prevRedoStack),
    };
  }
  if (receipt.kind === "coalesced") {
    const idx = undoStack.findIndex((e) => e.id === receipt.id);
    if (idx < 0) return { undoStack: [...undoStack], redoStack: [...redoStack] };
    const current = opts.readEntity ? opts.readEntity(receipt.entityId) : undefined;
    const restoredEntry: UndoEntry =
      current !== undefined
        ? current !== null
          ? {
              ...undoStack[idx],
              delta: { [receipt.entityId]: [receipt.entityId, {}, structuredClone(current)] },
            }
          : receipt.prevEntry
        : receipt.prevEntry;
    return {
      undoStack: [...undoStack.slice(0, idx), restoredEntry, ...undoStack.slice(idx + 1)],
      redoStack: restoreRedoIfCleared(receipt.prevRedoStack),
    };
  }
  if (receipt.kind === "cancelled_create") {
    if (undoStack.some((e) => e.id === receipt.removedEntry.id)) {
      return { undoStack: [...undoStack], redoStack: [...redoStack] };
    }
    const insertAt = Math.max(0, Math.min(receipt.removedIndex, undoStack.length));
    const next = [
      ...undoStack.slice(0, insertAt),
      receipt.removedEntry,
      ...undoStack.slice(insertAt),
    ];
    return {
      undoStack: next.length > maxEntries ? next.slice(next.length - maxEntries) : next,
      redoStack: restoreRedoIfCleared(receipt.prevRedoStack),
    };
  }
  if (receipt.kind === "undid") {
    const rIdx = redoStack.findIndex((e) => e.id === receipt.redoEntryId);
    const nextRedo =
      rIdx >= 0 ? [...redoStack.slice(0, rIdx), ...redoStack.slice(rIdx + 1)] : [...redoStack];
    const nextUndo = undoStack.some((e) => e.id === receipt.undoEntry.id)
      ? [...undoStack]
      : [...undoStack, receipt.undoEntry];
    return {
      undoStack:
        nextUndo.length > maxEntries ? nextUndo.slice(nextUndo.length - maxEntries) : nextUndo,
      redoStack: nextRedo,
    };
  }
  // redid
  const uIdx = undoStack.findIndex((e) => e.id === receipt.undoEntryId);
  const nextUndo =
    uIdx >= 0 ? [...undoStack.slice(0, uIdx), ...undoStack.slice(uIdx + 1)] : [...undoStack];
  const nextRedo = redoStack.some((e) => e.id === receipt.redoEntry.id)
    ? [...redoStack]
    : [...redoStack, receipt.redoEntry];
  return {
    undoStack: nextUndo,
    redoStack:
      nextRedo.length > maxEntries ? nextRedo.slice(nextRedo.length - maxEntries) : nextRedo,
  };
}

export function rollbackUndoPush(
  stack: readonly UndoEntry[],
  receipt: UndoPushReceipt,
  maxEntries: number = MAX_UNDO_ENTRIES
): UndoEntry[] {
  return rollbackUndoStacks(stack, [], receipt, { maxEntries }).undoStack;
}

export function pushUndoEntry(
  stack: readonly UndoEntry[],
  entry: UndoEntry,
  maxEntries: number = MAX_UNDO_ENTRIES
): UndoEntry[] {
  return pushUndoEntryWithReceipt(stack, entry, maxEntries).stack;
}

export function isUndoShortcut(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  code: string;
}): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return false;
  return e.key.toLowerCase() === "z" || (e.code === "KeyZ" && !/^[a-z]$/i.test(e.key));
}

export function isRedoShortcut(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  code: string;
}): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  if (e.shiftKey) {
    return e.key.toLowerCase() === "z" || (e.code === "KeyZ" && !/^[a-z]$/i.test(e.key));
  }
  return e.key.toLowerCase() === "y" || (e.code === "KeyY" && !/^[a-z]$/i.test(e.key));
}
