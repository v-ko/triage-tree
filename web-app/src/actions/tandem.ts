import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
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

    const isNote = fwd.type_name === "Note";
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
      fwd.notes = patch.notes;
    }
    if (patch.frozen !== undefined && !isNote) {
      const meta = { ...((fwd.metadata as Record<string, unknown>) || {}) };
      if (patch.frozen) meta.frozen = "true";
      else delete meta.frozen;
      fwd.metadata = meta;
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

      combined.mergeWithPriority(new Delta(structuredClone(deltaData)));
      combined.addChange(Change.delete(sugg));

      store.applyDelta(combined);

      state.suggestionErrors.delete(suggestionId);
      if (state.selectedSuggestionId === suggestionId) state.selectedSuggestionId = null;
      if (state.hoveredSuggestionId === suggestionId) state.hoveredSuggestionId = null;

      state.tandemUndoStack = [
        ...state.tandemUndoStack.slice(-29),
        { label: sugg.note || "Accept suggestion", delta: combined.copy().data },
      ];
      state.tandemRedoStack = [];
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
    store.applyDelta(delDelta);
    state.suggestionErrors.delete(suggestionId);
    if (state.selectedSuggestionId === suggestionId) state.selectedSuggestionId = null;
    if (state.hoveredSuggestionId === suggestionId) state.hoveredSuggestionId = null;
    state.tandemUndoStack = [
      ...state.tandemUndoStack.slice(-29),
      { label: `Decline "${sugg.note || "suggestion"}"`, delta: delDelta.copy().data },
    ];
    state.tandemRedoStack = [];
  }

  @action
  undo(state: AppViewState): boolean {
    if (state.tandemUndoStack.length === 0) return false;
    const entry = state.tandemUndoStack[state.tandemUndoStack.length - 1];
    try {
      const reversed = new Delta(structuredClone(entry.delta)).reversed();
      triage.storage.store.applyDelta(reversed);
      state.tandemUndoStack = state.tandemUndoStack.slice(0, -1);
      state.tandemRedoStack = [...state.tandemRedoStack, entry];
      state.suggestionErrors.clear();
      return true;
    } catch (err) {
      console.error("Undo failed:", err);
      return false;
    }
  }

  @action
  redo(state: AppViewState): boolean {
    if (state.tandemRedoStack.length === 0) return false;
    const entry = state.tandemRedoStack[state.tandemRedoStack.length - 1];
    try {
      const forward = new Delta(structuredClone(entry.delta));
      triage.storage.store.applyDelta(forward);
      state.tandemRedoStack = state.tandemRedoStack.slice(0, -1);
      state.tandemUndoStack = [...state.tandemUndoStack, entry];
      state.suggestionErrors.clear();
      return true;
    } catch (err) {
      console.error("Redo failed:", err);
      return false;
    }
  }
}

export const tandemActions = new SuggestionActions();
