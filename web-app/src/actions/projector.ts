import { Delta } from "sivkit/model/Delta";
import { AppViewState, TaskItemViewState } from "../AppViewState";
import { TriageStore } from "../TriageStorage";
import { TaskItem } from "../model/TaskItem";

export function mainProjection(
  appState: AppViewState,
  delta: Delta,
  store: TriageStore
): void {
  // Initial hydration after WebSocketSyncedStore.initialize() loads the snapshot
  if (appState.itemsById.size === 0) {
    for (const entity of store.find({})) {
      if (entity instanceof TaskItem) {
        appState.itemsById.set(entity.id, new TaskItemViewState(entity));
      }
    }
  }

  for (const change of delta.changes()) {
    const id = change.entityId;
    if (change.isDelete()) {
      appState.itemsById.delete(id);
      if (appState.selectedId === id) appState.selectedId = null;
      if (appState.selectedIds.has(id)) {
        const next = new Set(appState.selectedIds);
        next.delete(id);
        appState.selectedIds = next;
      }
      if (appState.editingId === id) appState.editingId = null;
      if (appState.detailId === id) appState.detailId = null;
      if (appState.reviewId === id) appState.reviewId = null;
      continue;
    }

    const entity = store.getItem(id);
    if (!entity || !(entity instanceof TaskItem)) continue;

    const existing = appState.itemsById.get(id);
    if (existing) {
      existing.update(entity);
    } else {
      appState.itemsById.set(id, new TaskItemViewState(entity));
    }
  }
}
