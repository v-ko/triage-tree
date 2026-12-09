import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, VisibleTreeRow } from "../AppViewState";
import { treeActions } from "../actions/tree";
import {
  computeTomatoGrid,
  DURATION_STEPS,
  durationStepToLeewaySpec,
  formatImportance,
  formatLeewaySpecHuman,
  formatLeewaySpecShort,
  leewaySpecToDurationStep,
  normalizeLeewaySpec,
  stepToDateIso,
  todayIso,
} from "../model/TaskItem";
import { TomatoIcon } from "./Icons";

function pixelToImportance(el: HTMLElement, clientX: number): number | null {
  const rect = el.getBoundingClientRect();
  const dx = clientX - rect.left;
  if (dx <= 3) return null;
  const frac = Math.min(1, Math.max(0, dx / Math.max(1, rect.width)));
  return Math.max(0.1, Math.round(frac * 100) / 10);
}

function pixelToFreezeStep(el: HTMLElement, clientX: number): number {
  const rect = el.getBoundingClientRect();
  const dx = clientX - rect.left;
  if (dx <= 3) return 0;
  const frac = Math.min(1, Math.max(0, dx / Math.max(1, rect.width)));
  const maxIdx = DURATION_STEPS.length - 1;
  return Math.max(1, Math.min(maxIdx, Math.round(frac * maxIdx)));
}

function formatFreezeStepShort(stepIdx: number): string {
  const step = DURATION_STEPS[stepIdx];
  if (!step || (step.days === null && step.months === null)) return "";
  if (step.months !== null) return step.months === 12 ? "1y" : `${step.months}m`;
  if (step.days !== null && step.days >= 21 && step.days % 7 === 0) {
    return `${step.days / 7}w`;
  }
  return `${step.days}d`;
}

export const PhaseCell: React.FC<{
  state: AppViewState;
  row: VisibleTreeRow;
  linking: boolean;
}> = observer(({ state, row, linking }) => {
  const [dragStep, setDragStep] = useState<number | null>(null);
  const { item } = row;
  const closed = item.isDone || item.isRejected;
  const fromPeriodicHost = Boolean((item.metadata["periodic-host"] || "").trim());
  const isPeriodicGroup =
    item.nodeKind === "folder" && item.isPeriodicSelf && row.periodicTemplateChildCount > 0;
  const isPeriodicHost =
    item.nodeKind === "folder" && item.isPeriodicSelf && row.periodicTemplateChildCount === 0;
  const isTemplateTask = row.inPeriodicTemplate && item.nodeKind !== "folder";
  const isRelativeLeeway = isTemplateTask || isPeriodicHost;
  const canDragDue =
    !linking && !closed && !isPeriodicGroup && (!row.inPeriodicTemplate || isTemplateTask);
  const hidePhase =
    item.isRejected || item.isDone || row.inPeriodicTemplate || isPeriodicHost || isPeriodicGroup;
  const phase = hidePhase ? null : item.getPeriodPhase(state.priorityHorizon);

  const ownTplLeeway = isTemplateTask
    ? normalizeLeewaySpec(item.metadata["periodic-leeway"], true)
    : isPeriodicHost
      ? normalizeLeewaySpec(item.periodLeeway, false)
      : "";
  const hostTplLeeway = isTemplateTask
    ? (state.getEnclosingPeriodicHost(item.id)?.periodLeeway ?? "")
    : "";

  const isDragging = dragStep !== null;
  const maxIdx = DURATION_STEPS.length - 1;
  const tplStepIdx = ownTplLeeway ? leewaySpecToDurationStep(ownTplLeeway) : 0;
  const fillPct = isDragging
    ? dragStep > 0
      ? Math.max(4, Math.round((dragStep / maxIdx) * 100))
      : 0
    : isRelativeLeeway
      ? ownTplLeeway && ownTplLeeway !== "none"
        ? ownTplLeeway === "cycle"
          ? 100
          : ownTplLeeway === "0d"
            ? 8
            : Math.max(4, Math.round((tplStepIdx / maxIdx) * 100))
        : 0
      : phase === null
        ? 0
        : phase.fill === null
          ? 100
          : phase.fill > 0
            ? Math.max(4, Math.round(phase.fill * 100))
            : 0;

  const displayKind = isDragging
    ? dragStep > 0
      ? isRelativeLeeway
        ? "periodic"
        : "due"
      : isPeriodicHost
        ? "periodic"
        : null
    : isPeriodicHost
      ? "periodic"
      : isTemplateTask
        ? ownTplLeeway
          ? "periodic"
          : null
        : phase
          ? phase.kind === "due" && fromPeriodicHost
            ? "periodic"
            : phase.kind
          : null;
  const displayLabel = isDragging
    ? isRelativeLeeway
      ? dragStep > 0
        ? `+${formatFreezeStepShort(dragStep)}`
        : isPeriodicHost
          ? "cycle"
          : ""
      : formatFreezeStepShort(dragStep)
    : isPeriodicHost
      ? ownTplLeeway
        ? ownTplLeeway === "none" || ownTplLeeway === "0d"
          ? ownTplLeeway
          : `+${ownTplLeeway}`
        : "cycle"
      : isTemplateTask
        ? ownTplLeeway
          ? ownTplLeeway === "none" || ownTplLeeway === "cycle" || ownTplLeeway === "0d"
            ? ownTplLeeway
            : `+${ownTplLeeway}`
          : hostTplLeeway
            ? formatLeewaySpecShort(hostTplLeeway)
            : ""
        : (phase?.label ?? "");
  const showFill = isDragging
    ? dragStep > 0 || isPeriodicHost
    : isPeriodicHost
      ? true
      : isTemplateTask
        ? Boolean(ownTplLeeway || hostTplLeeway)
        : phase !== null;

  const tooltip = isDragging
    ? isPeriodicHost
      ? dragStep > 0
        ? `Default spawn leeway: ${DURATION_STEPS[dragStep].label} per spawn`
        : "Release to reset to full cycle leeway"
      : isTemplateTask
        ? dragStep > 0
          ? `Template leeway: ${DURATION_STEPS[dragStep].label} per spawn`
          : "Release to inherit Periodic host leeway"
        : dragStep > 0
          ? `${DURATION_STEPS[dragStep].label} leeway (until ${stepToDateIso(dragStep)})`
          : "Release to clear leeway"
    : isPeriodicGroup
      ? "Periodic schedule group — spawns its template children (set group default leeway in Properties)"
      : isPeriodicHost
        ? `Default spawn leeway: ${formatLeewaySpecHuman(ownTplLeeway)} (click or drag to set; left edge resets to full cycle)`
      : isTemplateTask
        ? ownTplLeeway
          ? `Template leeway: ${formatLeewaySpecHuman(ownTplLeeway)} (click or drag to set; left edge inherits host)`
          : `Inherits host leeway: ${formatLeewaySpecHuman(hostTplLeeway)} (click or drag to override)`
        : canDragDue
          ? phase
            ? `${phase.tooltip} (click or drag to set leeway; left edge clears)`
            : "Click or drag to set leeway (1d – 1y; left edge clears)"
          : (phase?.tooltip ?? "No leeway or periodic schedule");

  return (
    <div
      className={[
        "row-phase-col",
        canDragDue ? "draggable-freeze" : "",
        isDragging ? "dragging" : "",
        displayKind ? `has-phase ${displayKind}` : "",
        !isDragging && phase?.ripened ? "ripened" : "",
        !isDragging && phase?.fill === null ? "indefinite" : "",
        !isDragging && phase?.overflow ? "overflow" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      title={tooltip}
      onClick={(e) => {
        e.stopPropagation();
        if (!canDragDue && !linking) {
          treeActions.selectSingle(state, item.id);
        }
      }}
      onPointerDown={(e) => {
        if (!canDragDue || e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragStep(pixelToFreezeStep(e.currentTarget, e.clientX));
      }}
      onPointerMove={(e) => {
        if (dragStep === null) return;
        setDragStep(pixelToFreezeStep(e.currentTarget, e.clientX));
      }}
      onPointerUp={(e) => {
        if (dragStep === null) return;
        const step = pixelToFreezeStep(e.currentTarget, e.clientX);
        setDragStep(null);
        if (isPeriodicHost) {
          treeActions.setHostPeriodLeeway(state, item.id, step > 0 ? durationStepToLeewaySpec(step) : "");
        } else if (isTemplateTask) {
          treeActions.setTemplateLeeway(state, item.id, step > 0 ? durationStepToLeewaySpec(step) : "");
        } else {
          treeActions.setDueDate(state, item.id, step > 0 ? stepToDateIso(step) : "");
        }
      }}
      onPointerCancel={() => {
        if (dragStep !== null) setDragStep(null);
      }}
    >
      {showFill && (
        <>
          <div className="phase-fill" style={{ width: `${fillPct}%` }} />
          <span className="phase-label">{displayLabel}</span>
        </>
      )}
    </div>
  );
});

export const ImportanceCell: React.FC<{
  state: AppViewState;
  itemId: string;
  importance: number | null;
  disabled?: boolean;
}> = observer(({ state, itemId, importance, disabled = false }) => {
  const [dragState, setDragState] = useState<{ value: number | null } | null>(null);
  const ownsPreviewRef = useRef(false);
  const isDragging = dragState !== null;
  const displayVal = isDragging ? dragState.value : importance;
  const fillPct = displayVal !== null ? Math.max(0, Math.min(100, (displayVal / 10) * 100)) : 0;

  useEffect(() => {
    return () => {
      if (ownsPreviewRef.current) {
        ownsPreviewRef.current = false;
        treeActions.setImportancePreview(state, null);
      }
    };
  }, [state]);

  if (disabled) {
    return <div className="row-importance-col" />;
  }

  return (
    <div
      className={`row-importance-col ${displayVal !== null ? "has-value" : ""} ${
        isDragging ? "dragging" : ""
      }`}
      title={
        displayVal !== null
          ? `Importance: ${formatImportance(displayVal)} (click or drag to set; left edge clears)`
          : "Click or drag to set importance (0.10 – 10.0)"
      }
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const val = pixelToImportance(e.currentTarget, e.clientX);
        ownsPreviewRef.current = true;
        setDragState({ value: val });
        treeActions.setImportancePreview(state, { itemId, importance: val });
      }}
      onPointerMove={(e) => {
        if (!isDragging) return;
        const val = pixelToImportance(e.currentTarget, e.clientX);
        setDragState({ value: val });
        treeActions.setImportancePreview(state, { itemId, importance: val });
      }}
      onPointerUp={(e) => {
        if (!isDragging) return;
        const val = pixelToImportance(e.currentTarget, e.clientX);
        ownsPreviewRef.current = false;
        setDragState(null);
        treeActions.setImportancePreview(state, null);
        treeActions.setImportance(state, itemId, val);
      }}
      onPointerCancel={() => {
        if (isDragging) {
          ownsPreviewRef.current = false;
          setDragState(null);
          treeActions.setImportancePreview(state, null);
        }
      }}
    >
      {displayVal !== null && (
        <>
          <div className="imp-fill" style={{ width: `${fillPct}%` }} />
          <span className="imp-label">{formatImportance(displayVal)}</span>
        </>
      )}
    </div>
  );
});

const SHORT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatTargetDateShort(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month, day));
  if (Number.isNaN(d.getTime())) return isoDate;
  const wd = SHORT_WEEKDAYS[d.getUTCDay()];
  const mon = SHORT_MONTHS[d.getUTCMonth()];
  const curYear = Number(todayIso().slice(0, 4));
  return year !== curYear ? `${mon} ${day}, ${year}` : `${wd}, ${mon} ${day}`;
}

export const PriorityCell: React.FC<{
  state: AppViewState;
  row: VisibleTreeRow;
  linking: boolean;
}> = observer(({ state, row, linking }) => {
  const [startDrag, setStartDrag] = useState<{
    step: number;
    clientX: number;
    topY: number;
  } | null>(null);
  const [impDrag, setImpDrag] = useState<{ value: number | null } | null>(null);
  const ownsImpPreviewRef = useRef(false);

  useEffect(() => {
    return () => {
      if (ownsImpPreviewRef.current) {
        ownsImpPreviewRef.current = false;
        treeActions.setImportancePreview(state, null);
      }
    };
  }, [state]);

  const { item } = row;
  const closed = item.isDone || item.isRejected;
  const fromPeriodicHost = Boolean((item.metadata["periodic-host"] || "").trim());
  const isPeriodicGroup =
    item.nodeKind === "folder" && item.isPeriodicSelf && row.periodicTemplateChildCount > 0;
  const isPeriodicHost =
    item.nodeKind === "folder" && item.isPeriodicSelf && row.periodicTemplateChildCount === 0;
  const isTemplateTask = row.inPeriodicTemplate && item.nodeKind !== "folder";
  const isRelativeLeeway = isTemplateTask || isPeriodicHost;
  const canDragStart =
    !linking && !closed && !isPeriodicGroup && (!row.inPeriodicTemplate || isTemplateTask);
  const hidePhase =
    item.isRejected || item.isDone || row.inPeriodicTemplate || isPeriodicHost || isPeriodicGroup;
  const phase = hidePhase ? null : item.getPeriodPhase(state.priorityHorizon);

  const ownTplLeeway = isTemplateTask
    ? normalizeLeewaySpec(item.metadata["periodic-leeway"], true)
    : isPeriodicHost
      ? normalizeLeewaySpec(item.periodLeeway, false)
      : "";
  const hostTplLeeway = isTemplateTask
    ? (state.getEnclosingPeriodicHost(item.id)?.periodLeeway ?? "")
    : "";

  const isStartDragging = startDrag !== null;
  const maxIdx = DURATION_STEPS.length - 1;
  const tplStepIdx = ownTplLeeway ? leewaySpecToDurationStep(ownTplLeeway) : 0;
  const startFillPct = isStartDragging
    ? startDrag.step > 0
      ? Math.max(5, Math.round((startDrag.step / maxIdx) * 100))
      : 0
    : isRelativeLeeway
      ? ownTplLeeway && ownTplLeeway !== "none"
        ? ownTplLeeway === "cycle"
          ? 100
          : ownTplLeeway === "0d"
            ? 8
            : Math.max(5, Math.round((tplStepIdx / maxIdx) * 100))
        : 0
      : phase === null
        ? 0
        : phase.fill === null
          ? 100
          : phase.fill > 0
            ? Math.max(5, Math.round(phase.fill * 100))
            : 0;

  const startKind = isStartDragging
    ? startDrag.step > 0
      ? isRelativeLeeway
        ? "periodic"
        : "due"
      : isPeriodicHost
        ? "periodic"
        : null
    : isPeriodicHost
      ? "periodic"
      : isTemplateTask
        ? ownTplLeeway
          ? "periodic"
          : null
        : phase
          ? phase.kind === "due" && fromPeriodicHost
            ? "periodic"
            : phase.kind
          : null;
  const startLabel = isStartDragging
    ? startDrag.step > 0
      ? isRelativeLeeway
        ? `+${formatFreezeStepShort(startDrag.step)}`
        : formatFreezeStepShort(startDrag.step)
      : isPeriodicHost
        ? "cycle"
        : ""
    : isPeriodicHost
      ? ownTplLeeway
        ? ownTplLeeway === "none" || ownTplLeeway === "0d"
          ? ownTplLeeway
          : `+${ownTplLeeway}`
        : "cycle"
      : isTemplateTask
        ? ownTplLeeway
          ? ownTplLeeway === "none" || ownTplLeeway === "cycle" || ownTplLeeway === "0d"
            ? ownTplLeeway
            : `+${ownTplLeeway}`
          : hostTplLeeway
            ? formatLeewaySpecShort(hostTplLeeway)
            : ""
        : (phase?.label ?? "");
  const showStartFill = isStartDragging
    ? startDrag.step > 0
    : isRelativeLeeway
      ? Boolean(ownTplLeeway && ownTplLeeway !== "none")
      : phase !== null;

  const displayImp = impDrag !== null ? impDrag.value : item.importance;
  const impFillPct = displayImp !== null ? Math.max(0, Math.min(100, (displayImp / 10) * 100)) : 0;

  const dragStartIso =
    isStartDragging && !isRelativeLeeway
      ? startDrag.step > 0
        ? stepToDateIso(startDrag.step)
        : null
      : undefined;
  const livePriority = state.computeNodePriority(
    item,
    undefined,
    (isStartDragging && !isRelativeLeeway) || impDrag !== null
      ? {
          importance: impDrag !== null ? impDrag.value : undefined,
          startDate: dragStartIso,
        }
      : undefined
  );

  const hasStartVal =
    isStartDragging && !isRelativeLeeway
      ? startDrag.step > 0
      : Boolean(!hidePhase && item.leewayUntil);
  const hasAnyScore = hasStartVal || displayImp !== null;
  const clampedScore = Math.max(0, Math.min(10, livePriority.score));
  const scalarFillPct = hasAnyScore ? Math.max(4, Math.round((clampedScore / 10) * 100)) : 0;
  const scoreTier = !hasAnyScore
    ? ""
    : clampedScore >= 7
      ? "tier-high"
      : clampedScore >= 4
        ? "tier-mid"
        : "tier-low";

  const startTooltip = isStartDragging
    ? isPeriodicHost
      ? startDrag.step > 0
        ? `Default spawn leeway: ${DURATION_STEPS[startDrag.step].label} per spawn`
        : "Release to reset to full cycle leeway"
      : isTemplateTask
        ? startDrag.step > 0
          ? `Template leeway: ${DURATION_STEPS[startDrag.step].label} per spawn`
          : "Release to inherit Periodic host leeway"
        : startDrag.step > 0
          ? `${DURATION_STEPS[startDrag.step].label} leeway (until ${stepToDateIso(startDrag.step)})`
          : "Release to clear leeway"
    : isPeriodicGroup
      ? "Periodic schedule group — spawns its template children (set group default leeway in Properties)"
      : isPeriodicHost
        ? `Default spawn leeway: ${formatLeewaySpecHuman(ownTplLeeway)} (click or drag to set; left edge resets to full cycle)`
      : isTemplateTask
        ? ownTplLeeway
          ? `Template leeway: ${formatLeewaySpecHuman(ownTplLeeway)} (click or drag to set; left edge inherits host)`
          : `Inherits host leeway: ${formatLeewaySpecHuman(hostTplLeeway)} (click or drag to override)`
        : canDragStart
          ? phase
            ? `${phase.tooltip} (click or drag to set leeway; left edge clears)`
            : "Click or drag to set leeway (1d – 1y; left edge clears)"
          : (phase?.tooltip ?? "No leeway or periodic schedule");

  const impTooltip =
    displayImp !== null
      ? `Importance: ${formatImportance(displayImp)} (click or drag to set; left edge clears)`
      : "Click or drag to set importance (0.10 – 10.0)";

  const scrubPillLeft = startDrag
    ? Math.max(66, Math.min(window.innerWidth - 66, startDrag.clientX))
    : 0;
  const scrubDateIso = startDrag && startDrag.step > 0 ? stepToDateIso(startDrag.step) : "";

  if (isPeriodicGroup) {
    return (
      <div
        className="row-priority-col"
        title="Periodic schedule group — spawns its template children (set group defaults in Properties)"
        onClick={(e) => {
          e.stopPropagation();
          if (!linking) treeActions.selectSingle(state, item.id);
        }}
      />
    );
  }

  return (
    <div
      className={[
        "row-priority-col",
        hasAnyScore ? "has-value" : "",
        scoreTier,
        !isStartDragging && phase?.kind === "periodic" ? "is-periodic" : "",
        !isStartDragging && phase?.ripened ? "is-ripened" : "",
        !isStartDragging && phase?.overflow ? "is-overflow" : "",
        isStartDragging || impDrag !== null ? "is-dragging" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      title={hasAnyScore ? livePriority.tooltip : "Hover to set Leeway & Importance"}
      onClick={(e) => e.stopPropagation()}
    >
      {/* At-rest scalar Priority bar (matches separate Start & Importance columns) */}
      <div className="priority-scalar-view" aria-hidden={isStartDragging || impDrag !== null}>
        {hasAnyScore && (
          <>
            <div className="priority-scalar-fill" style={{ width: `${scalarFillPct}%` }} />
            <span className="priority-scalar-label">{livePriority.score.toFixed(1)}</span>
          </>
        )}
      </div>

      {/* Hover / drag stacked Start + Importance sliders + live score */}
      <div className="priority-hover-stack">
        <div className="priority-stack-tracks">
        {/* Top half: Start / Periodic tiered slider (1d – 1y) */}
        <div
          className={[
            "priority-track",
            "priority-track-start",
            canDragStart ? "draggable" : "",
            isStartDragging ? "dragging" : "",
            startKind ? `has-phase ${startKind}` : "",
            !isStartDragging && phase?.ripened ? "ripened" : "",
            !isStartDragging && phase?.overflow ? "overflow" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          title={startTooltip}
          onClick={(e) => {
            e.stopPropagation();
            if (!canDragStart && !linking) {
              treeActions.selectSingle(state, item.id);
            }
          }}
          onPointerDown={(e) => {
            if (!canDragStart || e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            const rect = e.currentTarget.getBoundingClientRect();
            setStartDrag({
              step: pixelToFreezeStep(e.currentTarget, e.clientX),
              clientX: e.clientX,
              topY: rect.top,
            });
          }}
          onPointerMove={(e) => {
            if (startDrag === null) return;
            const rect = e.currentTarget.getBoundingClientRect();
            setStartDrag({
              step: pixelToFreezeStep(e.currentTarget, e.clientX),
              clientX: e.clientX,
              topY: rect.top,
            });
          }}
          onPointerUp={(e) => {
            if (startDrag === null) return;
            const step = pixelToFreezeStep(e.currentTarget, e.clientX);
            setStartDrag(null);
            if (isPeriodicHost) {
              treeActions.setHostPeriodLeeway(
                state,
                item.id,
                step > 0 ? durationStepToLeewaySpec(step) : ""
              );
            } else if (isTemplateTask) {
              treeActions.setTemplateLeeway(
                state,
                item.id,
                step > 0 ? durationStepToLeewaySpec(step) : ""
              );
            } else {
              treeActions.setDueDate(state, item.id, step > 0 ? stepToDateIso(step) : "");
            }
          }}
          onPointerCancel={() => {
            if (startDrag !== null) setStartDrag(null);
          }}
        >
          {showStartFill && (
            <div className="priority-track-fill" style={{ width: `${startFillPct}%` }} />
          )}
          <span className="priority-track-watermark" aria-hidden="true">
            leeway
          </span>
          {startLabel && <span className="priority-track-val">{startLabel}</span>}
        </div>

        {/* Bottom half: Importance slider */}
        <div
          className={[
            "priority-track",
            "priority-track-imp",
            "draggable",
            displayImp !== null ? "has-value" : "",
            impDrag !== null ? "dragging" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          title={impTooltip}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => {
            if (linking || e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            const val = pixelToImportance(e.currentTarget, e.clientX);
            ownsImpPreviewRef.current = true;
            setImpDrag({ value: val });
            treeActions.setImportancePreview(state, { itemId: item.id, importance: val });
          }}
          onPointerMove={(e) => {
            if (impDrag === null) return;
            const val = pixelToImportance(e.currentTarget, e.clientX);
            setImpDrag({ value: val });
            treeActions.setImportancePreview(state, { itemId: item.id, importance: val });
          }}
          onPointerUp={(e) => {
            if (impDrag === null) return;
            const val = pixelToImportance(e.currentTarget, e.clientX);
            ownsImpPreviewRef.current = false;
            setImpDrag(null);
            treeActions.setImportancePreview(state, null);
            treeActions.setImportance(state, item.id, val);
          }}
          onPointerCancel={() => {
            if (impDrag !== null) {
              ownsImpPreviewRef.current = false;
              setImpDrag(null);
              treeActions.setImportancePreview(state, null);
            }
          }}
        >
          {displayImp !== null && (
            <div className="priority-track-fill" style={{ width: `${impFillPct}%` }} />
          )}
          <span className="priority-track-watermark" aria-hidden="true">
            imp
          </span>
          {displayImp !== null && (
            <span className="priority-track-val">{formatImportance(displayImp)}</span>
          )}
        </div>
      </div>

      {/* Right strip: Live combined Priority score */}
      <div
        className={`priority-stack-score ${scoreTier} ${hasAnyScore ? "has-value" : ""}`}
        title={hasAnyScore ? livePriority.tooltip : "Slide Leeway or Imp to score priority"}
      >
        {hasAnyScore ? livePriority.score.toFixed(1) : ""}
      </div>
      </div>

      {/* Floating target-date pill while scrubbing the Start slider */}
      {startDrag !== null &&
        createPortal(
          <div
            className={`priority-scrub-pill ${startDrag.step === 0 ? "is-clear" : ""}`}
            style={{ left: `${scrubPillLeft}px`, top: `${Math.max(32, startDrag.topY - 6)}px` }}
            role="status"
            aria-live="polite"
          >
            {startDrag.step > 0 ? (
              <>
                <span className="priority-scrub-delta">
                  {isRelativeLeeway
                    ? `+${formatFreezeStepShort(startDrag.step)}`
                    : formatFreezeStepShort(startDrag.step)}
                </span>
                <span className="priority-scrub-sep">·</span>
                <span className="priority-scrub-date">
                  {isRelativeLeeway ? "per spawn" : formatTargetDateShort(scrubDateIso)}
                </span>
              </>
            ) : (
              <span className="priority-scrub-clear">
                {isPeriodicHost
                  ? "Full cycle leeway"
                  : isTemplateTask
                    ? "Inherit host leeway"
                    : "Clear leeway"}
              </span>
            )}
          </div>,
          document.body
        )}
    </div>
  );
});

export const TomatoesCell: React.FC<{
  state: AppViewState;
  itemId: string;
  tomatoes: number;
  disabled?: boolean;
}> = observer(({ state, itemId, tomatoes, disabled = false }) => {
  if (disabled) {
    return <div className="row-tomatoes-col disabled" />;
  }

  const layout = computeTomatoGrid(tomatoes);
  const hours = (tomatoes * 0.5).toFixed(tomatoes % 2 === 0 ? 0 : 1);
  const tooltip =
    tomatoes > 0
      ? `${tomatoes} tomato${tomatoes === 1 ? "" : "es"} (${hours}h) — hover to adjust`
      : "No tomatoes logged — hover and click arrows to record 30-min increments";

  return (
    <div
      className={`row-tomatoes-col ${tomatoes > 0 ? "has-value" : ""}`}
      tabIndex={0}
      role="group"
      aria-label={`Tomatoes logged: ${tomatoes}`}
      title={tooltip}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (
          e.key === "ArrowRight" ||
          e.key === "+" ||
          e.key === "=" ||
          e.code === "Equal" ||
          e.code === "NumpadAdd"
        ) {
          e.preventDefault();
          e.stopPropagation();
          treeActions.stepTomatoes(state, itemId, 1);
        } else if (
          e.key === "ArrowLeft" ||
          e.key === "-" ||
          e.code === "Minus" ||
          e.code === "NumpadSubtract"
        ) {
          e.preventDefault();
          e.stopPropagation();
          treeActions.stepTomatoes(state, itemId, -1);
        }
      }}
    >
      <div className="tomato-display" aria-hidden="true">
        {tomatoes > 0 &&
          (layout.compact ? (
            <span className="tomato-compact">
              <TomatoIcon style={{ width: layout.size, height: layout.size }} />
              <span className="tomato-compact-count">×{tomatoes}</span>
            </span>
          ) : (
            <div
              className="tomato-grid"
              style={{
                gridTemplateColumns: `repeat(${layout.cols}, ${layout.size}px)`,
                gap: `${layout.gap}px`,
              }}
            >
              {Array.from({ length: tomatoes }, (_, idx) => (
                <TomatoIcon
                  key={idx}
                  className="tomato-grid-icon"
                  style={{ width: layout.size, height: layout.size }}
                />
              ))}
            </div>
          ))}
      </div>

      <div className="tomato-stepper">
        <button
          type="button"
          className="tomato-step-btn"
          disabled={tomatoes <= 0}
          aria-label="Decrease tomatoes"
          title="Remove one tomato (−30m)"
          onClick={(e) => {
            e.stopPropagation();
            treeActions.stepTomatoes(state, itemId, -1);
          }}
        >
          ‹
        </button>
        <span className="tomato-step-val">{tomatoes}</span>
        <button
          type="button"
          className="tomato-step-btn"
          disabled={tomatoes >= 999}
          aria-label="Increase tomatoes"
          title="Add one tomato (+30m)"
          onClick={(e) => {
            e.stopPropagation();
            treeActions.stepTomatoes(state, itemId, 1);
          }}
        >
          ›
        </button>
      </div>
    </div>
  );
});
