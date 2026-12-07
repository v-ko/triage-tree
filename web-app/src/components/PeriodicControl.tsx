import React from "react";
import type { TreeNodeViewState } from "../AppViewState";
import {
  computePeriodicSchedule,
  formatLeewaySpecHuman,
  formatPeriodDays,
  formatPeriodSummary,
  formatShortHumanDate,
  isoWeekday,
  normalizeLeewaySpec,
  parsePeriodDays,
  parsePeriodSpec,
  type PeriodSpec,
  resolvePeriodicLeeway,
  todayIso,
  WEEKDAY_LABELS,
} from "../model/TaskItem";

interface PeriodicControlProps {
  period: string;
  periodDays: string;
  periodAnchor: string;
  periodLeeway: string;
  createdAt: string;
  canSpawn: boolean;
  currentSpawnedNodes: TreeNodeViewState[];
  nextSpawnedNodes: TreeNodeViewState[];
  onCommit: (
    period: string,
    periodAnchor: string,
    periodDays: string,
    periodLeeway: string
  ) => void;
  onSpawnCurrent: () => void;
  onSpawnNext: () => void;
}

function describeExisting(nodes: TreeNodeViewState[]): string {
  const archived = nodes.filter((n) => n.isArchivedSelf).length;
  const base = `${nodes.length} ${nodes.length === 1 ? "item" : "items"}`;
  return archived > 0 ? `${base}, ${archived} archived` : base;
}

export const PeriodicControl: React.FC<PeriodicControlProps> = ({
  period,
  periodDays,
  periodAnchor,
  periodLeeway,
  createdAt,
  canSpawn,
  currentSpawnedNodes,
  nextSpawnedNodes,
  onCommit,
  onSpawnCurrent,
  onSpawnNext,
}) => {
  const today = todayIso();
  const createdDay = createdAt ? createdAt.slice(0, 10) : "";
  const effectiveAnchor =
    periodAnchor && /^\d{4}-\d{2}-\d{2}$/.test(periodAnchor)
      ? periodAnchor
      : /^\d{4}-\d{2}-\d{2}$/.test(createdDay)
        ? createdDay
        : today;
  const effectivePeriod = parsePeriodSpec(period) ? period : "1w";
  const parsed = parsePeriodSpec(effectivePeriod)!;

  const count = parsed.count;
  const unit: PeriodSpec["unit"] = parsed.unit;
  const selectedDays =
    unit === "w"
      ? (() => {
          const explicit = parsePeriodDays(periodDays);
          return explicit.length > 0 ? explicit : [isoWeekday(effectiveAnchor)];
        })()
      : [];

  const normLeeway = normalizeLeewaySpec(periodLeeway, false);
  const leewayMode: "cycle" | "none" | "custom" =
    normLeeway === "none" ? "none" : normLeeway ? "custom" : "cycle";
  const parsedCustomLeeway =
    leewayMode === "custom"
      ? normLeeway === "0d"
        ? { count: 0, unit: "d" as PeriodSpec["unit"] }
        : (parsePeriodSpec(normLeeway) ?? { count: 3, unit: "d" as PeriodSpec["unit"] })
      : { count: 3, unit: "d" as PeriodSpec["unit"] };

  const needsAnchor = !(unit === "d" && count === 1) && !(unit === "w" && count === 1);
  const sched = computePeriodicSchedule(effectivePeriod, periodDays, effectiveAnchor, today);
  const currentOcc = sched?.current ?? today;
  const nextOcc = sched?.next ?? today;
  const followingOcc = sched?.following ?? nextOcc;
  const currentResolvedLeeway = resolvePeriodicLeeway(currentOcc, nextOcc, normLeeway);
  const nextResolvedLeeway = resolvePeriodicLeeway(nextOcc, followingOcc, normLeeway);
  const hasCurrent = currentSpawnedNodes.length > 0;
  const hasNext = nextSpawnedNodes.length > 0;

  const commitInterval = (nextCount: number, nextUnit: PeriodSpec["unit"]) => {
    const safeCount = Math.max(1, Math.min(999, Math.round(nextCount) || 1));
    const nextSpec = `${safeCount}${nextUnit}`;
    const nextDays =
      nextUnit === "w"
        ? formatPeriodDays(selectedDays.length > 0 ? selectedDays : [isoWeekday(effectiveAnchor)])
        : "";
    onCommit(nextSpec, effectiveAnchor, nextDays, normLeeway);
  };

  const toggleWeekday = (iso: number) => {
    const has = selectedDays.includes(iso);
    const next = has
      ? selectedDays.length > 1
        ? selectedDays.filter((d) => d !== iso)
        : selectedDays
      : [...selectedDays, iso];
    onCommit(`${count}w`, effectiveAnchor, formatPeriodDays(next), normLeeway);
  };

  const commitLeeway = (nextLeeway: string) => {
    onCommit(effectivePeriod, effectiveAnchor, periodDays, normalizeLeewaySpec(nextLeeway, false));
  };

  const commitCustomLeeway = (nextCount: number, nextUnit: PeriodSpec["unit"]) => {
    const safeCount = Math.max(0, Math.min(999, Math.round(Number.isFinite(nextCount) ? nextCount : 0)));
    if (safeCount === 0) {
      commitLeeway("0d");
      return;
    }
    commitLeeway(`${safeCount}${nextUnit}`);
  };

  const handleTrigger = (
    occIso: string,
    existing: TreeNodeViewState[],
    run: () => void
  ) => {
    if (existing.length > 0) {
      const ok = window.confirm(
        `Delete existing ${occIso} occurrence (${describeExisting(existing)}) and respawn from template?`
      );
      if (!ok) return;
    }
    run();
  };

  return (
    <div>
      <span className="detail-label">Repeats</span>
      <div className="gcal-repeat-card">
        <div className="gcal-custom-panel">
          <div className="gcal-every-row">
            <span className="gcal-field-label">Repeat every</span>
            <input
              type="number"
              className="gcal-count-input"
              aria-label="Repeat interval count"
              min={1}
              max={999}
              value={count}
              onChange={(e) => commitInterval(Number(e.target.value), unit)}
            />
            <select
              className="gcal-unit-select"
              aria-label="Repeat interval unit"
              value={unit}
              onChange={(e) => commitInterval(count, e.target.value as PeriodSpec["unit"])}
            >
              <option value="d">{count === 1 ? "day" : "days"}</option>
              <option value="w">{count === 1 ? "week" : "weeks"}</option>
              <option value="m">{count === 1 ? "month" : "months"}</option>
              <option value="y">{count === 1 ? "year" : "years"}</option>
            </select>
          </div>

          {unit === "w" && (
            <div className="gcal-weekdays-block">
              <span className="gcal-field-label">Repeat on</span>
              <div className="gcal-weekday-row" role="group" aria-label="Repeat on days of week">
                {WEEKDAY_LABELS.map((wd) => {
                  const active = selectedDays.includes(wd.iso);
                  return (
                    <button
                      key={wd.iso}
                      type="button"
                      className={`gcal-weekday-btn ${active ? "active" : ""}`}
                      title={wd.full}
                      aria-pressed={active}
                      onClick={() => toggleWeekday(wd.iso)}
                    >
                      {wd.letter}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="gcal-every-row">
            <span className="gcal-field-label">Leeway</span>
            <select
              className="gcal-unit-select"
              aria-label="Spawned leeway mode"
              value={leewayMode}
              onChange={(e) => {
                const mode = e.target.value as "cycle" | "none" | "custom";
                if (mode === "cycle") commitLeeway("");
                else if (mode === "none") commitLeeway("none");
                else commitCustomLeeway(parsedCustomLeeway.count, parsedCustomLeeway.unit);
              }}
            >
              <option value="cycle">Full cycle</option>
              <option value="custom">Custom</option>
              <option value="none">None</option>
            </select>
            {leewayMode === "custom" && (
              <>
                <input
                  type="number"
                  className="gcal-count-input"
                  aria-label="Spawned leeway count"
                  min={0}
                  max={999}
                  value={parsedCustomLeeway.count}
                  onChange={(e) =>
                    commitCustomLeeway(Number(e.target.value), parsedCustomLeeway.unit)
                  }
                />
                <select
                  className="gcal-unit-select"
                  aria-label="Spawned leeway unit"
                  value={parsedCustomLeeway.unit}
                  onChange={(e) =>
                    commitCustomLeeway(
                      parsedCustomLeeway.count === 0 && e.target.value !== "d"
                        ? 1
                        : parsedCustomLeeway.count,
                      e.target.value as PeriodSpec["unit"]
                    )
                  }
                >
                  <option value="d">{parsedCustomLeeway.count === 1 ? "day" : "days"}</option>
                  <option value="w">{parsedCustomLeeway.count === 1 ? "week" : "weeks"}</option>
                  <option value="m">{parsedCustomLeeway.count === 1 ? "month" : "months"}</option>
                  <option value="y">{parsedCustomLeeway.count === 1 ? "year" : "years"}</option>
                </select>
              </>
            )}
          </div>
        </div>

        <div className="gcal-phase-row">
          {needsAnchor && (
            <label
              className="gcal-phase-label"
              title="Reference date that sets the cycle phase and earliest auto-spawn date"
            >
              <span className="gcal-field-label">Anchor</span>
              <div className="gcal-phase-date-wrap">
                <input
                  className="detail-freeze-date"
                  type="date"
                  value={effectiveAnchor}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!v) return;
                    const updatedDays =
                      unit === "w" && parsePeriodDays(periodDays).length <= 1
                        ? String(isoWeekday(v))
                        : periodDays;
                    onCommit(effectivePeriod, v, updatedDays, normLeeway);
                  }}
                />
                <span className="gcal-phase-human">
                  {formatShortHumanDate(effectiveAnchor)}
                </span>
              </div>
            </label>
          )}

          <div className="gcal-spawn-actions">
            <button
              type="button"
              className="detail-chip"
              disabled={!canSpawn}
              title={
                !canSpawn
                  ? "Save changes first to spawn"
                  : hasCurrent
                    ? `Already spawned for ${currentOcc} (${describeExisting(currentSpawnedNodes)}) — click to delete and recreate from template`
                    : currentResolvedLeeway.leewayUntil
                      ? `Spawn current occurrence (${currentOcc}, leeway until ${currentResolvedLeeway.leewayUntil}) into parent`
                      : `Spawn current occurrence (${currentOcc}, no leeway) into parent`
              }
              onClick={() => handleTrigger(currentOcc, currentSpawnedNodes, onSpawnCurrent)}
            >
              {hasCurrent ? "Respawn current" : "Spawn current"}
            </button>
            <button
              type="button"
              className="detail-chip"
              disabled={!canSpawn}
              title={
                !canSpawn
                  ? "Save changes first to spawn"
                  : hasNext
                    ? `Already spawned for ${nextOcc} (${describeExisting(nextSpawnedNodes)}) — click to delete and recreate from template`
                    : nextResolvedLeeway.leewayUntil
                      ? `Spawn next occurrence (${nextOcc}, leeway until ${nextResolvedLeeway.leewayUntil}) into parent`
                      : `Spawn next occurrence (${nextOcc}, no leeway) into parent`
              }
              onClick={() => handleTrigger(nextOcc, nextSpawnedNodes, onSpawnNext)}
            >
              {hasNext ? "Respawn next" : "Spawn next"}
            </button>
          </div>
        </div>

        <div className="gcal-repeat-summary">
          <span>
            {formatPeriodSummary(effectivePeriod, effectiveAnchor, periodDays)}
            {normLeeway ? ` · Leeway: ${formatLeewaySpecHuman(normLeeway)}` : ""}
          </span>
        </div>
      </div>
    </div>
  );
};
