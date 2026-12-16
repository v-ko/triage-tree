/**
 * Synchronous actions for Priority Queue controls, incremental Spread, midpoint nudging,
 * prism preview highlights, and horizon/formula/threshold settings.
 */
import { action } from "sivkit/registries/Action";
import type { AppViewState, ImportancePreviewState } from "../AppViewState";
import { triage } from "../facade";
import { Folder } from "../model/Folder";
import {
  clampPriorityThreshold,
  computeValidNudgedLocal,
  type LeewaySortMode,
} from "../model/priorityQueue";
import type { PriorityFormulaId } from "../model/priorityScore";
import {
  BUFFER_ROOT_ID,
  normalizeImportance,
  type PriorityHorizon,
  solveLocalImportance,
  spreadImportancesIncremental,
  TaskItem,
  TREE_ROOT_ID,
} from "../model/TaskItem";

class PriorityActions {
  @action
  rescaleImportances(state: AppViewState, step: number = 0.25): void {
    const store = triage.storage.store;
    const rows = state.visibleTreeRows;
    const focused = rows.filter(
      (r) =>
        !r.inPeriodicTemplate &&
        r.item.nodeKind === "issue" &&
        (r.item.isReady ||
          r.item.isReviewNeeded ||
          r.item.isQaNeeded ||
          state.isNodeInProgress(r.item)) &&
        !r.item.isDone &&
        !r.item.isRejected &&
        r.item.importance !== null
    );
    const pool =
      focused.length > 0
        ? focused
        : rows.filter(
            (r) =>
              !r.inPeriodicTemplate &&
              !r.item.isPeriodicSelf &&
              (r.item.nodeKind === "issue" || r.item.nodeKind === "folder") &&
              !r.effFrozen &&
              !r.item.isDone &&
              !r.item.isRejected &&
              r.item.importance !== null
          );
    if (pool.length < 2) return;

    // Spread on effective (prism-multiplied) importance so queue order is always preserved,
    // then solve local values top-down against updated ancestor multipliers to avoid compounding.
    const spread = spreadImportancesIncremental(
      pool.map((r) => ({
        id: r.item.id,
        value: r.prism.effectiveImportance ?? r.item.importance!,
      })),
      { step }
    );
    const updatedLocalById = new Map<string, number>();
    const computeUpdatedParentMult = (nodeId: string): number => {
      let logSum = 0;
      const seen = new Set<string>([nodeId]);
      const cur = store.getNode(nodeId);
      let pid = cur?.parentId;
      while (pid && pid !== TREE_ROOT_ID && pid !== BUFFER_ROOT_ID && !seen.has(pid)) {
        seen.add(pid);
        const anc = store.getNode(pid);
        if (!anc) break;
        const ancLocal = updatedLocalById.has(anc.id)
          ? updatedLocalById.get(anc.id)!
          : anc instanceof Folder || anc instanceof TaskItem
            ? normalizeImportance(anc.importance)
            : null;
        if (ancLocal !== null) logSum += Math.log10(ancLocal);
        pid = anc.parentId;
      }
      return logSum === 0 ? 1 : Math.pow(10, logSum);
    };

    for (const r of pool) {
      const targetEff = spread.get(r.item.id);
      if (targetEff === undefined) continue;
      const target = store.getItem(r.item.id) ?? store.getFolder(r.item.id);
      if (!target) continue;
      const parentMult = computeUpdatedParentMult(r.item.id);
      const nextLocal = solveLocalImportance(targetEff, parentMult);
      if (nextLocal === null) continue;
      updatedLocalById.set(r.item.id, nextLocal);
      target.replace({ importance: nextLocal });
      store.updateOne(target);
    }
  }

  @action
  computeNudgedImportance(
    state: AppViewState,
    id: string,
    direction: "up" | "down"
  ): number | null {
    const zones = state.priorityQueueZones;
    const isUpcoming = zones.upcoming.some((e) => e.id === id);
    const ladderEntries =
      isUpcoming && state.priorityLeewaySort === "priority"
        ? [...zones.upcoming, ...zones.belowThreshold]
        : zones.importanceLadder;
    const ladder = ladderEntries.map((e) => ({
      id: e.id,
      score: e.queueImportance,
      belowThreshold: e.zone === "belowThreshold",
    }));
    const prism = state.getNodePrism(id);
    return computeValidNudgedLocal(ladder, id, direction, state.priorityMinScore, {
      parentMultiplier: prism.parentMultiplier,
      hasRatedAncestor: prism.hasRatedAncestor,
      descendantIds: state.getDescendantIds(id),
    });
  }

  @action
  setActivePrismItem(state: AppViewState, id: string | null): void {
    if (state.activePrismItemId !== id) {
      state.activePrismItemId = id;
    }
  }

  @action
  setImportancePreview(state: AppViewState, preview: ImportancePreviewState | null): void {
    const cur = state.importancePreview;
    if (preview === null) {
      if (cur !== null) state.importancePreview = null;
      return;
    }
    const clamped = normalizeImportance(preview.importance);
    if (cur && cur.itemId === preview.itemId && cur.importance === clamped) return;
    state.importancePreview = { itemId: preview.itemId, importance: clamped };
  }

  @action
  setPriorityHorizon(state: AppViewState, horizon: PriorityHorizon): void {
    state.priorityHorizon = horizon;
  }

  @action
  setCombinePriorityColumn(state: AppViewState, combined: boolean): void {
    state.combinePriorityColumn = combined;
  }

  @action
  setPriorityFormula(state: AppViewState, formula: PriorityFormulaId): void {
    state.priorityFormula = formula;
  }

  @action
  setPriorityMinScore(state: AppViewState, minScore: number): void {
    state.priorityMinScore = clampPriorityThreshold(minScore);
  }

  @action
  setPriorityLeewaySort(state: AppViewState, sort: LeewaySortMode): void {
    state.priorityLeewaySort = sort;
  }
}

export const priorityActions = new PriorityActions();
