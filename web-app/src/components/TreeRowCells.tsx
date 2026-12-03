import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, VisibleTreeRow } from "../AppViewState";
import { treeActions } from "../actions/tree";
import {
  computeTomatoGrid,
  DURATION_STEPS,
  stepToDateIso,
} from "../model/TaskItem";
import { TomatoIcon } from "./Icons";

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
  const { item } = row;
  const closed = item.isDone || item.isRejected;
  const canDragDue = !linking && !closed && !item.isPeriodicSelf;
  const hidePhase = item.isRejected || (item.isDone && !item.isPeriodicSelf);
  const phase = hidePhase ? null : item.getPeriodPhase(state.phaseScale);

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

  const displayKind = isDragging ? (dragStep > 0 ? "due" : null) : (phase?.kind ?? null);
  const displayLabel = isDragging
    ? formatFreezeStepShort(dragStep)
    : (phase?.label ?? "");
  const showFill = isDragging ? dragStep > 0 : phase !== null;

  const tooltip = isDragging
    ? dragStep > 0
      ? `Starts in ${DURATION_STEPS[dragStep].label} (${stepToDateIso(dragStep)})`
      : "Release to clear start date"
    : canDragDue
      ? phase
        ? `${phase.tooltip} (click or drag to set start date; left edge clears)`
        : "Click or drag to set start date (1d – 1y; left edge clears)"
      : (phase?.tooltip ?? "No start date or periodic schedule");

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
          treeActions.selectSingle(state, item.id, Boolean(state.detailId));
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
        treeActions.setDueDate(state, item.id, step > 0 ? stepToDateIso(step) : "");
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
        if (e.key === "ArrowRight" || e.key === "+" || e.key === "=") {
          e.preventDefault();
          e.stopPropagation();
          treeActions.stepTomatoes(state, itemId, 1);
        } else if (e.key === "ArrowLeft" || e.key === "-") {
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
