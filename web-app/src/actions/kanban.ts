import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { Folder } from "../model/Folder";
import {
  findSelectedKanbanColumn,
  formatLinkedTaskNote,
  KanbanCard,
  KanbanColumn,
  parseLinkedTaskId,
} from "../model/Kanban";
import { TaskItem } from "../model/TaskItem";
import { treeActions } from "./tree";

class KanbanActions {
  @action
  toggleKanbanCollapsed(state: AppViewState, force?: boolean): void {
    state.kanbanCollapsed = force !== undefined ? force : !state.kanbanCollapsed;
  }

  @action
  setKanbanHeight(state: AppViewState, height: number): void {
    state.kanbanHeight = height;
  }

  @action
  toggleColumnCollapsed(state: AppViewState, colId: string, force?: boolean): void {
    const isCollapsed = state.collapsedKanbanColumnIds.has(colId);
    const next = force !== undefined ? force : !isCollapsed;
    if (next) state.collapsedKanbanColumnIds.add(colId);
    else state.collapsedKanbanColumnIds.delete(colId);
  }

  @action
  seedStarterColumns(_state: AppViewState): void {
    const store = triage.storage.store;
    if (store.kanbanColumns().length > 0) return;
    const names = ["To Do", "Doing", "Done"];
    names.forEach((name, idx) => {
      store.insertOne(KanbanColumn.create(name, idx + 1));
    });
  }

  @action
  addColumn(_state: AppViewState, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    const store = triage.storage.store;
    const cols = store.kanbanColumns();
    const rank = TaskItem.getNewRankAt(cols, -1);
    store.insertOne(KanbanColumn.create(clean, rank));
  }

  @action
  renameColumn(_state: AppViewState, colId: string, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    const col = triage.storage.store.getKanbanColumn(colId);
    if (!col || col.title === clean) return;
    col.replace({ title: clean });
    triage.storage.store.updateOne(col);
  }

  @action
  moveColumn(
    _state: AppViewState,
    movingColId: string,
    targetColId: string,
    position: "before" | "after"
  ): void {
    if (movingColId === targetColId) return;
    const store = triage.storage.store;
    const moving = store.getKanbanColumn(movingColId);
    if (!moving) return;
    const others = store.kanbanColumns().filter((c) => c.id !== movingColId);
    const pos = others.findIndex((c) => c.id === targetColId);
    if (pos < 0) return;
    const insertIdx = position === "before" ? pos : pos + 1;
    const rank = TaskItem.getNewRankAt(others, insertIdx);
    moving.replace({ rank });
    store.updateOne(moving);
  }

  @action
  deleteColumn(_state: AppViewState, colId: string): void {
    const store = triage.storage.store;
    const col = store.getKanbanColumn(colId);
    if (!col) return;
    for (const card of store.kanbanCardsOf(colId)) {
      store.removeOne(card);
    }
    store.removeOne(col);
  }

  @action
  addCard(_state: AppViewState, colId: string, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    const store = triage.storage.store;
    if (!store.getKanbanColumn(colId)) return;
    const cards = store.kanbanCardsOf(colId);
    const rank = TaskItem.getNewRankAt(cards, -1);
    store.insertOne(KanbanCard.create(colId, clean, rank));
  }

  @action
  renameCard(_state: AppViewState, cardId: string, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    const card = triage.storage.store.getKanbanCard(cardId);
    if (!card || card.title === clean) return;
    card.replace({ title: clean });
    triage.storage.store.updateOne(card);
  }

  @action
  moveCard(
    _state: AppViewState,
    cardId: string,
    destColId: string,
    targetCardId: string | null,
    position: "before" | "after"
  ): void {
    if (targetCardId === cardId) return;
    const store = triage.storage.store;
    const card = store.getKanbanCard(cardId);
    if (!card || !store.getKanbanColumn(destColId)) return;

    const others = store.kanbanCardsOf(destColId).filter((c) => c.id !== cardId);
    let insertIdx = -1;
    if (targetCardId) {
      const pos = others.findIndex((c) => c.id === targetCardId);
      if (pos >= 0) insertIdx = position === "before" ? pos : pos + 1;
    }
    const rank = TaskItem.getNewRankAt(others, insertIdx);
    card.replace({ parent_id: destColId, rank });
    store.updateOne(card);
  }

  @action
  addOrMoveTaskCard(
    state: AppViewState,
    taskItemId: string,
    destColId: string,
    targetCardId: string | null = null,
    position: "before" | "after" = "after"
  ): void {
    const store = triage.storage.store;
    if (!store.getKanbanColumn(destColId)) return;
    const node = store.getNode(taskItemId);
    const title = (node && "title" in node ? node.title : "").trim() || "Untitled";

    // If a card linked to this task already exists on Kanban, move it instead of duplicating
    const existing = Array.from(state.kanbanCardsById.values()).find(
      (c) => c.linkedTaskItemId === taskItemId
    );
    if (existing) {
      this.moveCard(state, existing.id, destColId, targetCardId, position);
      return;
    }

    const others = store.kanbanCardsOf(destColId);
    let insertIdx = -1;
    if (targetCardId) {
      const pos = others.findIndex((c) => c.id === targetCardId);
      if (pos >= 0) insertIdx = position === "before" ? pos : pos + 1;
    }
    const rank = TaskItem.getNewRankAt(others, insertIdx);
    const notes = formatLinkedTaskNote(taskItemId);
    // Double-check store in case projection hasn't seen it yet
    const existingInStore = store
      .kanbanColumns()
      .flatMap((col) => store.kanbanCardsOf(col.id))
      .find((c) => parseLinkedTaskId(c.notes) === taskItemId);
    if (existingInStore) {
      this.moveCard(state, existingInStore.id, destColId, targetCardId, position);
      return;
    }
    store.insertOne(KanbanCard.create(destColId, title, rank, notes));
  }

  @action
  addTaskToSelectedColumn(state: AppViewState, taskItemId: string): void {
    const store = triage.storage.store;
    if (!store.getNode(taskItemId)) return;
    let targetCol = findSelectedKanbanColumn(store.kanbanColumns());
    if (!targetCol) {
      targetCol = KanbanColumn.create("Selected", 1);
      store.insertOne(targetCol);
    }
    this.addOrMoveTaskCard(state, taskItemId, targetCol.id, null, "after");
  }

  @action
  completeCard(state: AppViewState, cardId: string): void {
    const store = triage.storage.store;
    const card = store.getKanbanCard(cardId);
    if (!card) return;
    const linkedTaskId = parseLinkedTaskId(card.notes);
    if (linkedTaskId) {
      const node = store.getNode(linkedTaskId);
      if (node && !(node instanceof Folder && node.isPeriodic)) {
        treeActions.setIssueStatus(state, linkedTaskId, "done");
      }
    }
    store.removeOne(card);
  }

  @action
  deleteCard(_state: AppViewState, cardId: string): void {
    const store = triage.storage.store;
    const card = store.getKanbanCard(cardId);
    if (!card) return;
    store.removeOne(card);
  }
}

export const kanbanActions = new KanbanActions();
