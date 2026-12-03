import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, PRIORITY_SKIP_PENALTY } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { formatImportance, PRIORITY_HORIZON_OPTIONS } from "../model/TaskItem";
import { DragPayload } from "./TreePane";

interface PriorityPaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

export const PriorityPane: React.FC<PriorityPaneProps> = observer(({ state, dragRef }) => {
  const [showPolicy, setShowPolicy] = useState(false);
  const entries = state.priorityQueueItems;
  const skipCountTotal = state.activePrioritySkipCount;
  const kanbanCount = state.kanbanLinkedTaskIds.size;

  const selectEntry = (id: string, openDetail: boolean) => {
    treeActions.revealAndSelect(state, id, openDetail);
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `.tree-row[data-id="${CSS.escape(id)}"]`
      );
      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  return (
    <aside
      className={`buffer-pane priority-pane ${state.priorityCollapsed ? "collapsed" : ""}`}
      style={{ width: `${state.bufferWidth}px` }}
    >
      <div className="buffer-header">
        <span className="buffer-title">Priority</span>
        <span className="buffer-count">{entries.length}</span>
        <div className="spacer" />
        {skipCountTotal > 0 && (
          <button
            className="hdr-btn priority-reset-skips-btn"
            type="button"
            title="Clear all temporary skips for today"
            onClick={() => treeActions.clearPrioritySkips(state)}
          >
            Reset skips ({skipCountTotal})
          </button>
        )}
        <button
          className={`hdr-btn icon-btn priority-info-btn ${showPolicy ? "active" : ""}`}
          type="button"
          title="Priority queue ordering & filtering policy"
          aria-pressed={showPolicy}
          onClick={() => setShowPolicy((prev) => !prev)}
        >
          ⓘ
        </button>
        <button
          className="panel-close-btn"
          type="button"
          title="Collapse priority queue"
          onClick={() => treeActions.togglePriorityPane(state, false)}
        >
          ×
        </button>
      </div>

      <div className="priority-horizon-bar" role="group" aria-label="Planning horizon">
        <span className="priority-horizon-label">Horizon</span>
        <div className="priority-horizon-btns">
          {PRIORITY_HORIZON_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`priority-horizon-btn ${state.priorityHorizon === opt.value ? "active" : ""}`}
              aria-pressed={state.priorityHorizon === opt.value}
              title={`Include periodic & due items within ${opt.label}`}
              onClick={() => treeActions.setPriorityHorizon(state, opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {showPolicy && (
        <div className="priority-policy-box">
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Included</div>
            <p className="priority-policy-text">
              Active tree issues only. Periodic items appear if they tick within the selected
              planning horizon ({PRIORITY_HORIZON_OPTIONS.find((o) => o.value === state.priorityHorizon)?.label ?? state.priorityHorizon}).
              Excludes done/rejected, archived, hidden private, frozen (❄), blocked
              {kanbanCount > 0 ? `, and ${kanbanCount} on Kanban` : ", and items on Kanban"}.
            </p>
          </div>
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Sort Order</div>
            <ol className="priority-policy-list">
              <li>
                <strong>Hot (🔥)</strong> items first.
              </li>
              <li>
                <strong>Effective importance</strong> (high → low): base importance minus{" "}
                <code>{PRIORITY_SKIP_PENALTY.toFixed(1)}</code> per temporary skip today.
              </li>
              <li>
                <strong>Status / urgency</strong>: Review needed → In progress → Ready → Due now → Upcoming in horizon → Draft.
              </li>
              <li>
                <strong>Earliest due / tick date</strong>.
              </li>
              <li>
                <strong>Unblocks count</strong> (most dependants first).
              </li>
              <li>
                <strong>Tree order</strong>.
              </li>
            </ol>
          </div>
          <div className="priority-policy-hint">
            Drag any card onto Kanban to queue it for work (removes it from this list).
            Use <strong>Skip</strong> (↓) for a temporary daily dip in importance.
          </div>
        </div>
      )}

      <div className="buffer-list priority-list">
        {entries.length === 0 ? (
          <div className="priority-empty">
            No active items in the tree.
          </div>
        ) : (
          entries.map((entry, idx) => {
            const {
              item,
              chain,
              hot,
              reviewNeeded,
              inProgress,
              ready,
              periodicDue,
              periodicUpcoming,
              dueNow,
              dueUpcoming,
              dependantCount,
              agents,
              skipCount,
              effectiveImportance,
            } = entry;
            const isSelected = state.selectedId === item.id;
            const penalty = skipCount * PRIORITY_SKIP_PENALTY;
            const assigneeLabel = item.humanAssignee
              ? item.isAssigneeSelf
                ? state.selfName
                : item.humanAssignee
              : agents.length > 0
                ? agents.map((a) => a.name).join(", ")
                : "";

            return (
              <div
                key={item.id}
                className={`priority-card ${isSelected ? "selected" : ""} ${skipCount > 0 ? "is-skipped" : ""} ${hot ? "is-hot" : ""}`}
                draggable
                onDragStart={(e) => {
                  dragRef.current = {
                    source: "priority",
                    ids: [item.id],
                    title: item.title,
                  };
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", item.id);
                }}
                onDragEnd={() => {
                  if (dragRef.current?.source === "priority") {
                    dragRef.current = null;
                  }
                }}
                onClick={() => selectEntry(item.id, Boolean(state.detailId))}
                onDoubleClick={() => selectEntry(item.id, true)}
                title="Click to select in tree, double-click for details, or drag onto Kanban"
              >
                <div className="priority-card-top">
                  <span className="priority-rank">#{idx + 1}</span>
                  <span className="priority-card-title">{item.title || "Untitled"}</span>
                  {(item.importance > 0 || skipCount > 0) && (
                    <span
                      className={`priority-imp ${skipCount > 0 ? "dipped" : ""}`}
                      title={
                        skipCount > 0
                          ? `Effective ${effectiveImportance.toFixed(1)} (base ${formatImportance(item.importance)} − ${penalty.toFixed(1)} from ${skipCount} skip${skipCount === 1 ? "" : "s"})`
                          : `Importance ${formatImportance(item.importance)}`
                      }
                    >
                      {skipCount > 0 ? effectiveImportance.toFixed(1) : formatImportance(item.importance)}
                    </span>
                  )}
                  <button
                    type="button"
                    className="priority-skip-btn"
                    title={`Temporarily lower importance by ${PRIORITY_SKIP_PENALTY.toFixed(1)} for today`}
                    onClick={(e) => {
                      e.stopPropagation();
                      treeActions.skipPriorityItem(state, item.id);
                    }}
                  >
                    ↓
                  </button>
                </div>

                {chain.length > 0 && (
                  <div className="priority-card-chain" title={chain.join(" / ")}>
                    {chain.join(" / ")}
                  </div>
                )}

                {(hot || reviewNeeded || inProgress || ready || periodicDue || periodicUpcoming || dueNow || dueUpcoming || dependantCount > 0 || assigneeLabel || skipCount > 0) && (
                  <div className="priority-card-meta">
                    {hot && <span className="priority-badge hot">🔥 Hot</span>}
                    {reviewNeeded && <span className="priority-badge status-review-needed">Review needed</span>}
                    {!reviewNeeded && inProgress && <span className="priority-badge status-in-progress">In progress</span>}
                    {!reviewNeeded && !inProgress && ready && <span className="priority-badge status-ready">Ready</span>}
                    {periodicDue && (
                      <span
                        className="priority-badge due"
                        title={item.nextDue ? `Periodic due ${item.nextDue}` : "Periodic due"}
                      >
                        Due{item.nextDue ? ` ${item.nextDue}` : ""}
                      </span>
                    )}
                    {periodicUpcoming && (
                      <span
                        className="priority-badge upcoming"
                        title={`Periodic tick on ${item.nextDue}`}
                      >
                        Ticks {item.nextDue}
                      </span>
                    )}
                    {dueNow && (
                      <span
                        className="priority-badge ripened"
                        title={`Due ${item.frozenUntil}`}
                      >
                        Due {item.frozenUntil}
                      </span>
                    )}
                    {dueUpcoming && (
                      <span
                        className="priority-badge upcoming"
                        title={`Due ${item.frozenUntil}`}
                      >
                        Due {item.frozenUntil}
                      </span>
                    )}
                    {dependantCount > 0 && (
                      <span className="priority-badge unblocks">
                        Unblocks {dependantCount}
                      </span>
                    )}
                    {assigneeLabel && (
                      <span className="priority-badge assignee" title={`Assigned: ${assigneeLabel}`}>
                        {assigneeLabel}
                      </span>
                    )}
                    {skipCount > 0 && (
                      <button
                        type="button"
                        className="priority-badge skipped-chip"
                        title="Click to restore base importance"
                        onClick={(e) => {
                          e.stopPropagation();
                          treeActions.unskipPriorityItem(state, item.id);
                        }}
                      >
                        −{penalty.toFixed(1)} ×
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
});
