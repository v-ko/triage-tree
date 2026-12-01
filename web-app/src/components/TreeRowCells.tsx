import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, VisibleTreeRow } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { computePeriodPhase, DURATION_STEPS, stepToDateIso } from "../model/TaskItem";

function pixelToImportance(el: HTMLElement, clientX: number): number {
  const rect = el.getBoundingClientRect();
  const dx = clientX - rect.left;
  if (dx <= 3) return 0;
  const frac = Math.min(1, Math.max(0, dx / Math.max(1, rect.width)));
  return Math.round(frac * 100) / 10;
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
  const { item, effFrozen, derivedFrozenUntil, derivedFrozenSince } = row;
  const isProject = item.nodeKind === "project";
  const closed = item.isDone || item.isRejected;
  const canDragFreeze = !linking && !isProject && !closed && !item.isPeriodicSelf;
  const ownPhase = closed ? null : item.getPeriodPhase(state.phaseScale);
  const phase =
    ownPhase ??
    (!closed && effFrozen && derivedFrozenUntil !== undefined
      ? computePeriodPhase(
          {
            status: "",
            frozen: true,
            frozenUntil: derivedFrozenUntil ?? null,
            frozenSince: derivedFrozenSince ?? null,
            period: null,
            periodDays: null,
            nextDue: null,
            lastDone: null,
          },
          state.phaseScale
        )
      : null);

  const isDragging = dragStep !== null;
  const maxIdx = DURATION_STEPS.length - 1;
  const fillPct = isDragging
    ? dragStep > 0
      ? Math.max(4, Math.round((dragStep / maxIdx) * 100))
      : 0
    : phase === null
      ? 0
      : phase.fill === null
        ? 100
        : phase.fill > 0
          ? Math.max(4, Math.round(phase.fill * 100))
          : 0;

  const displayKind = isDragging ? (dragStep > 0 ? "frozen" : null) : (phase?.kind ?? null);
  const displayLabel = isDragging
    ? formatFreezeStepShort(dragStep)
    : (phase?.label ?? "");
  const showFill = isDragging ? dragStep > 0 : phase !== null;

  const tooltip = isDragging
    ? dragStep > 0
      ? `Freeze for ${DURATION_STEPS[dragStep].label} (until ${stepToDateIso(dragStep)})`
      : "Release to unfreeze"
    : canDragFreeze
      ? phase
        ? `${phase.tooltip} (click or drag to set freeze; left edge clears)`
        : "Click or drag to freeze (1d – 1y; left edge clears)"
      : (phase?.tooltip ?? "No active or frozen period");

  return (
    <div
      className={[
        "row-phase-col",
        canDragFreeze ? "draggable-freeze" : "",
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
        if (!canDragFreeze && !linking) treeActions.selectSingle(state, item.id, true);
      }}
      onPointerDown={(e) => {
        if (!canDragFreeze || e.button !== 0) return;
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
        treeActions.setFreezeState(state, item.id, step > 0, stepToDateIso(step));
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
  importance: number;
  disabled?: boolean;
}> = observer(({ state, itemId, importance, disabled = false }) => {
  const [dragValue, setDragValue] = useState<number | null>(null);
  const displayVal = dragValue !== null ? dragValue : importance;
  const fillPct = Math.max(0, Math.min(100, (displayVal / 10) * 100));

  if (disabled) {
    return <div className="row-importance-col" />;
  }

  return (
    <div
      className={`row-importance-col ${displayVal > 0 ? "has-value" : ""} ${
        dragValue !== null ? "dragging" : ""
      }`}
      title={
        displayVal > 0
          ? `Importance: ${displayVal.toFixed(1)} / 10.0 (click or drag to set; left edge clears)`
          : "Click or drag to set importance (0.0 – 10.0)"
      }
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragValue(pixelToImportance(e.currentTarget, e.clientX));
      }}
      onPointerMove={(e) => {
        if (dragValue === null) return;
        setDragValue(pixelToImportance(e.currentTarget, e.clientX));
      }}
      onPointerUp={(e) => {
        if (dragValue === null) return;
        const val = pixelToImportance(e.currentTarget, e.clientX);
        setDragValue(null);
        treeActions.setImportance(state, itemId, val);
      }}
      onPointerCancel={() => {
        if (dragValue !== null) setDragValue(null);
      }}
    >
      {displayVal > 0 && (
        <>
          <div className="imp-fill" style={{ width: `${fillPct}%` }} />
          <span className="imp-label">{displayVal.toFixed(1)}</span>
        </>
      )}
    </div>
  );
});
