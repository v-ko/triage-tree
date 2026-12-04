import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, PRIORITY_SKIP_PENALTY } from "../AppViewState";
import { treeActions } from "../actions/tree";
import {
  addDaysIso,
  horizonDays,
  horizonLabel,
  horizonSpanDays,
  PriorityHorizon,
  todayIso,
} from "../model/TaskItem";
import {
  daysBetweenIso,
  evaluatePrioritySurfaceScore,
  formatDeltaDaysCompact,
  formatFormulaTooltip,
  getPriorityFormula,
  type PriorityFormulaId,
} from "../model/priorityScore";

export interface Priority2DPopoverState {
  itemId: string;
  anchorRect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

interface Priority2DPopoverProps {
  state: AppViewState;
  popover: Priority2DPopoverState | null;
  onClose: () => void;
}

const PLOT_W = 248;
const PLOT_H = 156;
const PAD_L = 38;
const PAD_R = 14;
const PAD_T = 12;
const PAD_B = 30;
const SVG_W = PAD_L + PLOT_W + PAD_R;
const SVG_H = PAD_T + PLOT_H + PAD_B;
const POPOVER_W = 332;
const POPOVER_H = 388;

const COLOR_STOPS: readonly { t: number; rgb: readonly [number, number, number] }[] = [
  { t: 0.0, rgb: [241, 245, 249] }, // cool slate
  { t: 0.3, rgb: [254, 243, 199] }, // soft butter
  { t: 0.58, rgb: [254, 215, 170] }, // warm peach
  { t: 0.8, rgb: [251, 146, 60] }, // vivid orange
  { t: 1.0, rgb: [220, 68, 55] }, // warm coral-red
];

function scoreToRgb(score: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, score / 10));
  for (let i = 0; i < COLOR_STOPS.length - 1; i++) {
    const a = COLOR_STOPS[i];
    const b = COLOR_STOPS[i + 1];
    if (t <= b.t) {
      const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
      return [
        Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f),
        Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f),
        Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f),
      ];
    }
  }
  const last = COLOR_STOPS[COLOR_STOPS.length - 1].rgb;
  return [last[0], last[1], last[2]];
}

function getXTicks(horizon: PriorityHorizon): { days: number; label: string }[] {
  switch (horizon) {
    case "today":
      return [
        { days: 0, label: "Now" },
        { days: 1, label: "1d" },
        { days: 3, label: "3d" },
        { days: 7, label: "1w" },
      ];
    case "3d":
      return [
        { days: 0, label: "Now" },
        { days: 1, label: "1d" },
        { days: 2, label: "2d" },
        { days: 3, label: "3d" },
      ];
    case "1w":
      return [
        { days: 0, label: "Now" },
        { days: 2, label: "2d" },
        { days: 4, label: "4d" },
        { days: 7, label: "1w" },
      ];
    case "2w":
      return [
        { days: 0, label: "Now" },
        { days: 3, label: "3d" },
        { days: 7, label: "1w" },
        { days: 14, label: "2w" },
      ];
    case "1m":
      return [
        { days: 0, label: "Now" },
        { days: 7, label: "1w" },
        { days: 14, label: "2w" },
        { days: 30, label: "1m" },
      ];
    case "3m":
      return [
        { days: 0, label: "Now" },
        { days: 30, label: "1m" },
        { days: 60, label: "2m" },
        { days: 90, label: "3m" },
      ];
    case "1y":
      return [
        { days: 0, label: "Now" },
        { days: 90, label: "3m" },
        { days: 180, label: "6m" },
        { days: 365, label: "1y" },
      ];
  }
}

/**
 * Trace an iso-score polyline across X = [0..spanDays] by binary-searching
 * importance I in [0..10] where `evaluatePrioritySurfaceScore(formula, I, d, span) == target`.
 */
function traceIsoContour(
  formulaId: PriorityFormulaId,
  targetScore: number,
  spanDays: number
): { x: number; y: number }[] {
  const samples = 28;
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i <= samples; i++) {
    const fracX = i / samples;
    const days = fracX * spanDays;
    const loScore = evaluatePrioritySurfaceScore(formulaId, 0, days, spanDays);
    const hiScore = evaluatePrioritySurfaceScore(formulaId, 10, days, spanDays);
    if (targetScore < loScore - 0.05 || targetScore > hiScore + 0.05) {
      continue;
    }
    let lo = 0;
    let hi = 10;
    for (let it = 0; it < 12; it++) {
      const mid = (lo + hi) * 0.5;
      if (evaluatePrioritySurfaceScore(formulaId, mid, days, spanDays) < targetScore) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const imp = (lo + hi) * 0.5;
    pts.push({
      x: PAD_L + fracX * PLOT_W,
      y: PAD_T + (1 - imp / 10) * PLOT_H,
    });
  }
  return pts;
}

interface DragCoords {
  importance: number;
  /** Days from today (`null` = unscheduled / Now). */
  days: number | null;
  untilIso: string;
}

export const Priority2DPopover: React.FC<Priority2DPopoverProps> = observer(
  ({ state, popover, onClose }) => {
    const popRef = useRef<HTMLDivElement>(null);
    const plotRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [drag, setDrag] = useState<DragCoords | null>(null);
    const draggingRef = useRef(false);
    draggingRef.current = drag !== null;

    const item = popover ? state.getTreeNode(popover.itemId) : null;
    const formulaId = state.priorityFormula;
    const formula = getPriorityFormula(formulaId);
    const horizon = state.priorityHorizon;
    const hDays = horizonDays(horizon);
    const spanDays = horizonSpanDays(horizon);
    const hLabel = horizonLabel(horizon);
    const today = todayIso();

    useEffect(() => {
      setDrag(null);
    }, [popover?.itemId]);

    useEffect(() => {
      if (!popover) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") onClose();
      };
      const onDown = (e: MouseEvent) => {
        if (draggingRef.current) return;
        const target = e.target as HTMLElement | null;
        if (popRef.current && target && popRef.current.contains(target)) return;
        if (target?.closest?.('.row-priority-col[role="button"]')) return;
        onClose();
      };
      const onScroll = () => {
        if (!draggingRef.current) onClose();
      };
      const pane = document.getElementById("treePane");
      window.addEventListener("keydown", onKey);
      window.addEventListener("mousedown", onDown, true);
      pane?.addEventListener("scroll", onScroll, { passive: true });
      return () => {
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("mousedown", onDown, true);
        pane?.removeEventListener("scroll", onScroll);
      };
    }, [popover, onClose]);

    // Paint smooth 2D priority heatmap onto the canvas whenever formula or horizon changes
    useEffect(() => {
      if (!popover || !canvasRef.current) return;
      const canvas = canvasRef.current;
      const cols = 64;
      const rows = 44;
      canvas.width = cols;
      canvas.height = rows;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const img = ctx.createImageData(cols, rows);
      const data = img.data;
      for (let r = 0; r < rows; r++) {
        const imp = (1 - r / (rows - 1)) * 10;
        for (let c = 0; c < cols; c++) {
          const days = (c / (cols - 1)) * spanDays;
          const score = evaluatePrioritySurfaceScore(formulaId, imp, days, spanDays);
          const [red, green, blue] = scoreToRgb(score);
          const idx = (r * cols + c) * 4;
          data[idx] = red;
          data[idx + 1] = green;
          data[idx + 2] = blue;
          data[idx + 3] = 220;
        }
      }
      ctx.putImageData(img, 0, 0);
    }, [popover, formulaId, spanDays]);

    const contours = useMemo(() => {
      const levels = [3, 5, 7, 9];
      return levels
        .map((level) => ({
          level,
          pts: traceIsoContour(formulaId, level, spanDays),
        }))
        .filter((c) => c.pts.length >= 2);
    }, [formulaId, spanDays]);

    const thresholdContour = useMemo(() => {
      if (state.priorityMinScore <= 0) return [];
      return traceIsoContour(formulaId, state.priorityMinScore, spanDays);
    }, [formulaId, spanDays, state.priorityMinScore]);

    if (!popover || !item) return null;

    const closed = item.isDone || item.isRejected;
    const canEditStart = !closed && !item.isPeriodicSelf;
    const currentStartIso = item.isPeriodicSelf ? item.effectiveNextDue : item.frozenUntil;
    const currentDays = currentStartIso ? daysBetweenIso(today, currentStartIso) : null;

    const effImportance = drag !== null ? drag.importance : item.importance;
    const effStartIso = drag !== null ? (canEditStart ? drag.untilIso : currentStartIso) : currentStartIso;
    const effDays = drag !== null ? (canEditStart ? drag.days : currentDays) : currentDays;

    const livePriority = state.computeNodePriority(item, today, {
      importance: effImportance,
      startDate: effStartIso || null,
    });

    // Plot point coordinates (clamped to [0, spanDays] with overflow/overdue indicators)
    const rawDays = effDays ?? 0;
    const isOverdue = effDays !== null && effDays < 0;
    const isOverflow = effDays !== null && effDays > spanDays;
    const clampedDays = Math.max(0, Math.min(spanDays, rawDays));
    const pointX = PAD_L + (clampedDays / Math.max(1, spanDays)) * PLOT_W;
    const pointY = PAD_T + (1 - Math.max(0, Math.min(10, effImportance)) / 10) * PLOT_H;

    const xTicks = getXTicks(horizon);
    const yTicks = [0, 2.5, 5, 7.5, 10];

    const clientToCoords = (clientX: number, clientY: number): DragCoords => {
      const el = plotRef.current;
      if (!el) {
        return { importance: item.importance, days: currentDays, untilIso: currentStartIso };
      }
      const rect = el.getBoundingClientRect();
      const relX = clientX - rect.left;
      const relY = clientY - rect.top;
      const fracY = Math.max(0, Math.min(1, 1 - relY / Math.max(1, rect.height)));
      const imp = relY >= rect.height - 4 ? 0 : Math.round(fracY * 100) / 10;

      if (!canEditStart) {
        return {
          importance: imp,
          days: currentDays,
          untilIso: currentStartIso,
        };
      }
      if (relX <= 5) {
        return {
          importance: imp,
          days: null,
          untilIso: "",
        };
      }
      const fracX = Math.max(0, Math.min(1, relX / Math.max(1, rect.width)));
      const days = Math.max(1, Math.round(fracX * spanDays));
      return {
        importance: imp,
        days,
        untilIso: addDaysIso(days, today),
      };
    };

    // Position popover cleanly near the Priority cell without clipping viewport
    const { anchorRect } = popover;
    let left = anchorRect.right - POPOVER_W;
    let top = anchorRect.bottom + 6;
    if (left < 10) left = 10;
    if (left + POPOVER_W > window.innerWidth - 10) {
      left = Math.max(10, window.innerWidth - POPOVER_W - 10);
    }
    if (top + POPOVER_H > window.innerHeight - 10) {
      top = Math.max(10, anchorRect.top - POPOVER_H - 6);
    }

    const startValueText = (() => {
      if (!effStartIso) return "Now (unset)";
      if (effDays === null) return effStartIso;
      if (effDays < 0) return `${effDays}d (${effStartIso})`;
      if (effDays === 0) return `Today (${effStartIso})`;
      return `+${formatDeltaDaysCompact(effDays)} (${effStartIso})`;
    })();

    const xBadgeText = (() => {
      if (effDays === null) return "Now";
      if (effDays < 0) return `${effDays}d`;
      if (effDays === 0) return "0d";
      return `+${formatDeltaDaysCompact(effDays)}`;
    })();

    return createPortal(
      <div
        ref={popRef}
        className="priority-2d-popover"
        role="dialog"
        aria-label={`2D Priority slider for ${item.title || "item"}`}
        style={{ left: `${left}px`, top: `${top}px`, width: `${POPOVER_W}px` }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="priority-2d-header">
          <div className="priority-2d-title-wrap">
            <span className="priority-2d-title" title={item.title || "Untitled"}>
              {item.title || "Untitled"}
            </span>
            <span
              className="priority-2d-formula-pill"
              title={formatFormulaTooltip(formula)}
            >
              {formula.letter} · {formula.shortName}
            </span>
          </div>
          <button
            type="button"
            className="panel-close-btn"
            aria-label="Close 2D Priority diagram"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {/* Interactive Rectangular 2D Diagram */}
        <div className="priority-2d-diagram-wrap">
          <canvas
            ref={canvasRef}
            className="priority-2d-heatmap"
            style={{
              left: `${PAD_L}px`,
              top: `${PAD_T}px`,
              width: `${PLOT_W}px`,
              height: `${PLOT_H}px`,
            }}
          />

          <svg
            className="priority-2d-svg"
            width={SVG_W}
            height={SVG_H}
            viewBox={`0 0 ${SVG_W} ${SVG_H}`}
            aria-hidden="true"
          >
            {/* Plot border */}
            <rect
              x={PAD_L}
              y={PAD_T}
              width={PLOT_W}
              height={PLOT_H}
              fill="none"
              stroke="rgba(15, 23, 42, 0.22)"
              strokeWidth={1}
            />

            {/* Gridlines */}
            {yTicks.map((val) => {
              const y = PAD_T + (1 - val / 10) * PLOT_H;
              const major = val === 0 || val === 5 || val === 10;
              return (
                <g key={`y-${val}`}>
                  {val > 0 && val < 10 && (
                    <line
                      x1={PAD_L}
                      y1={y}
                      x2={PAD_L + PLOT_W}
                      y2={y}
                      stroke={major ? "rgba(15, 23, 42, 0.14)" : "rgba(15, 23, 42, 0.07)"}
                      strokeDasharray={major ? "none" : "2 2"}
                    />
                  )}
                  {major && (
                    <text
                      x={PAD_L - 6}
                      y={y + 3}
                      textAnchor="end"
                      className="priority-2d-tick"
                    >
                      {val}
                    </text>
                  )}
                </g>
              );
            })}

            {xTicks.map((tick) => {
              const x = PAD_L + (tick.days / Math.max(1, spanDays)) * PLOT_W;
              return (
                <g key={`x-${tick.days}`}>
                  {tick.days > 0 && tick.days < spanDays && (
                    <line
                      x1={x}
                      y1={PAD_T}
                      x2={x}
                      y2={PAD_T + PLOT_H}
                      stroke="rgba(15, 23, 42, 0.11)"
                      strokeDasharray="2 2"
                    />
                  )}
                  <line
                    x1={x}
                    y1={PAD_T + PLOT_H}
                    x2={x}
                    y2={PAD_T + PLOT_H + 3}
                    stroke="rgba(15, 23, 42, 0.3)"
                  />
                  <text
                    x={x}
                    y={PAD_T + PLOT_H + 13}
                    textAnchor={
                      tick.days === 0 ? "start" : tick.days === spanDays ? "end" : "middle"
                    }
                    className="priority-2d-tick"
                  >
                    {tick.label}
                  </text>
                </g>
              );
            })}

            {/* Today Horizon marker when Horizon is Today (0d) */}
            {hDays === 0 && (
              <g>
                <line
                  x1={PAD_L + 1}
                  y1={PAD_T}
                  x2={PAD_L + 1}
                  y2={PAD_T + PLOT_H}
                  stroke="#b45309"
                  strokeWidth={1.5}
                  strokeDasharray="3 2"
                />
                <text
                  x={PAD_L + 5}
                  y={PAD_T + 10}
                  className="priority-2d-horizon-note"
                >
                  Horizon: Today
                </text>
              </g>
            )}

            {/* Iso-priority contour curves */}
            {contours.map(({ level, pts }) => {
              const d = pts
                .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                .join(" ");
              const labelPt = pts[Math.min(pts.length - 1, Math.floor(pts.length * 0.72))];
              return (
                <g key={`iso-${level}`}>
                  <path
                    d={d}
                    fill="none"
                    stroke="rgba(15, 23, 42, 0.22)"
                    strokeWidth={1}
                  />
                  {labelPt && (
                    <text
                      x={labelPt.x}
                      y={labelPt.y - 2.5}
                      textAnchor="middle"
                      className="priority-2d-contour-label"
                    >
                      {level}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Optional Priority Queue Threshold curve */}
            {thresholdContour.length >= 2 && (
              <path
                d={thresholdContour
                  .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                  .join(" ")}
                fill="none"
                stroke="#7c3aed"
                strokeWidth={1.6}
                strokeDasharray="4 2.5"
              />
            )}

            {/* Axis titles */}
            <text
              x={11}
              y={PAD_T + PLOT_H / 2}
              textAnchor="middle"
              transform={`rotate(-90 11 ${PAD_T + PLOT_H / 2})`}
              className="priority-2d-axis-label"
            >
              Importance
            </text>
            <text
              x={PAD_L + PLOT_W / 2}
              y={SVG_H - 3}
              textAnchor="middle"
              className="priority-2d-axis-label"
            >
              Start (Horizon: {hLabel})
            </text>

            {/* Crosshair lines */}
            <line
              x1={PAD_L}
              y1={pointY}
              x2={PAD_L + PLOT_W}
              y2={pointY}
              stroke="rgba(15, 23, 42, 0.52)"
              strokeWidth={1}
              strokeDasharray="3 2"
            />
            <line
              x1={pointX}
              y1={PAD_T}
              x2={pointX}
              y2={PAD_T + PLOT_H}
              stroke="rgba(15, 23, 42, 0.52)"
              strokeWidth={1}
              strokeDasharray="3 2"
            />

            {/* Live axis coordinate callout pills */}
            <g transform={`translate(${PAD_L - 3}, ${pointY})`}>
              <rect
                x={-26}
                y={-7.5}
                width={25}
                height={15}
                rx={3}
                fill="#1e293b"
              />
              <text
                x={-13.5}
                y={3}
                textAnchor="middle"
                className="priority-2d-coord-pill"
              >
                {effImportance.toFixed(1)}
              </text>
            </g>
            <g
              transform={`translate(${Math.max(PAD_L + 16, Math.min(PAD_L + PLOT_W - 16, pointX))}, ${PAD_T + PLOT_H + 2})`}
            >
              <rect
                x={-17}
                y={0}
                width={34}
                height={14}
                rx={3}
                fill="#1e293b"
              />
              <text
                x={0}
                y={10}
                textAnchor="middle"
                className="priority-2d-coord-pill"
              >
                {xBadgeText}
              </text>
            </g>

            {/* Draggable Handle */}
            <circle
              cx={pointX}
              cy={pointY}
              r={drag !== null ? 7.5 : 6.5}
              fill="#ffffff"
              stroke={isOverflow ? "#b45309" : isOverdue ? "#dc2626" : "#0f172a"}
              strokeWidth={2.4}
            />
            <circle
              cx={pointX}
              cy={pointY}
              r={2.5}
              fill={isOverflow ? "#b45309" : isOverdue ? "#dc2626" : "#ea580c"}
            />
          </svg>

          {/* Interactive hit layer exactly covering the rectangular plot */}
          <div
            ref={plotRef}
            className={`priority-2d-hit ${canEditStart ? "mode-2d" : "mode-y-only"} ${
              drag !== null ? "dragging" : ""
            }`}
            style={{
              left: `${PAD_L}px`,
              top: `${PAD_T}px`,
              width: `${PLOT_W}px`,
              height: `${PLOT_H}px`,
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag(clientToCoords(e.clientX, e.clientY));
            }}
            onPointerMove={(e) => {
              if (drag === null) return;
              setDrag(clientToCoords(e.clientX, e.clientY));
            }}
            onPointerUp={(e) => {
              if (drag === null) return;
              const finalCoords = clientToCoords(e.clientX, e.clientY);
              setDrag(null);
              treeActions.setPriority2d(
                state,
                item.id,
                finalCoords.importance,
                canEditStart ? finalCoords.untilIso : undefined
              );
            }}
            onPointerCancel={() => {
              if (drag !== null) setDrag(null);
            }}
          />
        </div>

        {/* Color scale legend */}
        <div className="priority-2d-legend">
          <span className="priority-2d-legend-label">0</span>
          <div className="priority-2d-legend-bar" title="Priority score color scale (0 low → 10 high)" />
          <span className="priority-2d-legend-label">10</span>
          <span className="priority-2d-legend-caption">
            Priority ({formula.letter})
          </span>
          {state.priorityMinScore > 0 && (
            <span
              className="priority-2d-legend-threshold"
              title={`Priority Queue threshold: ≥ ${state.priorityMinScore.toFixed(1)}`}
            >
              - - ≥{state.priorityMinScore.toFixed(1)}
            </span>
          )}
        </div>

        {/* Live values readout */}
        <div className="priority-2d-vals">
          <div className="priority-2d-val-card primary" title={livePriority.tooltip}>
            <span className="priority-2d-val-key">Priority</span>
            <span className="priority-2d-val-num">{livePriority.score.toFixed(1)}</span>
            <span className="priority-2d-val-sub">{livePriority.repr}</span>
          </div>
          <div className="priority-2d-val-card">
            <span className="priority-2d-val-key">Importance</span>
            <span className="priority-2d-val-num">{effImportance.toFixed(1)}</span>
            <span className="priority-2d-val-sub">
              {state.getPrioritySkipCount(item.id) > 0
                ? `−${(state.getPrioritySkipCount(item.id) * PRIORITY_SKIP_PENALTY).toFixed(1)} skip`
                : "of 10.0"}
            </span>
          </div>
          <div className="priority-2d-val-card">
            <span className="priority-2d-val-key">Start</span>
            <span className="priority-2d-val-num">
              {effDays === null ? "Now" : formatDeltaDaysCompact(effDays)}
            </span>
            <span className="priority-2d-val-sub" title={startValueText}>
              {item.isPeriodicSelf
                ? `Periodic (${item.periodSpec})`
                : effStartIso || "Unscheduled"}
            </span>
          </div>
        </div>

        {/* Notices / Quick actions */}
        {!canEditStart && (
          <div className="priority-2d-mode-note">
            {item.isPeriodicSelf
              ? "Periodic schedule controls Start — drag vertically to adjust Importance."
              : "Closed item — drag vertically to adjust Importance."}
          </div>
        )}
        {isOverflow && (
          <div className="priority-2d-mode-note warn">
            Start date ({effStartIso}) is beyond the {hLabel} horizon — clamped to right edge.
          </div>
        )}

        <div className="priority-2d-footer">
          <button
            type="button"
            className="priority-2d-action-btn"
            disabled={!canEditStart || !effStartIso}
            onClick={() => treeActions.setPriority2d(state, item.id, effImportance, "")}
          >
            Start: Now
          </button>
          <button
            type="button"
            className="priority-2d-action-btn"
            disabled={effImportance <= 0}
            onClick={() =>
              treeActions.setPriority2d(
                state,
                item.id,
                0,
                canEditStart ? effStartIso : undefined
              )
            }
          >
            Imp: 0
          </button>
          <span className="priority-2d-footer-hint">Drag · Esc</span>
        </div>
      </div>,
      document.body
    );
  }
);
