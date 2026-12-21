import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import { kanbanActions } from "../actions/kanban";
import { tandemActions } from "../actions/tandem";
import { PRIORITY_HORIZON_OPTIONS, type PriorityHorizon } from "../model/TaskItem";
import { ArchiveSettledModal } from "./ArchiveSettledModal";
import { SettingsModal } from "./SettingsModal";
import { AppTreeIcon, ArchiveBoxIcon, SettingsIcon, SparklesIcon, UserIcon } from "./Icons";
import { useAppUpdateStatus } from "../services/UpdateService";

export const TreeHeader: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const [archiveModalOpen, setArchiveModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const updater = useAppUpdateStatus();
  const updateStatus = updater.status;
  const showUpdatePill =
    updater.restarting ||
    updateStatus?.state === "update_available" ||
    updateStatus?.state === "restart_required" ||
    updateStatus?.state === "dirty" ||
    updateStatus?.state === "updating";
  const rev = state.reviewSessionRows;
  const pos = state.reviewMode ? rev.findIndex((r) => r.item.id === state.reviewId) : -1;
  const unratedRemaining = state.reviewableItemIds.size;
  const linking = state.linkingDep;
  const linkingItem = linking ? state.getTreeNode(linking.itemId) : null;
  const settledItemCount = state.archivableSettledItems.length;
  const settledAgentCount = state.archivableSettledAgents.length;
  const settledCount = settledItemCount + settledAgentCount;
  const orgActionTotal = state.orgActivityTotal;
  const canOpenArchiveSettled = settledCount > 0 || orgActionTotal > 0;
  const archivedCount = state.archivedTreeRows.filter((r) => r.isRootArchived).length;
  const canUndo = state.undoStack.length > 0;
  const canRedo = state.redoStack.length > 0;
  const lastUndoLabel = canUndo ? state.undoStack[state.undoStack.length - 1].label : "";
  const lastRedoLabel = canRedo ? state.redoStack[state.redoStack.length - 1].label : "";
  const orgSummarySuffix =
    orgActionTotal > 0
      ? ` (+ ${orgActionTotal} organization action${orgActionTotal === 1 ? "" : "s"} since last settle)`
      : "";
  const settledTitle =
    settledCount === 0
      ? orgActionTotal > 0
        ? `${orgActionTotal} organization action${orgActionTotal === 1 ? "" : "s"} since last settle — click to review & reset`
        : "No settled items or agents to archive"
      : settledItemCount > 0 && settledAgentCount > 0
        ? `Archive ${settledItemCount} settled item${settledItemCount === 1 ? "" : "s"} and ${settledAgentCount} settled agent${settledAgentCount === 1 ? "" : "s"}${orgSummarySuffix}`
        : settledItemCount > 0
          ? `Archive ${settledItemCount} settled (done/rejected) item${settledItemCount === 1 ? "" : "s"}${orgSummarySuffix}`
          : `Archive ${settledAgentCount} settled agent${settledAgentCount === 1 ? "" : "s"}${orgSummarySuffix}`;

  return (
    <div className="tree-header">
      <span className="tree-header-brand">
        <AppTreeIcon className="tree-header-icon" />
        <span className="tree-header-title">Tree</span>
      </span>
      <span
        className={`conn-dot ${state.connected ? "online" : ""}`}
        title={state.connected ? "Synced with SivKit server" : "Connecting…"}
      />
      <button
        className="hdr-btn icon-btn"
        type="button"
        disabled={!canUndo}
        aria-label={canUndo ? `Undo: ${lastUndoLabel}` : "Nothing to undo"}
        title={canUndo ? `Undo: ${lastUndoLabel} (Ctrl+Z)` : "Nothing to undo"}
        onClick={() => tandemActions.undo(state)}
      >
        ↶
      </button>
      <button
        className="hdr-btn icon-btn"
        type="button"
        disabled={!canRedo}
        aria-label={canRedo ? `Redo: ${lastRedoLabel}` : "Nothing to redo"}
        title={canRedo ? `Redo: ${lastRedoLabel} (Ctrl+Shift+Z / Ctrl+Y)` : "Nothing to redo"}
        onClick={() => tandemActions.redo(state)}
      >
        ↷
      </button>
      <label
        className="hdr-horizon-control"
        title="Horizon — shared planning window for Priority Queue, Leeway bars, and Priority column"
      >
        <span className="hdr-horizon-label">Horizon</span>
        <select
          className="hdr-horizon-select"
          aria-label="Horizon"
          value={state.priorityHorizon}
          onChange={(e) =>
            treeActions.setPriorityHorizon(state, e.target.value as PriorityHorizon)
          }
        >
          {PRIORITY_HORIZON_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
      {linking && linkingItem && (
        <div className={`linking-banner ${linking.mode}`}>
          <span className="linking-banner-text">
            {linking.mode === "depends-on"
              ? `Click blocker for "${linkingItem.title}"`
              : `Click next step unlocked by "${linkingItem.title}"`}
          </span>
          <button
            type="button"
            className="linking-banner-btn"
            onClick={() => treeActions.cancelLinkingDep(state)}
          >
            Done (Esc)
          </button>
        </div>
      )}
      {!linking && state.statusBanner && (
        <div className={`status-banner ${state.statusBanner.kind}`}>
          <span className="linking-banner-text" title={state.statusBanner.message}>
            {state.statusBanner.message}
          </span>
          {state.statusBanner.kind === "error" && (
            <button
              type="button"
              className="linking-banner-btn"
              onClick={() => noteActions.setStatusBanner(state, null)}
            >
              ×
            </button>
          )}
        </div>
      )}
      <div className="spacer" />
      {state.reviewMode && (
        <div className="review-nav-group">
          <span
            className="review-progress"
            title={`${unratedRemaining} unrated ${unratedRemaining === 1 ? "item" : "items"} remaining`}
          >
            {rev.length ? `${pos >= 0 ? pos + 1 : 0} / ${rev.length}` : "0 / 0"}
          </span>
          <button
            className="hdr-btn"
            type="button"
            title="Previous reviewable (Shift+Space / ↑)"
            onClick={() => treeActions.stepReview(state, -1)}
          >
            ↑
          </button>
          <button
            className="hdr-btn"
            type="button"
            title="Next reviewable (Space / ↓)"
            onClick={() => treeActions.stepReview(state, 1)}
          >
            ↓
          </button>
        </div>
      )}
      <button
        className={`hdr-btn archive-settled-btn ${settledCount > 0 ? "has-settled" : orgActionTotal > 0 ? "has-org-activity" : ""}`}
        type="button"
        disabled={!canOpenArchiveSettled}
        title={settledTitle}
        onClick={() => setArchiveModalOpen(true)}
      >
        <SparklesIcon />
        <span>Archive Settled{settledCount > 0 ? ` (${settledCount})` : ""}</span>
      </button>
      <button
        className={`hdr-btn archive-toggle-btn ${state.showArchive ? "active" : ""}`}
        type="button"
        title={state.showArchive ? "Hide archive below tree" : "Show archive below tree"}
        aria-pressed={state.showArchive}
        onClick={() => treeActions.toggleShowArchive(state)}
      >
        <ArchiveBoxIcon />
        <span>Archive{archivedCount > 0 ? ` (${archivedCount})` : ""}</span>
      </button>
      <button
        className={`hdr-btn icon-btn ${!state.hidePrivate ? "active" : ""}`}
        type="button"
        title={state.hidePrivate ? "Show private trees" : "Hide private trees"}
        aria-label={state.hidePrivate ? "Show private trees" : "Hide private trees"}
        aria-pressed={!state.hidePrivate}
        onClick={() => treeActions.toggleHidePrivate(state)}
      >
        <UserIcon />
      </button>
      <button
        className={`hdr-btn ${state.reviewMode ? "active" : ""}`}
        type="button"
        title={`Toggle Review Mode (r) — ${unratedRemaining} ${unratedRemaining === 1 ? "item" : "items"} unrated`}
        onClick={() => treeActions.setReviewMode(state, !state.reviewMode)}
      >
        {state.reviewMode ? `Exit Review (${unratedRemaining})` : `Review (${unratedRemaining})`}
      </button>
      <button
        className={`hdr-btn ${!state.kanbanCollapsed ? "active" : ""}`}
        type="button"
        title="Toggle Kanban board"
        onClick={() => kanbanActions.toggleKanbanCollapsed(state)}
      >
        Kanban
      </button>
      <button
        className={`hdr-btn ${!state.priorityCollapsed ? "active" : ""}`}
        type="button"
        title="Toggle Priority queue"
        onClick={() => treeActions.togglePriorityPane(state)}
      >
        Priority ({state.priorityQueueItems.length})
      </button>
      <button
        className={`hdr-btn ${!state.bufferCollapsed ? "active" : ""}`}
        type="button"
        title="Toggle Buffer panel"
        onClick={() => treeActions.toggleBufferCollapsed(state)}
      >
        Buffer ({state.bufferTotalCount})
      </button>
      {showUpdatePill && (
        <button
          className={`hdr-btn update-pill ${
            updater.restarting || updateStatus?.state === "updating"
              ? "updating"
              : updateStatus?.state === "dirty"
                ? "dirty"
                : "ready"
          }`}
          type="button"
          disabled={updater.restarting || updateStatus?.state === "updating"}
          title={
            updater.restarting || updateStatus?.state === "updating"
              ? "Updating and restarting Triage Tree…"
              : updateStatus?.state === "dirty"
                ? `${updateStatus.message} — open Settings to inspect`
                : `${updateStatus?.message ?? "Update available"}${
                    updateStatus?.commit_summary ? ` — ${updateStatus.commit_summary}` : ""
                  } (click to update & restart)`
          }
          onClick={() => {
            if (updateStatus?.state === "dirty") {
              setSettingsModalOpen(true);
            } else {
              void updater.applyUpdate(false);
            }
          }}
        >
          {updater.restarting || updateStatus?.state === "updating"
            ? "Updating…"
            : updateStatus?.state === "dirty"
              ? "Update (dirty)"
              : `↑ Update${(updateStatus?.behind ?? 0) > 1 ? ` (${updateStatus?.behind})` : ""}`}
        </button>
      )}
      <button
        className={`hdr-btn icon-btn ${settingsModalOpen ? "active" : ""}`}
        type="button"
        title="Settings"
        aria-label="Settings"
        onClick={() => setSettingsModalOpen(true)}
      >
        <SettingsIcon />
      </button>
      <ArchiveSettledModal
        state={state}
        open={archiveModalOpen}
        onClose={() => setArchiveModalOpen(false)}
      />
      <SettingsModal
        state={state}
        open={settingsModalOpen}
        onClose={() => setSettingsModalOpen(false)}
        updater={updater}
      />
    </div>
  );
});
