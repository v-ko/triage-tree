import { reaction } from "mobx";
import type { AppViewState } from "../AppViewState";
import {
  PHASE_SCALE_OPTIONS,
  PhaseScale,
  PRIORITY_HORIZON_OPTIONS,
  PriorityHorizon,
} from "../model/TaskItem";
import {
  parsePriorityFormula,
  type PriorityFormulaId,
} from "../model/priorityScore";

const STORAGE_KEY = "triage-tree:ui-state:v1";
const LEGACY_HIDE_PRIVATE_KEY = "triage-tree:hidePrivate";
const LEGACY_PHASE_SCALE_KEY = "triage-tree:phaseScale";

export type RightPaneMode = "buffer" | "priority" | null;

export interface PrioritySkipEntry {
  count: number;
  day: string;
}

export interface PersistedUiState {
  hidePrivate: boolean;
  showArchive: boolean;
  phaseScale: PhaseScale;
  kanbanCollapsed: boolean;
  kanbanHeight: number;
  sidePane: RightPaneMode;
  bufferCollapsed: boolean;
  bufferWidth: number;
  selfName: string;
  collapsedIds: string[];
  prioritySkips: Record<string, PrioritySkipEntry>;
  priorityHorizon: PriorityHorizon;
  priorityFormula: PriorityFormulaId;
  priorityMinScore: number;
}

export interface LoadedUiState {
  values: Partial<PersistedUiState>;
  hasCollapsedIds: boolean;
}

function clampNumber(val: unknown, min: number, max: number): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.round(Math.max(min, Math.min(max, val)));
}

function parsePhaseScale(val: unknown): PhaseScale | undefined {
  if (typeof val === "string" && PHASE_SCALE_OPTIONS.some((o) => o.value === val)) {
    return val as PhaseScale;
  }
  return undefined;
}

function parsePriorityHorizon(val: unknown): PriorityHorizon | undefined {
  if (typeof val === "string" && PRIORITY_HORIZON_OPTIONS.some((o) => o.value === val)) {
    return val as PriorityHorizon;
  }
  return undefined;
}

/**
 * Load persisted local UI/layout & tree-folding state from localStorage,
 * migrating legacy per-key preferences seamlessly if present.
 */
export function loadUiState(): LoadedUiState {
  const values: Partial<PersistedUiState> = {};
  let hasCollapsedIds = false;

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.hidePrivate === "boolean") values.hidePrivate = parsed.hidePrivate;
      if (typeof parsed.showArchive === "boolean") values.showArchive = parsed.showArchive;
      const scale = parsePhaseScale(parsed.phaseScale);
      if (scale) values.phaseScale = scale;
      if (typeof parsed.kanbanCollapsed === "boolean") values.kanbanCollapsed = parsed.kanbanCollapsed;
      const kh = clampNumber(parsed.kanbanHeight, 120, 900);
      if (kh !== undefined) values.kanbanHeight = kh;
      if (parsed.sidePane === "buffer" || parsed.sidePane === "priority" || parsed.sidePane === null) {
        values.sidePane = parsed.sidePane;
      } else if (typeof parsed.bufferCollapsed === "boolean") {
        values.sidePane = parsed.bufferCollapsed ? null : "buffer";
      }
      if (typeof parsed.bufferCollapsed === "boolean") values.bufferCollapsed = parsed.bufferCollapsed;
      const bw = clampNumber(parsed.bufferWidth, 240, 1000);
      if (bw !== undefined) values.bufferWidth = bw;
      if (typeof parsed.selfName === "string" && parsed.selfName.trim()) {
        values.selfName = parsed.selfName.trim();
      }
      if (Array.isArray(parsed.collapsedIds)) {
        values.collapsedIds = parsed.collapsedIds.filter((x): x is string => typeof x === "string");
        hasCollapsedIds = true;
      }
      if (parsed.prioritySkips && typeof parsed.prioritySkips === "object") {
        const skips: Record<string, PrioritySkipEntry> = {};
        for (const [k, rawEntry] of Object.entries(parsed.prioritySkips as Record<string, unknown>)) {
          if (
            rawEntry &&
            typeof rawEntry === "object" &&
            typeof (rawEntry as PrioritySkipEntry).count === "number" &&
            (rawEntry as PrioritySkipEntry).count > 0 &&
            typeof (rawEntry as PrioritySkipEntry).day === "string"
          ) {
            skips[k] = {
              count: Math.round((rawEntry as PrioritySkipEntry).count),
              day: (rawEntry as PrioritySkipEntry).day,
            };
          }
        }
        values.prioritySkips = skips;
      }
      const horizon = parsePriorityHorizon(parsed.priorityHorizon);
      if (horizon) values.priorityHorizon = horizon;
      const formula = parsePriorityFormula(parsed.priorityFormula);
      if (formula) values.priorityFormula = formula;
      if (typeof parsed.priorityMinScore === "number" && Number.isFinite(parsed.priorityMinScore)) {
        values.priorityMinScore = Math.round(Math.max(0, Math.min(10, parsed.priorityMinScore)) * 10) / 10;
      }
      return { values, hasCollapsedIds };
    }

    // One-time migration from earlier standalone keys
    const legacyHidePrivate = window.localStorage.getItem(LEGACY_HIDE_PRIVATE_KEY);
    if (legacyHidePrivate === "true" || legacyHidePrivate === "false") {
      values.hidePrivate = legacyHidePrivate === "true";
    }
    const legacyScale = parsePhaseScale(window.localStorage.getItem(LEGACY_PHASE_SCALE_KEY));
    if (legacyScale) {
      values.phaseScale = legacyScale;
    }
  } catch {
    // Ignore storage / parse errors (e.g. private browsing)
  }

  return { values, hasCollapsedIds };
}

function serializeUiState(state: AppViewState): PersistedUiState {
  return {
    hidePrivate: state.hidePrivate,
    showArchive: state.showArchive,
    phaseScale: state.phaseScale,
    kanbanCollapsed: state.kanbanCollapsed,
    kanbanHeight: state.kanbanHeight,
    sidePane: state.sidePane,
    bufferCollapsed: state.bufferCollapsed,
    bufferWidth: state.bufferWidth,
    selfName: state.selfName,
    collapsedIds: Array.from(state.collapsedIds).sort(),
    prioritySkips: Object.fromEntries(state.prioritySkips.entries()),
    priorityHorizon: state.priorityHorizon,
    priorityFormula: state.priorityFormula,
    priorityMinScore: state.priorityMinScore,
  };
}

/**
 * Subscribe a single debounced MobX reaction to persist layout, preferences,
 * and tree folding state into localStorage without polluting entity deltas or actions.
 */
export function bindUiStatePersistence(state: AppViewState): () => void {
  return reaction(
    () => serializeUiState(state),
    (snapshot) => {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
      } catch {
        // Ignore quota / private-browsing errors
      }
    },
    {
      delay: 150,
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    }
  );
}
