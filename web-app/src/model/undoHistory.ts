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
  setTemplateLeeway: "Set template leeway",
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
  reparentNote: "Move note",
  reorderBufferNote: "Reorder buffer note",
  moveBufferNoteToTree: "Move note to tree",
  moveAgent: "Move agent",
  assignSelfToItem: "Assign to self",
  unassignItem: "Unassign item",
  unparkAgent: "Unpark agent",
  pullUnplacedAgents: "Pull agents",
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

/**
 * Append a new user delta to the undo stack, coalescing `finishInlineEdit`
 * immediately after `addTreeItem` for the same newly created entity (and
 * dropping the entry entirely if Escape-cancel deletes the brand-new entity).
 */
export function pushUndoEntry(
  stack: readonly UndoEntry[],
  entry: UndoEntry,
  maxEntries: number = MAX_UNDO_ENTRIES
): UndoEntry[] {
  const incomingData = structuredClone(entry.delta);
  if (isDeltaDataEmpty(incomingData)) return [...stack];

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
          return stack.slice(0, -1);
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
        return [
          ...stack.slice(0, -1),
          {
            ...prev,
            delta: { [createdId]: [createdId, {}, mergedFwd] },
          },
        ];
      }
    }
  }

  const trimmed =
    stack.length >= maxEntries ? stack.slice(stack.length - maxEntries + 1) : [...stack];
  trimmed.push({ ...entry, delta: incomingData });
  return trimmed;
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
