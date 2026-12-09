import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import {
  normalizeOrgCounts,
  ORG_STATS_ID,
  type OrgActionCounts,
} from "./orgStats";

export {
  classifyOrgAction,
  formatOrgActivityBreakdown,
  mergeOrgActionCounts,
  normalizeOrgCounts,
  ORG_ACTION_CATEGORIES,
  ORG_STATS_ID,
  totalOrgActionCount,
  type OrgActionCategory,
  type OrgActionCategoryMeta,
  type OrgActionCounts,
  type OrgActionSummaryItem,
} from "./orgStats";

export interface OrgActivityStatsData extends EntityData {
  id: string;
  parent_id: string;
  counts: Record<string, number>;
  last_settled_at: string | null;
}

@entityType("OrgActivityStats")
export class OrgActivityStats extends Entity<OrgActivityStatsData> {
  static create(opts?: Partial<Omit<OrgActivityStatsData, "id">>): OrgActivityStats {
    return new OrgActivityStats({
      id: ORG_STATS_ID,
      parent_id: opts?.parent_id ?? "",
      counts: normalizeOrgCounts(opts?.counts) as Record<string, number>,
      last_settled_at: typeof opts?.last_settled_at === "string" ? opts.last_settled_at : null,
    });
  }

  get counts(): OrgActionCounts {
    return normalizeOrgCounts(this._data.counts);
  }

  get lastSettledAt(): string | null {
    return typeof this._data.last_settled_at === "string" && this._data.last_settled_at
      ? this._data.last_settled_at
      : null;
  }
}
