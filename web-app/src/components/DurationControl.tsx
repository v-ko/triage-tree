import React, { useEffect, useState } from "react";
import {
  addDaysIso,
  dateIsoToClosestStep,
  DURATION_STEPS,
  formatEuroDate,
  stepToDateIso,
} from "../model/TaskItem";
import { EuropeanDatePicker } from "./EuropeanDatePicker";

interface DurationControlProps {
  kind: "active" | "due";
  label: string;
  enabled: boolean;
  until: string;
  allowIndefinite: boolean;
  onCommit: (enabled: boolean, until: string) => void;
}

export const DurationControl: React.FC<DurationControlProps> = ({
  kind,
  label,
  enabled,
  until,
  allowIndefinite,
  onCommit,
}) => {
  const [draftSlider, setDraftSlider] = useState<number | null>(null);

  useEffect(() => {
    setDraftSlider(null);
  }, [enabled, until]);

  const syncedIdx = until ? dateIsoToClosestStep(until) : 0;
  const sliderIdx = draftSlider !== null ? draftSlider : syncedIdx;
  const displayDate = draftSlider !== null ? stepToDateIso(draftSlider) : until;
  const displayEnabled = draftSlider !== null ? draftSlider > 0 : enabled;

  let readoutLabel = "Off";
  let readoutDate = "";
  if (draftSlider !== null) {
    readoutLabel = DURATION_STEPS[draftSlider].label;
    readoutDate = formatEuroDate(displayDate);
  } else if (enabled || until) {
    if (!until) {
      readoutLabel = allowIndefinite ? "Indefinite" : "Set date";
      readoutDate = allowIndefinite ? "no date" : "";
    } else {
      const exact = stepToDateIso(syncedIdx) === until;
      readoutLabel = exact ? DURATION_STEPS[syncedIdx].label : "Custom date";
      readoutDate = formatEuroDate(until);
    }
  }

  return (
    <div>
      <span className="detail-label">{label}</span>
      <div className={kind === "active" ? "detail-active-row" : "detail-freeze-row"}>
        <div className="detail-freeze-top">
          {kind === "due" ? (
            <span className="detail-due-status">
              {displayDate ? `Until ${formatEuroDate(displayDate)}` : "None"}
            </span>
          ) : (
            <label>
              <input
                type="checkbox"
                checked={displayEnabled}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked) {
                    onCommit(true, until || (allowIndefinite ? "" : addDaysIso(14)));
                  } else {
                    onCommit(false, "");
                  }
                }}
              />{" "}
              Active
            </label>
          )}
          <div className="spacer" />
          <EuropeanDatePicker
            className="detail-freeze-date"
            value={displayDate}
            title="Choose exact date (DD.MM.YYYY)"
            ariaLabel={`${label} date`}
            onChange={(v) => onCommit(Boolean(v), v)}
          />
          <button
            className="detail-chip"
            type="button"
            onClick={() => onCommit(false, "")}
          >
            Clear
          </button>
        </div>

        <div className="freeze-slider-wrap">
          <div className="freeze-slider-head">
            <span className="freeze-slider-val">{readoutLabel}</span>
            <span className="freeze-slider-target">{readoutDate}</span>
          </div>
          <input
            className="freeze-slider"
            type="range"
            min={0}
            max={DURATION_STEPS.length - 1}
            step={1}
            value={sliderIdx}
            onChange={(e) => setDraftSlider(Number(e.target.value))}
            onMouseUp={() => {
              if (draftSlider !== null) {
                const idx = draftSlider;
                setDraftSlider(null);
                onCommit(idx > 0, stepToDateIso(idx));
              }
            }}
            onTouchEnd={() => {
              if (draftSlider !== null) {
                const idx = draftSlider;
                setDraftSlider(null);
                onCommit(idx > 0, stepToDateIso(idx));
              }
            }}
            onKeyUp={() => {
              if (draftSlider !== null) {
                const idx = draftSlider;
                setDraftSlider(null);
                onCommit(idx > 0, stepToDateIso(idx));
              }
            }}
          />
          <div className="freeze-slider-ticks">
            <span style={{ left: "0%" }}>Off</span>
            <span style={{ left: "25.9%" }}>7d</span>
            <span style={{ left: "51.9%" }}>14d</span>
            <span style={{ left: "59.3%" }}>4w</span>
            <span style={{ left: "77.8%" }}>6m</span>
            <span style={{ left: "100%" }}>1y</span>
          </div>
        </div>
      </div>
    </div>
  );
};
