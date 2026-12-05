import React, { useLayoutEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, PRIORITY_SKIP_PENALTY } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { PRIORITY_HORIZON_OPTIONS } from "../model/TaskItem";
import {
  formatFormulaTooltip,
  getPriorityFormula,
  PRIORITY_FORMULAS,
  type PriorityFormulaId,
} from "../model/priorityScore";
import { DragPayload } from "./TreePane";

interface PriorityPaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

export const PriorityPane: React.FC<PriorityPaneProps> = observer(({ state, dragRef }) => {
  const [showPolicy, setShowPolicy] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const insertLineRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);
  const wasPreviewingRef = useRef<boolean>(false);
  const allEntries = state.priorityQueueAllItems;
  const entries = state.priorityQueueItems;
  const skipCountTotal = state.activePrioritySkipCount;
  const kanbanCount = state.kanbanLinkedTaskIds.size;
  const activeFormula = getPriorityFormula(state.priorityFormula);
  const thresholdActive = state.priorityMinScore > 0;
  const bufferTotal = state.bufferTotalCount;
  const unratedTotal = state.reviewableItemIds.size;
  const insertPreview = state.priorityInsertPreview;
  const showInsertLine = Boolean(
    insertPreview &&
      (entries.length > 0 || (thresholdActive && allEntries.length > 0 && !insertPreview.belowThreshold))
  );
  const previewItemId = insertPreview?.itemId ?? null;
  const previewSlot = insertPreview?.insertSlot ?? -1;

  useLayoutEffect(() => {
    const listEl = listRef.current;
    if (!listEl || state.priorityCollapsed) {
      if (wasPreviewingRef.current) {
        wasPreviewingRef.current = false;
        savedScrollTopRef.current = null;
      }
      return;
    }

    if (showInsertLine) {
      if (!wasPreviewingRef.current) {
        wasPreviewingRef.current = true;
        savedScrollTopRef.current = listEl.scrollTop;
      }
      const lineEl = insertLineRef.current;
      if (lineEl) {
        const viewH = listEl.clientHeight;
        const maxScroll = Math.max(0, listEl.scrollHeight - viewH);
        if (maxScroll > 0 && viewH > 0) {
          const lineY = lineEl.offsetTop;
          const curTop = listEl.scrollTop;
          const margin = Math.min(Math.floor(viewH * 0.35), 120);
          let nextTop = curTop;
          if (lineY < curTop || lineY > curTop + viewH) {
            nextTop = lineY - viewH / 2;
          } else if (lineY < curTop + margin) {
            nextTop = lineY - margin;
          } else if (lineY > curTop + viewH - margin) {
            nextTop = lineY - (viewH - margin);
          }
          const clamped = Math.max(0, Math.min(maxScroll, Math.round(nextTop)));
          if (clamped !== Math.round(curTop)) {
            listEl.scrollTop = clamped;
          }
        }
      }
    } else if (wasPreviewingRef.current) {
      wasPreviewingRef.current = false;
      if (savedScrollTopRef.current !== null) {
        listEl.scrollTop = savedScrollTopRef.current;
        savedScrollTopRef.current = null;
      }
    }
  }, [state.priorityCollapsed, showInsertLine, previewItemId, previewSlot, entries.length]);
  const bufferTooltip = (() => {
    if (bufferTotal <= 0) return "";
    const parts: string[] = [];
    if (state.bufferNotes.length > 0) {
      parts.push(`${state.bufferNotes.length} note${state.bufferNotes.length === 1 ? "" : "s"}`);
    }
    if (state.bufferItems.length > 0) {
      parts.push(`${state.bufferItems.length} item${state.bufferItems.length === 1 ? "" : "s"}`);
    }
    if (state.bufferAgents.length > 0) {
      parts.push(`${state.bufferAgents.length} agent${state.bufferAgents.length === 1 ? "" : "s"}`);
    }
    if (state.suggestions.length > 0) {
      parts.push(`${state.suggestions.length} suggestion${state.suggestions.length === 1 ? "" : "s"}`);
    }
    return `Buffer is not clean: ${bufferTotal} unclassified ${bufferTotal === 1 ? "item" : "items"} (${parts.join(", ")}) may need triage before picking work — click to open Buffer`;
  })();

  const selectEntry = (id: string, openDetail: boolean) => {
    treeActions.revealAndSelect(state, id, openDetail);
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `#treePane .row[data-id="${CSS.escape(id)}"]`
      );
      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const renderInsertLine = () => {
    if (!insertPreview) return null;
    const scoreText = insertPreview.priority.score.toFixed(1);
    const label = insertPreview.belowThreshold
      ? `${scoreText} (< ${state.priorityMinScore.toFixed(1)})`
      : insertPreview.eligibleForQueue
        ? `#${insertPreview.predictedRank} · ${scoreText}`
        : `~#${insertPreview.predictedRank} · ${scoreText}`;
    return (
      <div
        ref={insertLineRef}
        className={`priority-insert-line ${insertPreview.belowThreshold ? "is-below-threshold" : ""} ${!insertPreview.eligibleForQueue ? "is-reference" : ""}`}
        data-insert-index={insertPreview.insertSlot}
        data-predicted-rank={insertPreview.predictedRank}
        data-preview-item-id={insertPreview.itemId}
        data-preview-score={scoreText}
        aria-hidden="true"
      >
        <span className="priority-insert-dot" />
        <span className="priority-insert-bar" />
        <span className="priority-insert-pill">{label}</span>
      </div>
    );
  };

  return (
    <aside
      className={`buffer-pane priority-pane ${state.priorityCollapsed ? "collapsed" : ""}`}
      style={{ width: `${state.bufferWidth}px` }}
    >
      <div className="buffer-header">
        <span className="buffer-title">Priority</span>
        <span
          className="buffer-count"
          title={
            thresholdActive
              ? `Showing ${entries.length} of ${allEntries.length} items with priority ≥ ${state.priorityMinScore.toFixed(1)}`
              : `${entries.length} active item${entries.length === 1 ? "" : "s"}`
          }
        >
          {thresholdActive ? `${entries.length}/${allEntries.length}` : entries.length}
        </span>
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
          title="Priority queue ordering, formulas & filtering policy"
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

      <div className="priority-controls">
        <div
          className="priority-control-row"
          title="Filter queue to items with priority score ≥ threshold — shift it up or down to match available work time."
        >
          <label className="priority-horizon-label" htmlFor="priority-threshold-slider">
            Threshold
          </label>
          <input
            id="priority-threshold-slider"
            className="priority-threshold-slider"
            type="range"
            min={0}
            max={10}
            step={0.5}
            value={state.priorityMinScore}
            onChange={(e) => treeActions.setPriorityMinScore(state, parseFloat(e.target.value))}
          />
          <button
            type="button"
            className={`priority-threshold-val ${thresholdActive ? "active" : ""}`}
            disabled={!thresholdActive}
            title={
              thresholdActive
                ? `Filtering to priority ≥ ${state.priorityMinScore.toFixed(1)} — click to reset to All`
                : "Showing all scores (0.0+)"
            }
            onClick={() => treeActions.setPriorityMinScore(state, 0)}
          >
            {thresholdActive ? `≥ ${state.priorityMinScore.toFixed(1)}` : "All"}
          </button>
        </div>

        <div className="priority-control-row">
          <label className="priority-horizon-label" htmlFor="priority-formula-select">
            Formula
          </label>
          <select
            id="priority-formula-select"
            className="priority-formula-select"
            value={state.priorityFormula}
            title={formatFormulaTooltip(activeFormula)}
            onChange={(e) =>
              treeActions.setPriorityFormula(state, e.target.value as PriorityFormulaId)
            }
          >
            {PRIORITY_FORMULAS.map((f) => (
              <option key={f.id} value={f.id} title={formatFormulaTooltip(f)}>
                {f.letter} — {f.name}
              </option>
            ))}
          </select>
          <span
            className="priority-formula-hint"
            title={formatFormulaTooltip(activeFormula)}
            aria-label={`Active formula: ${activeFormula.name}`}
          >
            ?
          </span>
        </div>
      </div>

      {showPolicy && (
        <div className="priority-policy-box">
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Included</div>
            <p className="priority-policy-text">
              Active tree issues only. Periodic and start-dated items appear if they start within
              the <strong>Horizon</strong> set in the top menubar (
              {PRIORITY_HORIZON_OPTIONS.find((o) => o.value === state.priorityHorizon)?.label ??
                state.priorityHorizon}
              ). Shift the <strong>Threshold</strong> slider to filter by minimum priority score.
              Excludes done/rejected, archived, hidden private, deferred/frozen (❄), blocked
              {kanbanCount > 0 ? `, and ${kanbanCount} on Kanban` : ", and items on Kanban"}.
            </p>
          </div>
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Score Formulas (τ = Δt / P)</div>
            <p className="priority-policy-text">
              Each card shows <code>f(Δt, I)=score</code> where <code>Δt</code> is days until the
              item&apos;s start date (negative = past start), <code>P</code> is its period or deferral
              span, and <code>I</code> is effective importance (0–10). Unscheduled items score{" "}
              <code>I</code>.
            </p>
            <ul className="priority-policy-formulas">
              {PRIORITY_FORMULAS.map((f) => (
                <li
                  key={f.id}
                  className={f.id === state.priorityFormula ? "active" : ""}
                  title={formatFormulaTooltip(f)}
                >
                  <code>{f.letter}</code> <strong>{f.name}</strong>: <code>{f.formulaText}</code>
                </li>
              ))}
            </ul>
          </div>
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Sort Order</div>
            <ol className="priority-policy-list">
              <li>
                <strong>Hot (🔥)</strong> items first.
              </li>
              <li>
                <strong>Priority score</strong> (high → low) via the active formula; temporary skips
                today subtract <code>{PRIORITY_SKIP_PENALTY.toFixed(1)}</code> from <code>I</code>.
              </li>
              <li>
                <strong>Status / readiness</strong>: Review needed → Testing needed → In progress → Ready → Start now → Upcoming in horizon → Draft.
              </li>
              <li>
                <strong>Earliest start date</strong>, then <strong>Unblocks count</strong>, then{" "}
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

      <div className="priority-list-badges">
        {bufferTotal > 0 && (
          <button
            type="button"
            className="priority-list-badge priority-buffer-dirty-btn"
            title={bufferTooltip}
            aria-label={bufferTooltip}
            onClick={() => treeActions.toggleBufferCollapsed(state, false)}
          >
            <span className="priority-list-badge-dot" aria-hidden="true" />
            <span>Buffer {bufferTotal}</span>
          </button>
        )}
        <span
          className="priority-list-badge priority-unrated-badge"
          title="Tree items without an importance rating that are eligible for Review"
        >
          <span className="priority-list-badge-dot" aria-hidden="true" />
          <span>Unrated {unratedTotal}</span>
        </span>
      </div>
      <div className="buffer-list priority-list" ref={listRef}>
        {entries.length === 0 ? (
          <>
            {showInsertLine && renderInsertLine()}
            <div className="priority-empty">
              {thresholdActive && allEntries.length > 0 ? (
                <>
                  <div>
                    No items with priority ≥ {state.priorityMinScore.toFixed(1)} ({allEntries.length}{" "}
                    below threshold).
                  </div>
                  <button
                    type="button"
                    className="hdr-btn priority-empty-reset"
                    onClick={() => treeActions.setPriorityMinScore(state, 0)}
                  >
                    Show all
                  </button>
                </>
              ) : (
                "No active items in the tree."
              )}
            </div>
          </>
        ) : (
          <>
            {entries.map((entry, idx) => {
              const {
                item,
                chain,
                hot,
                reviewNeeded,
                testingNeeded,
                inProgress,
                ready,
                periodicDue,
                periodicUpcoming,
                dueNow,
                dueUpcoming,
                dependantCount,
                agents,
                skipCount,
                priority,
              } = entry;
              const isSelected = state.selectedId === item.id;
              const isPreviewSource = showInsertLine && insertPreview?.itemId === item.id;
              const penalty = skipCount * PRIORITY_SKIP_PENALTY;
              const assigneeLabel = item.humanAssignee
                ? item.isAssigneeSelf
                  ? state.selfName
                  : item.humanAssignee
                : agents.length > 0
                  ? agents.map((a) => a.name).join(", ")
                  : "";
              const scoreTierClass =
                skipCount > 0
                  ? "dipped"
                  : priority.score >= 7
                    ? "high"
                    : priority.score >= 4
                      ? "mid"
                      : "low";
              const startArgClass =
                priority.daysToStart === null
                  ? "empty"
                  : periodicDue || dueNow
                    ? "ripened"
                    : periodicUpcoming || item.isPeriodicSelf
                      ? "periodic"
                      : "due";
              const impArgClass =
                skipCount > 0
                  ? "dipped"
                  : entry.effectiveImportance > 0
                    ? "has-value"
                    : "empty";

              return (
                <React.Fragment key={item.id}>
                  {showInsertLine && insertPreview?.insertSlot === idx && renderInsertLine()}
                  <div
                    className={`priority-card ${isSelected ? "selected" : ""} ${skipCount > 0 ? "is-skipped" : ""} ${hot ? "is-hot" : ""} ${isPreviewSource ? "is-preview-source" : ""}`}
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
                      <span className="priority-formula-expr" title={priority.tooltip}>
                        <span className="priority-formula-punct">{priority.letter}(</span>
                        <span className={`priority-val-badge arg-start ${startArgClass}`}>
                          {priority.deltaLabel}
                        </span>
                        <span className="priority-formula-punct">,</span>
                        <span className={`priority-val-badge arg-imp ${impArgClass}`}>
                          {priority.impLabel}
                        </span>
                        <span className="priority-formula-punct">)=</span>
                        <span className={`priority-val-badge arg-result ${scoreTierClass}`}>
                          {priority.scoreLabel}
                        </span>
                      </span>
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

                    {(hot || reviewNeeded || testingNeeded || inProgress || ready || periodicDue || periodicUpcoming || dueNow || dueUpcoming || dependantCount > 0 || assigneeLabel || skipCount > 0) && (
                      <div className="priority-card-meta">
                        {hot && <span className="priority-badge hot">🔥 Hot</span>}
                        {reviewNeeded && <span className="priority-badge status-review-needed">Review needed</span>}
                        {!reviewNeeded && testingNeeded && <span className="priority-badge status-testing-needed">Testing needed</span>}
                        {!reviewNeeded && !testingNeeded && inProgress && <span className="priority-badge status-in-progress">In progress</span>}
                        {!reviewNeeded && !testingNeeded && !inProgress && ready && <span className="priority-badge status-ready">Ready</span>}
                        {periodicDue && (
                          <span
                            className="priority-badge due"
                            title={item.nextDue ? `Periodic start ${item.nextDue}` : "Periodic start now"}
                          >
                            Start{item.nextDue ? ` ${item.nextDue}` : " now"}
                          </span>
                        )}
                        {periodicUpcoming && (
                          <span
                            className="priority-badge upcoming"
                            title={`Periodic cycle starts ${item.effectiveNextDue}`}
                          >
                            Starts {item.effectiveNextDue}
                          </span>
                        )}
                        {dueNow && (
                          <span
                            className="priority-badge ripened"
                            title={`Start date ${item.frozenUntil}`}
                          >
                            Start {item.frozenUntil}
                          </span>
                        )}
                        {dueUpcoming && (
                          <span
                            className="priority-badge upcoming"
                            title={`Start date ${item.frozenUntil}`}
                          >
                            Starts {item.frozenUntil}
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
                </React.Fragment>
              );
            })}
            {showInsertLine && (insertPreview?.insertSlot ?? -1) >= entries.length && renderInsertLine()}
          </>
        )}
      </div>
    </aside>
  );
});
