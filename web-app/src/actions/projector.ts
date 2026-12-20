import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import {
  AgentViewState,
  AppViewState,
  CommentViewState,
  FolderViewState,
  IssueWorktreeBindingViewState,
  KanbanCardViewState,
  KanbanColumnViewState,
  NoteViewState,
  ProjectWorkspaceViewState,
  QueuedActionViewState,
  SuggestionViewState,
  TaskItemViewState,
  WorktreeSlotViewState,
} from "../AppViewState";
import type { ConfigStore } from "../ConfigStorage";
import { TriageStore } from "../TriageStorage";
import { ACTIVE_CHAT_STATE_ID, ActiveChatState } from "../model/ActiveChatState";
import { Agent } from "../model/Agent";
import { Comment } from "../model/Comment";
import { Folder } from "../model/Folder";
import { KanbanCard, KanbanColumn } from "../model/Kanban";
import { Note } from "../model/Note";
import { ORG_STATS_ID, OrgActivityStats } from "../model/OrgActivityStats";
import { computeReviewAgenda, resolveReconciledReviewId } from "../model/reviewSession";
import { clearSelectionState, pruneSelection, setSingleSelection } from "../model/selection";
import { Suggestion } from "../model/Suggestion";
import { TaskItem, TREE_ROOT_ID } from "../model/TaskItem";
import type { ThemeMode, ThemePreference } from "../model/UserSettings";
import {
  IssueWorktreeBinding,
  ProjectWorkspace,
  QueuedAction,
  WorktreeSlot,
} from "../model/Worktree";

/**
 * Projection for `ConfigStore`: translates synced `UserSettings` directly into
 * `AppViewState` inside SivKit's `runInProjection` scope (never calling `@action`).
 */
export function configProjection(
  appState: AppViewState,
  store: ConfigStore,
  resolveThemeMode: (pref: ThemePreference) => ThemeMode,
  onThemePreference?: (pref: ThemePreference) => void
): void {
  const settings = store.getUserSettings();
  if (!settings) return;
  const pref: ThemePreference = settings.themePreference;
  const resolved = resolveThemeMode(pref);
  if (pref !== appState.themePreference) {
    onThemePreference?.(pref);
  }
  appState.threadOpenTarget = settings.threadOpenTarget;
  appState.defaultT3ProjectId = settings.defaultT3ProjectId;
  appState.themePreference = pref;
  appState.themeResolvedMode = resolved;
}

function clearTreeNodeSelection(appState: AppViewState, id: string): void {
  appState.collapsedIds.delete(id);
  pruneSelection(appState, (sid) => sid === id);
  if (appState.editingId === id) appState.editingId = null;
  if (appState.reviewId === id) appState.reviewId = null;
  if (appState.linkingDep?.itemId === id) appState.linkingDep = null;
  if (appState.hoveredDepId === id) appState.hoveredDepId = null;
  if (appState.activePrismItemId === id) appState.activePrismItemId = null;
  if (appState.importancePreview?.itemId === id) appState.importancePreview = null;
}

export function mainProjection(
  appState: AppViewState,
  delta: Delta,
  store: TriageStore
): void {
  // Initial hydration after WebSocketSyncedStore.initialize() loads the snapshot.
  // Skip when the store is still empty (e.g. startup actions before WS snapshot arrives)
  // so locally persisted collapsedIds are not pruned prematurely.
  const storeEntities = !appState.hasHydratedStore ? Array.from(store.find({})) : null;

  if (storeEntities && storeEntities.length > 0) {
    for (const entity of storeEntities) {
      if (entity instanceof Folder) {
        appState.foldersById.set(entity.id, new FolderViewState(entity));
      } else if (entity instanceof TaskItem) {
        appState.itemsById.set(entity.id, new TaskItemViewState(entity));
      } else if (entity instanceof Note) {
        appState.notesById.set(entity.id, new NoteViewState(entity));
      } else if (entity instanceof Comment) {
        appState.commentsById.set(entity.id, new CommentViewState(entity));
      } else if (entity instanceof Agent) {
        appState.agentsById.set(entity.id, new AgentViewState(entity));
      } else if (entity instanceof Suggestion) {
        appState.suggestionsById.set(entity.id, new SuggestionViewState(entity));
      } else if (entity instanceof KanbanColumn) {
        appState.kanbanColumnsById.set(entity.id, new KanbanColumnViewState(entity));
      } else if (entity instanceof KanbanCard) {
        appState.kanbanCardsById.set(entity.id, new KanbanCardViewState(entity));
      } else if (entity instanceof ProjectWorkspace) {
        appState.projectWorkspacesById.set(entity.id, new ProjectWorkspaceViewState(entity));
      } else if (entity instanceof WorktreeSlot) {
        appState.worktreeSlotsById.set(entity.id, new WorktreeSlotViewState(entity));
      } else if (entity instanceof IssueWorktreeBinding) {
        appState.issueWorktreeBindingsById.set(
          entity.id,
          new IssueWorktreeBindingViewState(entity)
        );
      } else if (entity instanceof QueuedAction) {
        appState.queuedActionsById.set(entity.id, new QueuedActionViewState(entity));
      } else if (entity instanceof OrgActivityStats) {
        appState.orgActivityCounts = entity.counts;
        appState.orgStatsLastSettledAt = entity.lastSettledAt;
      } else if (entity instanceof ActiveChatState) {
        appState.activeChatTarget = entity.target;
        appState.activeChatThreadId = entity.threadId;
        appState.activeChatConnected = entity.connected;
      }
    }
    appState.hasHydratedStore = true;
    for (const id of Array.from(appState.collapsedIds)) {
      if (!appState.getTreeNode(id)) appState.collapsedIds.delete(id);
    }
    for (const id of Array.from(appState.collapsedKanbanColumnIds)) {
      if (!appState.kanbanColumnsById.has(id)) appState.collapsedKanbanColumnIds.delete(id);
    }
  }

  const shouldReconcileReview = appState.reviewMode && !delta.isEmpty();
  const prevReviewId = shouldReconcileReview ? appState.reviewId : null;
  const prevRowIds = shouldReconcileReview
    ? appState.visibleTreeRows.map((r) => r.item.id)
    : [];
  const wasSelectedOnReview = Boolean(
    prevReviewId && appState.selectedId === prevReviewId && appState.selectedIds.size === 1
  );
  const hadDetailOpen = appState.detailOpen;

  for (const cdata of Object.values(delta.data)) {
    const id = cdata[0];
    const change = new Change(cdata);

    if (change.isDelete()) {
      const wasTreeNode =
        appState.foldersById.delete(id) ||
        appState.itemsById.delete(id) ||
        appState.notesById.delete(id);
      if (wasTreeNode) {
        clearTreeNodeSelection(appState, id);
      }
      if (appState.agentsById.has(id)) {
        appState.agentsById.delete(id);
      }
      if (appState.commentsById.has(id)) {
        appState.commentsById.delete(id);
      }
      if (appState.suggestionsById.has(id)) {
        appState.suggestionsById.delete(id);
        appState.suggestionErrors.delete(id);
        if (appState.hoveredSuggestionId === id) appState.hoveredSuggestionId = null;
        if (appState.selectedSuggestionId === id) appState.selectedSuggestionId = null;
      }
      if (appState.kanbanColumnsById.has(id)) {
        appState.kanbanColumnsById.delete(id);
        appState.collapsedKanbanColumnIds.delete(id);
      }
      if (appState.kanbanCardsById.has(id)) {
        appState.kanbanCardsById.delete(id);
      }
      if (appState.projectWorkspacesById.has(id)) {
        appState.projectWorkspacesById.delete(id);
      }
      if (appState.worktreeSlotsById.has(id)) {
        appState.worktreeSlotsById.delete(id);
      }
      if (appState.issueWorktreeBindingsById.has(id)) {
        appState.issueWorktreeBindingsById.delete(id);
      }
      if (appState.queuedActionsById.has(id)) {
        appState.queuedActionsById.delete(id);
      }
      if (id === ORG_STATS_ID) {
        appState.orgActivityCounts = {};
        appState.orgStatsLastSettledAt = null;
      }
      if (id === ACTIVE_CHAT_STATE_ID) {
        appState.activeChatThreadId = null;
        appState.activeChatConnected = false;
      }
      continue;
    }

    const entity = store.findOne({ id });
    if (!entity) continue;

    // Handle same-ID entity type conversions cleanly by evicting stale map entries
    if (entity instanceof Folder) {
      appState.itemsById.delete(id);
      appState.notesById.delete(id);
      const existing = appState.foldersById.get(id);
      if (existing) existing.update(entity);
      else appState.foldersById.set(id, new FolderViewState(entity));
    } else if (entity instanceof TaskItem) {
      appState.foldersById.delete(id);
      appState.notesById.delete(id);
      const existing = appState.itemsById.get(id);
      if (existing) existing.update(entity);
      else appState.itemsById.set(id, new TaskItemViewState(entity));
    } else if (entity instanceof Note) {
      appState.foldersById.delete(id);
      appState.itemsById.delete(id);
      const existing = appState.notesById.get(id);
      if (existing) existing.update(entity);
      else appState.notesById.set(id, new NoteViewState(entity));
    } else if (entity instanceof Comment) {
      const existing = appState.commentsById.get(id);
      if (existing) existing.update(entity);
      else appState.commentsById.set(id, new CommentViewState(entity));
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
    } else if (entity instanceof ProjectWorkspace) {
      const existing = appState.projectWorkspacesById.get(id);
      if (existing) existing.update(entity);
      else appState.projectWorkspacesById.set(id, new ProjectWorkspaceViewState(entity));
    } else if (entity instanceof WorktreeSlot) {
      const existing = appState.worktreeSlotsById.get(id);
      if (existing) existing.update(entity);
      else appState.worktreeSlotsById.set(id, new WorktreeSlotViewState(entity));
    } else if (entity instanceof IssueWorktreeBinding) {
      const existing = appState.issueWorktreeBindingsById.get(id);
      if (existing) existing.update(entity);
      else
        appState.issueWorktreeBindingsById.set(
          id,
          new IssueWorktreeBindingViewState(entity)
        );
    } else if (entity instanceof QueuedAction) {
      const existing = appState.queuedActionsById.get(id);
      if (existing) existing.update(entity);
      else appState.queuedActionsById.set(id, new QueuedActionViewState(entity));
    } else if (entity instanceof OrgActivityStats) {
      appState.orgActivityCounts = entity.counts;
      appState.orgStatsLastSettledAt = entity.lastSettledAt;
    } else if (entity instanceof ActiveChatState) {
      appState.activeChatTarget = entity.target;
      appState.activeChatThreadId = entity.threadId;
      appState.activeChatConnected = entity.connected;
    }
  }

  if (shouldReconcileReview) {
    const agenda = computeReviewAgenda(appState.childrenByParentId, TREE_ROOT_ID, {
      hidePrivate: appState.hidePrivate,
      collapsedIds: appState.collapsedIds,
      sessionIds: new Set(appState.reviewSessionIds),
    });
    const nextReviewId = resolveReconciledReviewId(agenda, prevReviewId, prevRowIds);
    if (nextReviewId !== appState.reviewId) {
      appState.reviewId = nextReviewId;
    }
    if (wasSelectedOnReview && nextReviewId !== prevReviewId) {
      if (nextReviewId) {
        setSingleSelection(appState, nextReviewId, { openDetail: hadDetailOpen });
      } else {
        clearSelectionState(appState);
      }
    }
  }
}
