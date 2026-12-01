import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import {
  AgentViewState,
  AppViewState,
  KanbanCardViewState,
  KanbanColumnViewState,
  NoteViewState,
  ProjectViewState,
  SuggestionViewState,
  TaskItemViewState,
} from "../AppViewState";
import { TriageStore } from "../TriageStorage";
import { Agent } from "../model/Agent";
import { KanbanCard, KanbanColumn } from "../model/Kanban";
import { Note } from "../model/Note";
import { Project } from "../model/Project";
import { Suggestion } from "../model/Suggestion";
import { TaskItem } from "../model/TaskItem";

function clearTreeNodeSelection(appState: AppViewState, id: string): void {
  appState.collapsedIds.delete(id);
  if (appState.selectedId === id) appState.selectedId = null;
  if (appState.selectedIds.has(id)) {
    const next = new Set(appState.selectedIds);
    next.delete(id);
    appState.selectedIds = next;
  }
  if (appState.editingId === id) appState.editingId = null;
  if (appState.detailId === id) appState.detailId = null;
  if (appState.reviewId === id) appState.reviewId = null;
  if (appState.linkingDep?.itemId === id) appState.linkingDep = null;
  if (appState.hoveredDepId === id) appState.hoveredDepId = null;
}

export function mainProjection(
  appState: AppViewState,
  delta: Delta,
  store: TriageStore
): void {
  // Initial hydration after WebSocketSyncedStore.initialize() loads the snapshot
  if (
    appState.projectsById.size === 0 &&
    appState.itemsById.size === 0 &&
    appState.notesById.size === 0 &&
    appState.agentsById.size === 0 &&
    appState.suggestionsById.size === 0 &&
    appState.kanbanColumnsById.size === 0 &&
    appState.kanbanCardsById.size === 0
  ) {
    for (const entity of store.find({})) {
      if (entity instanceof Project) {
        appState.projectsById.set(entity.id, new ProjectViewState(entity));
      } else if (entity instanceof TaskItem) {
        appState.itemsById.set(entity.id, new TaskItemViewState(entity));
      } else if (entity instanceof Note) {
        appState.notesById.set(entity.id, new NoteViewState(entity));
      } else if (entity instanceof Agent) {
        appState.agentsById.set(entity.id, new AgentViewState(entity));
      } else if (entity instanceof Suggestion) {
        appState.suggestionsById.set(entity.id, new SuggestionViewState(entity));
      } else if (entity instanceof KanbanColumn) {
        appState.kanbanColumnsById.set(entity.id, new KanbanColumnViewState(entity));
      } else if (entity instanceof KanbanCard) {
        appState.kanbanCardsById.set(entity.id, new KanbanCardViewState(entity));
      }
    }
    appState.hasPersistedCollapsedIds = true;
    for (const id of Array.from(appState.collapsedIds)) {
      if (!appState.getTreeNode(id)) appState.collapsedIds.delete(id);
    }
  }

  for (const cdata of Object.values(delta.data)) {
    const id = cdata[0];
    const change = new Change(cdata);

    if (change.isDelete()) {
      const wasTreeNode =
        appState.projectsById.delete(id) ||
        appState.itemsById.delete(id) ||
        appState.notesById.delete(id);
      if (wasTreeNode) {
        clearTreeNodeSelection(appState, id);
      }
      if (appState.agentsById.has(id)) {
        appState.agentsById.delete(id);
      }
      if (appState.suggestionsById.has(id)) {
        appState.suggestionsById.delete(id);
        appState.suggestionErrors.delete(id);
        if (appState.hoveredSuggestionId === id) appState.hoveredSuggestionId = null;
        if (appState.selectedSuggestionId === id) appState.selectedSuggestionId = null;
      }
      if (appState.kanbanColumnsById.has(id)) {
        appState.kanbanColumnsById.delete(id);
      }
      if (appState.kanbanCardsById.has(id)) {
        appState.kanbanCardsById.delete(id);
      }
      continue;
    }

    const entity = store.findOne({ id });
    if (!entity) continue;

    // Handle same-ID entity type conversions cleanly by evicting stale map entries
    if (entity instanceof Project) {
      appState.itemsById.delete(id);
      appState.notesById.delete(id);
      const existing = appState.projectsById.get(id);
      if (existing) existing.update(entity);
      else appState.projectsById.set(id, new ProjectViewState(entity));
    } else if (entity instanceof TaskItem) {
      appState.projectsById.delete(id);
      appState.notesById.delete(id);
      const existing = appState.itemsById.get(id);
      if (existing) existing.update(entity);
      else appState.itemsById.set(id, new TaskItemViewState(entity));
    } else if (entity instanceof Note) {
      appState.projectsById.delete(id);
      appState.itemsById.delete(id);
      const existing = appState.notesById.get(id);
      if (existing) existing.update(entity);
      else appState.notesById.set(id, new NoteViewState(entity));
    } else if (entity instanceof Agent) {
      const existing = appState.agentsById.get(id);
      if (existing) existing.update(entity);
      else appState.agentsById.set(id, new AgentViewState(entity));
    } else if (entity instanceof Suggestion) {
      const existing = appState.suggestionsById.get(id);
      if (existing) existing.update(entity);
      else appState.suggestionsById.set(id, new SuggestionViewState(entity));
    } else if (entity instanceof KanbanColumn) {
      const existing = appState.kanbanColumnsById.get(id);
      if (existing) existing.update(entity);
      else appState.kanbanColumnsById.set(id, new KanbanColumnViewState(entity));
    } else if (entity instanceof KanbanCard) {
      const existing = appState.kanbanCardsById.get(id);
      if (existing) existing.update(entity);
      else appState.kanbanCardsById.set(id, new KanbanCardViewState(entity));
    }
  }
}
