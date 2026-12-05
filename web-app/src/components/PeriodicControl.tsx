import React from "react";
import {
  formatPeriodDays,
  formatPeriodSummary,
  formatShortHumanDate,
  isoWeekday,
  nextPeriodicDueDate,
  parsePeriodDays,
  parsePeriodSpec,
  type PeriodSpec,
  previousPeriodicDueDate,
  todayIso,
  WEEKDAY_LABELS,
} from "../model/TaskItem";

interface PeriodicControlProps {
  period: string;
  periodDays: string;
  nextDue: string;
  templateChildCount: number;
  canSpawn: boolean;
  onCommit: (period: string, nextDue: string, periodDays: string) => void;
  onSpawnPrevious: () => void;
  onSpawnNext: () => void;
}

export const PeriodicControl: React.FC<PeriodicControlProps> = ({
  period,
  periodDays,
  nextDue,
  templateChildCount,
  canSpawn,
  onCommit,
  onSpawnPrevious,
  onSpawnNext,
}) => {
  const anchor = nextDue && /^\d{4}-\d{2}-\d{2}$/.test(nextDue) ? nextDue : todayIso();
  const effectivePeriod = parsePeriodSpec(period) ? period : "1w";
  const parsed = parsePeriodSpec(effectivePeriod)!;

  const count = parsed.count;
  const unit: PeriodSpec["unit"] = parsed.unit;
  const selectedDays =
    unit === "w"
      ? (() => {
          const explicit = parsePeriodDays(periodDays);
          return explicit.length > 0 ? explicit : [isoWeekday(anchor)];
        })()
      : [];

  const commitInterval = (nextCount: number, nextUnit: PeriodSpec["unit"]) => {
    const safeCount = Math.max(1, Math.min(999, Math.round(nextCount) || 1));
    const nextSpec = `${safeCount}${nextUnit}`;
    const nextDays =
      nextUnit === "w"
        ? formatPeriodDays(selectedDays.length > 0 ? selectedDays : [isoWeekday(anchor)])
        : "";
    onCommit(nextSpec, nextDue || nextPeriodicDueDate(nextSpec, "", todayIso(), nextDays), nextDays);
  };

  const toggleWeekday = (iso: number) => {
    const has = selectedDays.includes(iso);
    const next = has
      ? selectedDays.length > 1
        ? selectedDays.filter((d) => d !== iso)
        : selectedDays
      : [...selectedDays, iso];
    const normDays = formatPeriodDays(next);
    const spec = `${count}w`;
    const dueMatches = nextDue && next.includes(isoWeekday(nextDue));
    const updatedDue = dueMatches ? nextDue : nextPeriodicDueDate(spec, "", todayIso(), normDays);
    onCommit(spec, updatedDue, normDays);
  };

  const prevOcc = previousPeriodicDueDate(effectivePeriod, anchor, periodDays);
  const spawnDesc =
    templateChildCount > 0
      ? `Copies ${templateChildCount} template ${templateChildCount === 1 ? "item" : "items"} into parent`
      : "Spawns 1 issue into parent";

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
        </div>

        <div className="gcal-phase-row">
          <label className="gcal-phase-label">
            <span className="gcal-field-label">Next spawn</span>
            <div className="gcal-phase-date-wrap">
              <input
                className="detail-freeze-date"
                type="date"
                value={nextDue}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v) return;
                  const updatedDays =
                    unit === "w" && parsePeriodDays(periodDays).length <= 1
                      ? String(isoWeekday(v))
                      : periodDays;
                  onCommit(effectivePeriod, v, updatedDays);
                }}
              />
              <span className="gcal-phase-human">
                {nextDue ? formatShortHumanDate(nextDue) : ""}
              </span>
            </div>
          </label>

          <div className="gcal-spawn-actions">
            <button
              type="button"
              className="detail-chip"
              disabled={!canSpawn}
              title={
                canSpawn
                  ? `Spawn previous occurrence (${prevOcc}) into parent without changing Next spawn`
                  : "Save changes first to spawn"
              }
              onClick={onSpawnPrevious}
            >
              Spawn previous
            </button>
            <button
              type="button"
              className="detail-chip active-green"
              disabled={!canSpawn}
              title={
                canSpawn
                  ? `Spawn next occurrence (${nextDue || todayIso()}) into parent and advance schedule`
                  : "Save changes first to spawn"
              }
              onClick={onSpawnNext}
            >
              Spawn next
            </button>
          </div>
        </div>

        <div className="gcal-repeat-summary">
          <span>{formatPeriodSummary(effectivePeriod, nextDue, periodDays)}</span>
          <span className="gcal-last-done">{spawnDesc}</span>
        </div>
      </div>
    </div>
  );
};
