import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { Note } from "../model/Note";
import { normalizeImportance } from "../model/TaskItem";
import { noteActions } from "./notes";
import { captureReviewSnapshot, reconcileReviewSelection } from "./tree";
import { triage } from "../facade";

class SuggestionActions {
  @action
  setHoveredSuggestion(state: AppViewState, id: string | null): void {
    state.hoveredSuggestionId = id;
  }

  @action
  setSelectedSuggestion(state: AppViewState, id: string | null): void {
    state.selectedSuggestionId = id;
  }

  /**
   * Edit a created/updated entity payload inside a pending Suggestion's delta in place.
   */
  @action
  updateSuggestionEntity(
    _state: AppViewState,
    suggestionId: string,
    entityId: string,
    patch: { title?: string; notes?: string; frozen?: boolean }
  ): boolean {
    const store = triage.storage.store;
    const sugg = store.getSuggestion(suggestionId);
    if (!sugg) return false;
    const nextDelta = structuredClone(sugg.delta);
    const entry = nextDelta[entityId];
    if (!entry) return false;
    const fwd = entry[2] as Record<string, unknown> | undefined;
    if (!fwd || typeof fwd !== "object") return false;

    const existingEnt = store.getNode(entityId);
    const isNote =
      fwd.type_name === "Note" || (!fwd.type_name && existingEnt instanceof Note);
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (isNote) {
        const content = { ...((fwd.content as Record<string, unknown>) || {}) };
        if (trimmed) content.text = trimmed;
        else delete content.text;
        fwd.content = content;
      } else if (trimmed) {
        fwd.title = trimmed;
      }
    }
    if (patch.notes !== undefined && !isNote) {
      fwd.description = patch.notes;
    }
    if (patch.frozen !== undefined && !isNote) {
      fwd.frozen = Boolean(patch.frozen);
      if (!patch.frozen) {
        fwd.leeway_until = null;
        fwd.leeway_since = null;
      }
    }

    sugg.replace({ delta_json: JSON.stringify(nextDelta) });
    store.updateOne(sugg);
    return true;
  }

  /**
   * Atomically accept a Suggestion:
   * - applies its SivKit entity delta
   * - deletes the Suggestion itself in the same transaction
   * - records the combined reversible Delta onto the undo stack.
   */
  @action
  acceptSuggestion(state: AppViewState, suggestionId: string): boolean {
    const store = triage.storage.store;
    const sugg = store.getSuggestion(suggestionId);
    if (!sugg) return false;

    const deltaData = sugg.delta;
    const combined = new Delta({});

    try {
      // Expand collapsed parents locally so newly inserted or moved items are immediately visible
      for (const cdata of Object.values(deltaData)) {
        const ch = new Change(cdata);
        if (ch.isCreate() || ch.isUpdate()) {
          const fwd = ch.forwardComponent as Record<string, unknown>;
          const parentId = typeof fwd.parent_id === "string" ? fwd.parent_id : "";
          if (parentId) state.collapsedIds.delete(parentId);
        }
      }

      const clonedDelta = structuredClone(deltaData);
      // Normalize any legacy numeric 0 importance inside Suggestion changes to null (preserving omitted keys)
      for (const cdata of Object.values(clonedDelta)) {
        if (!Array.isArray(cdata) || cdata.length !== 3) continue;
        for (const side of [cdata[1], cdata[2]]) {
          if (!side || typeof side !== "object") continue;
          const rec = side as Record<string, unknown>;
          if (
            "importance" in rec &&
            typeof rec.importance === "number" &&
            rec.importance <= 0
          ) {
            rec.importance = normalizeImportance(rec.importance);
          }
        }
      }

      combined.mergeWithPriority(new Delta(clonedDelta));
      // Cascade-delete any live Comments attached to nodes deleted by this suggestion
      for (const cdata of Object.values(clonedDelta)) {
        const ch = new Change(cdata);
        if (!ch.isDelete()) continue;
        for (const comment of store.commentsOf(ch.entityId)) {
          if (!(comment.id in clonedDelta)) {
            combined.addChange(Change.delete(comment));
          }
        }
      }
      combined.addChange(Change.delete(sugg));

      triage.setNextUndoLabel(sugg.note || "Accept suggestion");
      const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : undefined;
      store.applyDelta(combined);
      reconcileReviewSelection(state, reviewSnap);

      state.suggestionErrors.delete(suggestionId);
      if (state.selectedSuggestionId === suggestionId) state.selectedSuggestionId = null;
      if (state.hoveredSuggestionId === suggestionId) state.hoveredSuggestionId = null;
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state.suggestionErrors.set(suggestionId, message);
      return false;
    }
  }

  @action
  declineSuggestion(state: AppViewState, suggestionId: string): void {
    const store = triage.storage.store;
    const sugg = store.getSuggestion(suggestionId);
    if (!sugg) return;
    const delDelta = Delta.fromChanges([Change.delete(sugg)]);
    triage.setNextUndoLabel(`Decline "${sugg.note || "suggestion"}"`);
    store.applyDelta(delDelta);
    state.suggestionErrors.delete(suggestionId);
    if (state.selectedSuggestionId === suggestionId) state.selectedSuggestionId = null;
    if (state.hoveredSuggestionId === suggestionId) state.hoveredSuggestionId = null;
  }

  @action
  undo(state: AppViewState): boolean {
    if (state.undoStack.length === 0) return false;
    const entry = state.undoStack[state.undoStack.length - 1];
    try {
      const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : undefined;
      const reversed = new Delta(structuredClone(entry.delta)).reversed();
      const applied = triage.storage.store.applyDelta(
        reversed,
        triage.storage.undoOrigin,
        true
      );
      state.undoStack = state.undoStack.slice(0, -1);
      if (!applied.isEmpty()) {
        const redoEntry = { ...entry, delta: applied.reversed().copy().data };
        state.redoStack = [...state.redoStack, redoEntry];
        triage.storage.setPendingUndoReceipt({
          kind: "undid",
          undoEntry: entry,
          redoEntryId: redoEntry.id,
        });
        reconcileReviewSelection(state, reviewSnap);
        noteActions.setStatusBanner(state, { kind: "info", message: `Undid: ${entry.label}` }, 1800);
      } else {
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Skipped undo (already changed): ${entry.label}` },
          2000
        );
      }
      state.suggestionErrors.clear();
      return !applied.isEmpty();
    } catch (err) {
      console.error("Undo failed:", err);
      noteActions.setStatusBanner(state, { kind: "error", message: "Undo failed." }, 3000);
      return false;
    }
  }

  @action
  redo(state: AppViewState): boolean {
    if (state.redoStack.length === 0) return false;
    const entry = state.redoStack[state.redoStack.length - 1];
    try {
      const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : undefined;
      const forward = new Delta(structuredClone(entry.delta));
      const applied = triage.storage.store.applyDelta(
        forward,
        triage.storage.undoOrigin,
        true
      );
      state.redoStack = state.redoStack.slice(0, -1);
      if (!applied.isEmpty()) {
        const undoEntry = { ...entry, delta: applied.copy().data };
        state.undoStack = [...state.undoStack, undoEntry];
        triage.storage.setPendingUndoReceipt({
          kind: "redid",
          redoEntry: entry,
          undoEntryId: undoEntry.id,
        });
        reconcileReviewSelection(state, reviewSnap);
        noteActions.setStatusBanner(state, { kind: "info", message: `Redid: ${entry.label}` }, 1800);
      } else {
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Skipped redo (already changed): ${entry.label}` },
          2000
        );
      }
      state.suggestionErrors.clear();
      return !applied.isEmpty();
    } catch (err) {
      console.error("Redo failed:", err);
      noteActions.setStatusBanner(state, { kind: "error", message: "Redo failed." }, 3000);
      return false;
    }
  }
}

export const tandemActions = new SuggestionActions();
