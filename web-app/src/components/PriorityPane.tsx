import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, type PriorityQueueEntry, type PriorityQueueZone } from "../AppViewState";
import { kanbanActions } from "../actions/kanban";
import { copyItemRefsToClipboard } from "../procedures/clipboard";
import { treeActions } from "../actions/tree";
import { findSelectedKanbanColumn } from "../model/Kanban";
import {
  computeValidNudgedLocal,
  formatPriorityThreshold,
  PRIORITY_THRESHOLD_MAX,
  PRIORITY_THRESHOLD_MIN,
  PRIORITY_THRESHOLD_STEP,
} from "../model/priorityQueue";
import { formatEuroDate, formatImportance, formatImportancePrecise, PRIORITY_HORIZON_OPTIONS } from "../model/TaskItem";
import { CopyIcon, KanbanAddIcon, SunIcon } from "./Icons";
import { StatusMenuButton } from "./StatusMenuButton";
import { DragPayload } from "./TreePane";

interface PriorityPaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

interface CardContextMenuState {
  entry: PriorityQueueEntry;
  x: number;
  y: number;
}

const PIN_REFLOW_DELAY_MS = 900;
const PIN_REFLOW_TRANSITION_MS = 240;

export const PriorityPane: React.FC<PriorityPaneProps> = observer(({ state, dragRef }) => {
  const [showPolicy, setShowPolicy] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<CardContextMenuState | null>(null);
  const [ctxPos, setCtxPos] = useState<{ top: number; left: number } | null>(null);
  const [nudgeTick, setNudgeTick] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const topSpacerRef = useRef<HTMLDivElement | null>(null);
  const botSpacerRef = useRef<HTMLDivElement | null>(null);
  const insertLineRef = useRef<HTMLDivElement | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);
  const wasPreviewingRef = useRef<boolean>(false);

  const pinRef = useRef<{ itemId: string; anchorOffset: number } | null>(null);
  const reflowTimerRef = useRef<number | null>(null);
  const reflowCleanupTimerRef = useRef<number | null>(null);

  const zones = state.priorityQueueZones;
  const { actionable, upcoming, belowThreshold, aboveThreshold, all, importanceLadder } = zones;
  const kanbanCount = state.kanbanLinkedTaskIds.size;
  const targetKanbanCol = findSelectedKanbanColumn(state.kanbanColumns);
  const kanbanTargetTitle = targetKanbanCol
    ? `Add to Kanban ("${targetKanbanCol.title}")`
    : 'Add to Kanban ("Selected")';
  const thresholdActive = state.priorityMinScore > 0;
  const thresholdLabel = formatPriorityThreshold(state.priorityMinScore);
  const activeHorizonLabel =
    PRIORITY_HORIZON_OPTIONS.find((o) => o.value === state.priorityHorizon)?.label ??
    state.priorityHorizon;
  const bufferTotal = state.bufferTotalCount;
  const unratedTotal = state.reviewableItemIds.size;
  const insertPreview = state.priorityInsertPreview;
  const showInsertLine = Boolean(insertPreview && (all.length > 0 || insertPreview.eligibleForQueue));
  const previewItemId = insertPreview?.itemId ?? null;
  const previewZone = insertPreview?.zone ?? null;
  const previewSlot = insertPreview?.insertSlot ?? -1;

  const ladderItems = importanceLadder.map((e) => ({
    id: e.id,
    score: e.queueImportance,
    belowThreshold: e.zone === "belowThreshold",
  }));
  const upcomingLadderItems =
    state.priorityLeewaySort === "priority"
      ? [...upcoming, ...belowThreshold].map((e) => ({
          id: e.id,
          score: e.queueImportance,
          belowThreshold: e.zone === "belowThreshold",
        }))
      : null;

  const orderSignature = all
    .map((e) => `${e.id}:${e.zone}:${e.queueImportance}`)
    .join("|");

  const clearPin = useCallback((animate: boolean) => {
    if (reflowTimerRef.current !== null) {
      window.clearTimeout(reflowTimerRef.current);
      reflowTimerRef.current = null;
    }
    if (reflowCleanupTimerRef.current !== null) {
      window.clearTimeout(reflowCleanupTimerRef.current);
      reflowCleanupTimerRef.current = null;
    }
    pinRef.current = null;
    const topEl = topSpacerRef.current;
    const botEl = botSpacerRef.current;
    if (!topEl || !botEl) return;

    const curTop = parseFloat(topEl.style.height) || 0;
    const curBot = parseFloat(botEl.style.height) || 0;
    if (curTop === 0 && curBot === 0) {
      topEl.classList.remove("is-reflowing");
      botEl.classList.remove("is-reflowing");
      return;
    }

    if (animate) {
      topEl.classList.add("is-reflowing");
      botEl.classList.add("is-reflowing");
      topEl.style.height = "0px";
      botEl.style.height = "0px";
      reflowCleanupTimerRef.current = window.setTimeout(() => {
        topEl.classList.remove("is-reflowing");
        botEl.classList.remove("is-reflowing");
        reflowCleanupTimerRef.current = null;
      }, PIN_REFLOW_TRANSITION_MS);
    } else {
      topEl.classList.remove("is-reflowing");
      botEl.classList.remove("is-reflowing");
      topEl.style.height = "0px";
      botEl.style.height = "0px";
    }
  }, []);

  useEffect(() => {
    return () => {
      if (reflowTimerRef.current !== null) window.clearTimeout(reflowTimerRef.current);
      if (reflowCleanupTimerRef.current !== null) window.clearTimeout(reflowCleanupTimerRef.current);
    };
  }, []);

  // Release stationary pin smoothly when selection moves to a different item or pane collapses
  useEffect(() => {
    if (state.priorityCollapsed) {
      clearPin(false);
      return;
    }
    if (pinRef.current && state.focalItemId !== pinRef.current.itemId) {
      clearPin(true);
    }
  }, [state.priorityCollapsed, state.focalItemId, clearPin]);

  // Keep the nudged card stationary under the pointer/thumb, including top/bottom edge cases
  useLayoutEffect(() => {
    const pin = pinRef.current;
    const listEl = listRef.current;
    const topEl = topSpacerRef.current;
    const botEl = botSpacerRef.current;
    if (!pin || !listEl || !topEl || !botEl || state.priorityCollapsed) return;

    const cardEl = listEl.querySelector<HTMLElement>(
      `.priority-card[data-id="${CSS.escape(pin.itemId)}"]`
    );
    if (!cardEl) {
      clearPin(false);
      return;
    }

    const curTopPad = parseFloat(topEl.style.height) || 0;
    const curBotPad = parseFloat(botEl.style.height) || 0;
    const cardViewportTop =
      cardEl.getBoundingClientRect().top - listEl.getBoundingClientRect().top;
    const natTop = cardViewportTop + listEl.scrollTop - curTopPad;
    const natContentH = listEl.scrollHeight - curTopPad - curBotPad;

    let nextTopPad = 0;
    let nextScrollTop = 0;
    if (natTop >= pin.anchorOffset) {
      nextTopPad = 0;
      nextScrollTop = natTop - pin.anchorOffset;
    } else {
      nextTopPad = pin.anchorOffset - natTop;
      nextScrollTop = 0;
    }
    const nextBotPad = Math.max(
      0,
      nextScrollTop + listEl.clientHeight - (nextTopPad + natContentH)
    );

    topEl.classList.remove("is-reflowing");
    botEl.classList.remove("is-reflowing");
    topEl.style.height = `${Math.round(nextTopPad)}px`;
    botEl.style.height = `${Math.round(nextBotPad)}px`;
    listEl.scrollTop = Math.round(nextScrollTop);
  }, [orderSignature, nudgeTick, state.priorityCollapsed, clearPin]);

  // Auto-scroll to insertion preview line while dragging Importance in the tree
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
          const lineY =
            lineEl.getBoundingClientRect().top -
            listEl.getBoundingClientRect().top +
            listEl.scrollTop;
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
  }, [state.priorityCollapsed, showInsertLine, previewItemId, previewZone, previewSlot, all.length]);

  // Context menu positioning & dismiss handlers
  useLayoutEffect(() => {
    if (!ctxMenu) {
      setCtxPos(null);
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estW = 216;
    const estH = ctxMenu.entry.zone === "actionable" ? 136 : 92;
    let left = ctxMenu.x;
    let top = ctxMenu.y;
    if (left + estW > vw - 10) left = Math.max(10, vw - estW - 10);
    if (top + estH > vh - 10) top = Math.max(10, vh - estH - 10);
    setCtxPos({ top, left });
  }, [ctxMenu]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onPointerDown = (e: MouseEvent) => {
      if (ctxMenuRef.current?.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    const listEl = listRef.current;
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    listEl?.addEventListener("scroll", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      listEl?.removeEventListener("scroll", close);
    };
  }, [ctxMenu]);

  const handleNudge = (e: React.MouseEvent, itemId: string, direction: "up" | "down") => {
    e.stopPropagation();
    const listEl = listRef.current;
    if (listEl) {
      const cardEl = listEl.querySelector<HTMLElement>(
        `.priority-card[data-id="${CSS.escape(itemId)}"]`
      );
      if (cardEl) {
        if (reflowCleanupTimerRef.current !== null) {
          window.clearTimeout(reflowCleanupTimerRef.current);
          reflowCleanupTimerRef.current = null;
        }
        topSpacerRef.current?.classList.remove("is-reflowing");
        botSpacerRef.current?.classList.remove("is-reflowing");
        const anchorOffset =
          cardEl.getBoundingClientRect().top - listEl.getBoundingClientRect().top;
        pinRef.current = { itemId, anchorOffset };
      }
    }

    const moved = treeActions.nudgePriorityItem(state, itemId, direction);
    if (moved) {
      setNudgeTick((t) => t + 1);
    }

    if (reflowTimerRef.current !== null) {
      window.clearTimeout(reflowTimerRef.current);
    }
    reflowTimerRef.current = window.setTimeout(() => {
      clearPin(true);
    }, PIN_REFLOW_DELAY_MS);
  };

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

  const renderInsertLine = () => {
    if (!insertPreview) return null;
    const scoreText = formatImportancePrecise(insertPreview.queueImportance);
    const label = insertPreview.belowThreshold
      ? `${scoreText} (< ${thresholdLabel})`
      : insertPreview.eligibleForQueue
        ? `#${insertPreview.predictedRank} · ${scoreText}`
        : `~#${insertPreview.predictedRank} · ${scoreText}`;
    return (
      <div
        ref={insertLineRef}
        className={`priority-insert-line ${insertPreview.belowThreshold ? "is-below-threshold" : ""} ${!insertPreview.eligibleForQueue ? "is-reference" : ""}`}
        data-insert-index={insertPreview.insertSlot}
        data-insert-zone={insertPreview.zone}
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

  const renderCard = (entry: PriorityQueueEntry, zoneIdx: number, zone: PriorityQueueZone) => {
    const {
      item,
      chain,
      fromPeriodicHost,
      hot,
      reviewNeeded,
      qaNeeded,
      inProgress,
      ready,
      dueNow,
      dueUpcoming,
      dependantCount,
      agents,
      startDate,
      queueImportance,
      isNoteCandidate,
      isFolderEntry,
      collapsedChildCount,
      localImportance,
      parentMultiplier,
      inheritedLeeway,
      isUnrated,
    } = entry;
    const isSelected = state.focalItemId === item.id;
    const isPreviewSource = showInsertLine && insertPreview?.itemId === item.id;
    const assigneeLabel = item.humanAssignee
      ? item.isAssigneeSelf
        ? state.selfName
        : item.humanAssignee
      : agents.length > 0
        ? agents.map((a) => a.name).join(", ")
        : "";
    const impTierClass = isUnrated
      ? "unrated"
      : queueImportance >= 7
        ? "high"
        : queueImportance >= 4
          ? "mid"
          : "low";
    const impLabel = formatImportancePrecise(queueImportance);
    const impTooltip = isUnrated
      ? isNoteCandidate
        ? "Unrated note — positioned at 1.0; nudge ↑/↓ to rate and promote to an issue"
        : "Unrated — positioned at 1.0; nudge ↑/↓ to rate"
      : parentMultiplier !== 1 && localImportance !== null
        ? `Effective ${impLabel} (local ×${formatImportance(localImportance)} × parent ${formatImportance(parentMultiplier)})`
        : `Importance ${impLabel}`;
    const showNudgeControls =
      isSelected && (zone !== "upcoming" || state.priorityLeewaySort === "priority");
    const cardLadder =
      zone === "upcoming" && upcomingLadderItems ? upcomingLadderItems : ladderItems;
    const nudgeOpts = showNudgeControls
      ? {
          parentMultiplier,
          hasRatedAncestor: entry.hasRatedAncestor,
          descendantIds: state.getDescendantIds(item.id),
        }
      : null;
    const canNudgeUp =
      showNudgeControls &&
      nudgeOpts !== null &&
      computeValidNudgedLocal(cardLadder, item.id, "up", state.priorityMinScore, nudgeOpts) !== null;
    const canNudgeDown =
      showNudgeControls &&
      nudgeOpts !== null &&
      computeValidNudgedLocal(cardLadder, item.id, "down", state.priorityMinScore, nudgeOpts) !== null;
    const canSendToKanban = !isNoteCandidate && !isFolderEntry;

    return (
      <React.Fragment key={item.id}>
        {showInsertLine && previewZone === zone && previewSlot === zoneIdx && renderInsertLine()}
        <div
          data-id={item.id}
          data-zone={zone}
          className={[
            "priority-card",
            isSelected ? "selected" : "",
            hot ? "is-hot" : "",
            isPreviewSource ? "is-preview-source" : "",
            zone === "upcoming" ? "is-upcoming" : "",
            zone === "belowThreshold" ? "is-below-threshold" : "",
            isNoteCandidate ? "is-note-candidate" : "",
            isFolderEntry ? "is-folder-entry" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          draggable={canSendToKanban}
          onDragStart={(e) => {
            if (!canSendToKanban) return;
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
          onClick={() => {
            const active = document.activeElement as HTMLElement | null;
            if (active && (active.tagName === "INPUT" || active.tagName === "SELECT")) {
              active.blur();
            }
            window.getSelection()?.removeAllRanges();
            treeActions.selectPriorityEntry(state, item.id);
          }}
          onDoubleClick={() => treeActions.selectPriorityEntry(state, item.id, true)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const active = document.activeElement as HTMLElement | null;
            if (active && (active.tagName === "INPUT" || active.tagName === "SELECT")) {
              active.blur();
            }
            window.getSelection()?.removeAllRanges();
            treeActions.selectPriorityEntry(state, item.id);
            setCtxMenu({ entry, x: e.clientX, y: e.clientY });
          }}
          title={
            zone === "actionable"
              ? "Click to select in tree, double-click for details, right-click to Skip for today, or drag onto Kanban"
              : "Click to select in tree, double-click for details, or drag onto Kanban"
          }
        >
          {showNudgeControls && (
            <div
              className="priority-nudge-controls"
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="priority-nudge-btn"
                disabled={!canNudgeUp}
                aria-label="Raise importance one slot"
                title={canNudgeUp ? "Move up (raise importance)" : "Already at maximum importance"}
                onClick={(e) => handleNudge(e, item.id, "up")}
              >
                ▲
              </button>
              <button
                type="button"
                className="priority-nudge-btn"
                disabled={!canNudgeDown}
                aria-label="Lower importance one slot"
                title={canNudgeDown ? "Move down (lower importance)" : "Already at minimum importance"}
                onClick={(e) => handleNudge(e, item.id, "down")}
              >
                ▼
              </button>
            </div>
          )}

          <div className="priority-card-main">
            <div className="priority-card-top">
              {zone === "actionable" && <span className="priority-rank">#{zoneIdx + 1}</span>}
              <span className="priority-card-title">{item.title || "Untitled"}</span>
              <span
                className={`priority-val-badge priority-imp-pill ${impTierClass}`}
                title={impTooltip}
              >
                {impLabel}
              </span>
            </div>

            {chain.length > 0 && (
              <div className="priority-card-chain" title={chain.join(" / ")}>
                {chain.join(" / ")}
              </div>
            )}

            {(isNoteCandidate ||
              isFolderEntry ||
              collapsedChildCount > 0 ||
              hot ||
              reviewNeeded ||
              qaNeeded ||
              inProgress ||
              ready ||
              dueNow ||
              dueUpcoming ||
              dependantCount > 0 ||
              assigneeLabel) && (
              <div className="priority-card-meta">
                {isNoteCandidate && (
                  <span
                    className="priority-badge note-candidate"
                    title="Selected plain note — nudging ↑/↓ promotes it to an issue"
                  >
                    Note
                  </span>
                )}
                {isFolderEntry && (
                  <span
                    className="priority-badge folder-entry"
                    title={
                      collapsedChildCount > 0
                        ? `Rated folder representing ${collapsedChildCount} unrated open item${collapsedChildCount === 1 ? "" : "s"}`
                        : "Rated folder"
                    }
                  >
                    {collapsedChildCount > 0 ? `Folder · ${collapsedChildCount}` : "Folder"}
                  </span>
                )}
                {!isFolderEntry && collapsedChildCount > 0 && (
                  <span
                    className="priority-badge folder-entry"
                    title={`Includes ${collapsedChildCount} unrated sub-item${collapsedChildCount === 1 ? "" : "s"}`}
                  >
                    +{collapsedChildCount} sub
                  </span>
                )}
                {hot && (
                  <span className="priority-badge hot">
                    <SunIcon />
                    <span>Hot</span>
                  </span>
                )}
                {reviewNeeded && <span className="priority-badge status-review-needed">Review needed</span>}
                {!reviewNeeded && qaNeeded && <span className="priority-badge status-qa-needed">QA needed</span>}
                {!reviewNeeded && !qaNeeded && inProgress && <span className="priority-badge status-in-progress">In progress</span>}
                {!reviewNeeded && !qaNeeded && !inProgress && ready && <span className="priority-badge status-ready">Ready</span>}
                {dueNow && (
                  <span
                    className={`priority-badge ${fromPeriodicHost ? "due" : "ripened"}`}
                    title={`Leeway ended ${formatEuroDate(startDate)}${inheritedLeeway ? " (inherited from ancestor)" : ""}`}
                  >
                    {fromPeriodicHost ? "↻ " : ""}Leeway {formatEuroDate(startDate)}
                  </span>
                )}
                {dueUpcoming && (
                  <span
                    className="priority-badge upcoming"
                    title={`Leeway until ${formatEuroDate(startDate)}${inheritedLeeway ? " (inherited from ancestor)" : ""}`}
                  >
                    {fromPeriodicHost ? "↻ " : ""}Until {formatEuroDate(startDate)}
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
              </div>
            )}
          </div>

          {!isNoteCandidate && (
            <div className="priority-card-actions">
              {canSendToKanban && (
                <button
                  type="button"
                  className="priority-kanban-btn"
                  title={kanbanTargetTitle}
                  aria-label={kanbanTargetTitle}
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    kanbanActions.addTaskToSelectedColumn(state, item.id);
                  }}
                >
                  <KanbanAddIcon />
                </button>
              )}
              <StatusMenuButton
                state={state}
                item={item}
                effFrozen={item.isFrozenSelf}
              />
            </div>
          )}
        </div>
      </React.Fragment>
    );
  };

  const renderZone = (entries: readonly PriorityQueueEntry[], zone: PriorityQueueZone) => (
    <>
      {entries.map((entry, idx) => renderCard(entry, idx, zone))}
      {showInsertLine && previewZone === zone && previewSlot >= entries.length && renderInsertLine()}
    </>
  );

  const ctxMenuPortal =
    ctxMenu && ctxPos
      ? createPortal(
          <div
            ref={ctxMenuRef}
            className="status-menu priority-ctx-menu"
            role="menu"
            style={{ top: `${ctxPos.top}px`, left: `${ctxPos.left}px` }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {ctxMenu.entry.zone === "actionable" && !ctxMenu.entry.dueUpcoming && (
              <>
                <button
                  type="button"
                  className="status-menu-item"
                  role="menuitem"
                  onClick={() => {
                    const id = ctxMenu.entry.id;
                    setCtxMenu(null);
                    treeActions.skipForToday(state, id);
                  }}
                >
                  <span className="priority-ctx-icon">⏭</span>
                  <span className="status-menu-label">
                    {ctxMenu.entry.isFolderEntry ? "Skip folder for today" : "Skip for today"}
                  </span>
                  <span className="priority-ctx-hint">
                    {ctxMenu.entry.isFolderEntry ? "Branch → Tomorrow" : "Tomorrow"}
                  </span>
                </button>
                <div className="status-menu-sep" />
              </>
            )}
            {!ctxMenu.entry.isNoteCandidate && !ctxMenu.entry.isFolderEntry && (
              <button
                type="button"
                className="status-menu-item"
                role="menuitem"
                onClick={() => {
                  const id = ctxMenu.entry.id;
                  setCtxMenu(null);
                  kanbanActions.addTaskToSelectedColumn(state, id);
                }}
              >
                <span className="priority-ctx-icon">
                  <KanbanAddIcon />
                </span>
                <span className="status-menu-label">{kanbanTargetTitle}</span>
              </button>
            )}
            <button
              type="button"
              className="status-menu-item"
              role="menuitem"
              onClick={() => {
                const id = ctxMenu.entry.id;
                setCtxMenu(null);
                void copyItemRefsToClipboard(state, [id]);
              }}
            >
              <span className="priority-ctx-icon">
                <CopyIcon />
              </span>
              <span className="status-menu-label">Copy reference</span>
              <span className="priority-ctx-hint">Ctrl+C</span>
            </button>
            <button
              type="button"
              className="status-menu-item"
              role="menuitem"
              onClick={() => {
                const id = ctxMenu.entry.id;
                setCtxMenu(null);
                treeActions.selectPriorityEntry(state, id, true);
              }}
            >
              <span className="priority-ctx-icon">✎</span>
              <span className="status-menu-label">Open details</span>
            </button>
          </div>,
          document.body
        )
      : null;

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
              ? `${aboveThreshold.length} above threshold ≥ ${thresholdLabel} (${all.length} active total)`
              : `${all.length} active item${all.length === 1 ? "" : "s"}`
          }
        >
          {thresholdActive ? `${aboveThreshold.length}/${all.length}` : all.length}
        </span>
        <div className="spacer" />
        <button
          className={`hdr-btn icon-btn priority-info-btn ${showPolicy ? "active" : ""}`}
          type="button"
          title="Priority queue ordering & threshold policy"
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
          title="Set importance threshold — items below stay visible and dimmed under the cutoff line."
        >
          <label className="priority-horizon-label" htmlFor="priority-threshold-slider">
            Threshold
          </label>
          <input
            id="priority-threshold-slider"
            className="priority-threshold-slider"
            type="range"
            min={PRIORITY_THRESHOLD_MIN}
            max={PRIORITY_THRESHOLD_MAX}
            step={PRIORITY_THRESHOLD_STEP}
            value={state.priorityMinScore}
            onChange={(e) => treeActions.setPriorityMinScore(state, parseFloat(e.target.value))}
          />
          <button
            type="button"
            className={`priority-threshold-val ${thresholdActive ? "active" : ""}`}
            disabled={!thresholdActive}
            title={
              thresholdActive
                ? `Threshold at ≥ ${thresholdLabel} — click to reset to All`
                : "No threshold active (0.00+)"
            }
            onClick={() => treeActions.setPriorityMinScore(state, 0)}
          >
            {thresholdActive ? `≥ ${thresholdLabel}` : "All"}
          </button>
        </div>
      </div>

      {showPolicy && (
        <div className="priority-policy-box">
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Zones</div>
            <ol className="priority-policy-list">
              <li>
                <strong>Actionable (≥ threshold):</strong> no leeway or leeway within{" "}
                <strong>{activeHorizonLabel}</strong>, ranked by <strong>Importance</strong>.
                Right-click any item whose leeway is up to <strong>Skip for today</strong>{" "}
                (sets leeway until tomorrow).
              </li>
              <li>
                <strong>Leeway (≥ threshold):</strong> items with leeway beyond{" "}
                <strong>{activeHorizonLabel}</strong>, sorted by earliest leeway or priority
                (never hidden — freeze long-horizon items you don&apos;t want shown).
              </li>
              <li>
                <strong>Below threshold:</strong> dimmed items under the cutoff line, ranked by{" "}
                <strong>Importance</strong>.
              </li>
            </ol>
          </div>
          <div className="priority-policy-section">
            <div className="priority-policy-heading">Relative Ranking &amp; Unrated Items</div>
            <p className="priority-policy-text">
              Unrated items (and the currently selected plain note) appear at <code>1.00</code>.
              Select a card and click <strong>▲ / ▼</strong> to nudge it past its neighbor at the
              midpoint value while the card stays pinned in place.
            </p>
          </div>
          <div className="priority-policy-hint">
            Excludes done/rejected, archived, hidden private, frozen (❄), blocked
            {kanbanCount > 0 ? `, and ${kanbanCount} on Kanban` : ", and items on Kanban"}.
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

      <div className="priority-list" ref={listRef}>
        <div ref={topSpacerRef} className="priority-pin-spacer" aria-hidden="true" />
        <div className="priority-list-items">
          {all.length === 0 ? (
            <>
              {showInsertLine && renderInsertLine()}
              <div className="priority-empty">No active items in the tree.</div>
            </>
          ) : (
            <>
              {renderZone(actionable, "actionable")}

              {(upcoming.length > 0 || (showInsertLine && previewZone === "upcoming")) && (
                <>
                  <div className="priority-section-divider is-upcoming">
                    <span className="priority-section-title">
                      <span className="priority-section-label">
                        Leeway · beyond {activeHorizonLabel}
                      </span>
                      <span className="priority-section-count">{upcoming.length}</span>
                    </span>
                    <div
                      className="priority-leeway-sort"
                      role="group"
                      aria-label="Sort leeway items"
                    >
                      <button
                        type="button"
                        className={`priority-leeway-sort-btn ${state.priorityLeewaySort === "leeway" ? "active" : ""}`}
                        aria-pressed={state.priorityLeewaySort === "leeway"}
                        data-leeway-sort="leeway"
                        title="Sort Leeway items by earliest leeway date"
                        onClick={() => {
                          clearPin(false);
                          treeActions.setPriorityLeewaySort(state, "leeway");
                        }}
                      >
                        Leeway
                      </button>
                      <button
                        type="button"
                        className={`priority-leeway-sort-btn ${state.priorityLeewaySort === "priority" ? "active" : ""}`}
                        aria-pressed={state.priorityLeewaySort === "priority"}
                        data-leeway-sort="priority"
                        title="Sort Leeway items by priority (importance)"
                        onClick={() => {
                          clearPin(false);
                          treeActions.setPriorityLeewaySort(state, "priority");
                        }}
                      >
                        Priority
                      </button>
                    </div>
                  </div>
                  {renderZone(upcoming, "upcoming")}
                </>
              )}

              {thresholdActive && (
                <>
                  <div className="priority-threshold-divider" role="separator">
                    <span className="priority-threshold-line" />
                    <span className="priority-threshold-pill">
                      Threshold ≥ {thresholdLabel}
                      {belowThreshold.length > 0 ? ` · ${belowThreshold.length} below` : ""}
                    </span>
                    <span className="priority-threshold-line" />
                  </div>
                  {belowThreshold.length > 0 || (showInsertLine && previewZone === "belowThreshold")
                    ? renderZone(belowThreshold, "belowThreshold")
                    : null}
                </>
              )}
            </>
          )}
        </div>
        <div ref={botSpacerRef} className="priority-pin-spacer" aria-hidden="true" />
      </div>
      {ctxMenuPortal}
    </aside>
  );
});
