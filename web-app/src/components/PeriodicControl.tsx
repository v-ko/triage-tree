import React, { useEffect, useState } from "react";
import {
  formatPeriodDays,
  formatPeriodSummary,
  formatShortHumanDate,
  isoWeekday,
  nextPeriodicDueDate,
  parsePeriodDays,
  parsePeriodSpec,
  type PeriodSpec,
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
  onSpawnNext: () => void;
}

type PresetKey = "daily" | "weekly" | "biweekly" | "monthly" | "yearly" | "custom";

function detectPreset(period: string, periodDays: string, anchorDate: string): PresetKey {
  const parsed = parsePeriodSpec(period);
  if (!parsed) return "weekly";
  const days = parsePeriodDays(periodDays);
  const anchorWd = isoWeekday(anchorDate);
  if (parsed.unit === "d" && parsed.count === 1) return "daily";
  if (
    parsed.unit === "w" &&
    parsed.count === 1 &&
    (days.length === 0 || (days.length === 1 && days[0] === anchorWd))
  ) {
    return "weekly";
  }
  if (
    parsed.unit === "w" &&
    parsed.count === 2 &&
    (days.length === 0 || (days.length === 1 && days[0] === anchorWd))
  ) {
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
  templateChildCount,
  canSpawn,
  onCommit,
  onSpawnNext,
}) => {
  const anchor = nextDue && /^\d{4}-\d{2}-\d{2}$/.test(nextDue) ? nextDue : todayIso();
  const effectivePeriod = parsePeriodSpec(period) ? period : "1w";
  const parsed = parsePeriodSpec(effectivePeriod)!;
  const preset = detectPreset(effectivePeriod, periodDays, anchor);

  const [customOpen, setCustomOpen] = useState(preset === "custom");

  useEffect(() => {
    setCustomOpen(preset === "custom");
  }, [preset === "custom"]);

  const count = parsed.count;
  const unit: PeriodSpec["unit"] = parsed.unit;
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
    if (nextKey === "custom") {
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    const today = todayIso();
    const keepDue = nextDue || "";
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
        : selectedDays
      : [...selectedDays, iso];
    const normDays = formatPeriodDays(next);
    const spec = `${count}w`;
    const dueMatches = nextDue && next.includes(isoWeekday(nextDue));
    const updatedDue = dueMatches ? nextDue : nextPeriodicDueDate(spec, "", todayIso(), normDays);
    onCommit(spec, updatedDue, normDays);
  };

  const spawnDesc =
    templateChildCount > 0
      ? `Copies ${templateChildCount} template ${templateChildCount === 1 ? "item" : "items"} into parent`
      : "Spawns 1 issue into parent";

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
            <option value="daily">Daily</option>
            <option value="weekly">Weekly on {anchorWeekdayFull}</option>
            <option value="biweekly">Every 2 weeks on {anchorWeekdayFull}</option>
            <option value="monthly">Monthly on day {anchorDayNum}</option>
            <option value="yearly">
              Annually on {anchorMonthName} {anchorDayNum}
            </option>
            <option value="custom">
              {preset === "custom"
                ? `Custom (${formatPeriodSummary(effectivePeriod, nextDue, periodDays)})`
                : "Custom…"}
            </option>
          </select>
          {!customOpen && (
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

        {customOpen && (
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

          <button
            type="button"
            className="detail-chip active-green"
            disabled={!canSpawn}
            title={
              canSpawn
                ? `Spawn occurrence for ${nextDue || todayIso()} into parent now and advance schedule`
                : "Save changes first to spawn"
            }
            onClick={onSpawnNext}
          >
            Spawn next
          </button>
        </div>

        <div className="gcal-repeat-summary">
          <span>{formatPeriodSummary(effectivePeriod, nextDue, periodDays)}</span>
          <span className="gcal-last-done">{spawnDesc}</span>
        </div>
      </div>
    </div>
  );
};
