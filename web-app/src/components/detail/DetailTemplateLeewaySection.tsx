import React from "react";
import {
  formatLeewaySpecHuman,
  normalizeLeewaySpec,
  parsePeriodSpec,
  type PeriodSpec,
} from "../../model/TaskItem";

export interface DetailTemplateLeewaySectionProps {
  ownLeewaySpec: string | undefined;
  hostPeriodLeeway: string | undefined;
  onChangeSpec: (nextSpec: string) => void;
}

export const DetailTemplateLeewaySection: React.FC<DetailTemplateLeewaySectionProps> = ({
  ownLeewaySpec,
  hostPeriodLeeway,
  onChangeSpec,
}) => {
  const ownSpec = normalizeLeewaySpec(ownLeewaySpec, true);
  const tplMode: "inherit" | "cycle" | "none" | "custom" = !ownSpec
    ? "inherit"
    : ownSpec === "cycle"
      ? "cycle"
      : ownSpec === "none"
        ? "none"
        : "custom";
  const parsedTpl =
    tplMode === "custom"
      ? ownSpec === "0d"
        ? { count: 0, unit: "d" as PeriodSpec["unit"] }
        : (parsePeriodSpec(ownSpec) ?? { count: 3, unit: "d" as PeriodSpec["unit"] })
      : { count: 3, unit: "d" as PeriodSpec["unit"] };

  const setTplLeeway = (val: string) => {
    onChangeSpec(normalizeLeewaySpec(val, true));
  };

  const commitTplCustom = (nextCount: number, nextUnit: PeriodSpec["unit"]) => {
    const safeCount = Math.max(
      0,
      Math.min(999, Math.round(Number.isFinite(nextCount) ? nextCount : 0))
    );
    setTplLeeway(safeCount === 0 ? "0d" : `${safeCount}${nextUnit}`);
  };

  const hostLabel = formatLeewaySpecHuman(hostPeriodLeeway);

  return (
    <div>
      <span className="detail-label">Leeway (per spawn)</span>
      <div className="gcal-repeat-card">
        <div className="gcal-every-row">
          <select
            className="gcal-unit-select"
            aria-label="Template item leeway mode"
            value={tplMode}
            onChange={(e) => {
              const mode = e.target.value as "inherit" | "cycle" | "none" | "custom";
              if (mode === "inherit") setTplLeeway("");
              else if (mode === "cycle") setTplLeeway("cycle");
              else if (mode === "none") setTplLeeway("none");
              else commitTplCustom(parsedTpl.count, parsedTpl.unit);
            }}
          >
            <option value="inherit">Inherit host ({hostLabel})</option>
            <option value="cycle">Full cycle</option>
            <option value="custom">Custom</option>
            <option value="none">None</option>
          </select>
          {tplMode === "custom" && (
            <>
              <input
                type="number"
                className="gcal-count-input"
                aria-label="Template item leeway count"
                min={0}
                max={999}
                value={parsedTpl.count}
                onChange={(e) => commitTplCustom(Number(e.target.value), parsedTpl.unit)}
              />
              <select
                className="gcal-unit-select"
                aria-label="Template item leeway unit"
                value={parsedTpl.unit}
                onChange={(e) =>
                  commitTplCustom(
                    parsedTpl.count === 0 && e.target.value !== "d" ? 1 : parsedTpl.count,
                    e.target.value as PeriodSpec["unit"]
                  )
                }
              >
                <option value="d">{parsedTpl.count === 1 ? "day" : "days"}</option>
                <option value="w">{parsedTpl.count === 1 ? "week" : "weeks"}</option>
                <option value="m">{parsedTpl.count === 1 ? "month" : "months"}</option>
                <option value="y">{parsedTpl.count === 1 ? "year" : "years"}</option>
              </select>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
