import React, { useEffect, useState } from "react";
import {
  formatPeriodDays,
  formatPeriodSummary,
  formatShortHumanDate,
  isoWeekday,
  nextPeriodicDueDate,
  parsePeriodDays,
  parsePeriodSpec,
  type PeriodHistoryEntry,
  type PeriodSpec,
  todayIso,
  upcomingPeriodicDueDate,
  WEEKDAY_LABELS,
} from "../model/TaskItem";

interface PeriodicControlProps {
  period: string;
  periodDays: string;
  nextDue: string;
  lastDone: string;
  isDue: boolean;
  isDone: boolean;
  periodHistory: readonly PeriodHistoryEntry[];
  onCommit: (period: string, nextDue: string, periodDays: string) => void;
  onToggleDone: () => void;
}

type PresetKey = "none" | "daily" | "weekly" | "biweekly" | "monthly" | "yearly" | "custom";

function detectPreset(period: string, periodDays: string, anchorDate: string): PresetKey {
  const parsed = parsePeriodSpec(period);
  if (!parsed) return "none";
  const days = parsePeriodDays(periodDays);
  const anchorWd = isoWeekday(anchorDate);
  if (parsed.unit === "d" && parsed.count === 1) return "daily";
  if (parsed.unit === "w" && parsed.count === 1 && (days.length === 0 || (days.length === 1 && days[0] === anchorWd))) {
    return "weekly";
  }
  if (parsed.unit === "w" && parsed.count === 2 && (days.length === 0 || (days.length === 1 && days[0] === anchorWd))) {
    return "biweekly";
  }
  if (parsed.unit === "m" && parsed.count === 1) return "monthly";
  if (parsed.unit === "y" && parsed.count === 1) return "yearly";
  return "custom";
}

export const PeriodicControl: React.FC<PeriodicControlProps> = ({
  period,
  periodDays,
  nextDue,
  lastDone,
  isDue,
  isDone,
  periodHistory,
  onCommit,
  onToggleDone,
}) => {
  const anchor = nextDue && /^\d{4}-\d{2}-\d{2}$/.test(nextDue) ? nextDue : todayIso();
  const parsed = parsePeriodSpec(period);
  const enabled = Boolean(parsed);
  const preset = detectPreset(period, periodDays, anchor);

  const [customOpen, setCustomOpen] = useState(preset === "custom");

  useEffect(() => {
    setCustomOpen(preset === "custom");
  }, [preset === "custom", enabled]);

  const count = parsed?.count ?? 1;
  const unit: PeriodSpec["unit"] = parsed?.unit ?? "w";
  const selectedDays =
    unit === "w"
      ? (() => {
          const explicit = parsePeriodDays(periodDays);
          return explicit.length > 0 ? explicit : [isoWeekday(anchor)];
        })()
      : [];

  const anchorDateObj = new Date(anchor + "T00:00:00Z");
  const anchorWeekdayFull = WEEKDAY_LABELS[isoWeekday(anchor) - 1]?.full ?? "Monday";
  const anchorDayNum = Number.isNaN(anchorDateObj.getTime()) ? 1 : anchorDateObj.getUTCDate();
  const anchorMonthName = Number.isNaN(anchorDateObj.getTime())
    ? "Jan"
    : anchorDateObj.toLocaleString("en-US", { month: "long", timeZone: "UTC" });

  const handlePresetChange = (nextKey: PresetKey) => {
    if (nextKey === "none") {
      setCustomOpen(false);
      onCommit("", "", "");
      return;
    }
    if (nextKey === "custom") {
      setCustomOpen(true);
      if (!enabled) {
        const defDays = String(isoWeekday(todayIso()));
        onCommit("1w", nextPeriodicDueDate("1w", "", todayIso(), defDays), defDays);
      }
      return;
    }
    setCustomOpen(false);
    const today = todayIso();
    const keepDue = enabled && nextDue ? nextDue : "";
    if (nextKey === "daily") {
      onCommit("1d", keepDue || nextPeriodicDueDate("1d", "", today), "");
    } else if (nextKey === "weekly") {
      const wd = String(isoWeekday(keepDue || today));
      onCommit("1w", keepDue || nextPeriodicDueDate("1w", "", today, wd), wd);
    } else if (nextKey === "biweekly") {
      const wd = String(isoWeekday(keepDue || today));
      onCommit("2w", keepDue || nextPeriodicDueDate("2w", "", today, wd), wd);
    } else if (nextKey === "monthly") {
      onCommit("1m", keepDue || nextPeriodicDueDate("1m", "", today), "");
    } else if (nextKey === "yearly") {
      onCommit("1y", keepDue || nextPeriodicDueDate("1y", "", today), "");
    }
  };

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
        : selectedDays // keep at least one day selected (Google Calendar behavior)
      : [...selectedDays, iso];
    const normDays = formatPeriodDays(next);
    const spec = `${count}w`;
    // Keep nextDue if it already falls on one of the selected weekdays, else advance to next matching day
    const dueMatches = nextDue && next.includes(isoWeekday(nextDue));
    const updatedDue = dueMatches ? nextDue : nextPeriodicDueDate(spec, "", todayIso(), normDays);
    onCommit(spec, updatedDue, normDays);
  };

  return (
    <div>
      <span className="detail-label">Repeats</span>
      <div className="gcal-repeat-card">
        <div className="gcal-repeat-top">
          <select
            className="gcal-repeat-select"
            aria-label="Repeat cadence"
            value={customOpen ? "custom" : preset}
            onChange={(e) => handlePresetChange(e.target.value as PresetKey)}
          >
            <option value="none">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly on {anchorWeekdayFull}</option>
            <option value="biweekly">Every 2 weeks on {anchorWeekdayFull}</option>
            <option value="monthly">Monthly on day {anchorDayNum}</option>
            <option value="yearly">
              Annually on {anchorMonthName} {anchorDayNum}
            </option>
            <option value="custom">
              {preset === "custom" ? `Custom (${formatPeriodSummary(period, nextDue, periodDays)})` : "Custom…"}
            </option>
          </select>
          {enabled && !customOpen && (
            <button
              type="button"
              className="detail-chip"
              title="Customize interval and days"
              onClick={() => setCustomOpen(true)}
            >
              Custom
            </button>
          )}
        </div>

        {enabled && customOpen && (
          <div className="gcal-custom-panel">
            <div className="gcal-every-row">
              <span className="gcal-field-label">Repeat every</span>
              <input
                type="number"
                className="gcal-count-input"
                min={1}
                max={999}
                value={count}
                onChange={(e) => commitInterval(Number(e.target.value), unit)}
              />
              <select
                className="gcal-unit-select"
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
        )}

        {enabled && (
          <div className="gcal-phase-row">
            <label className="gcal-phase-label">
              <span className="gcal-field-label">Current cycle start</span>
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
                    onCommit(period, v, updatedDays);
                  }}
                />
                <span className="gcal-phase-human">
                  {nextDue ? formatShortHumanDate(nextDue) : ""}
                </span>
              </div>
            </label>

            <button
              type="button"
              className={`detail-chip ${isDone || isDue ? "active-green" : ""}`}
              aria-pressed={isDone}
              title={
                isDone
                  ? "Completed for this cycle — click to mark not done"
                  : "Mark current cycle as done"
              }
              onClick={onToggleDone}
            >
              {isDone ? "✓ Done this cycle" : "Mark done"}
            </button>
          </div>
        )}

        {enabled && (
          <div className="gcal-repeat-summary">
            <span>
              {formatPeriodSummary(period, nextDue, periodDays)}
              {isDone && (
                <>
                  {" · next "}
                  {formatShortHumanDate(
                    upcomingPeriodicDueDate(period, nextDue, lastDone || todayIso(), periodDays)
                  )}
                </>
              )}
            </span>
            {lastDone && <span className="gcal-last-done">Last done {lastDone}</span>}
          </div>
        )}

        {enabled && periodHistory.length > 0 && (
          <details className="gcal-history">
            <summary className="gcal-history-summary">
              Past cycles ({periodHistory.length})
            </summary>
            <div className="gcal-history-list">
              {[...periodHistory].reverse().map((entry, idx) => (
                <div key={`${entry.due}-${idx}`} className="gcal-history-row">
                  <span className="gcal-history-due">Start {entry.due}</span>
                  <span className="gcal-history-done">✓ {entry.completed_at}</span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
};
