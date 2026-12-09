/**
 * App-level & service-issued synchronous `@action` mutations on `AppViewState` and `TriageStore`.
 *
 * Per SivKit principles, services and the facade never mutate observable ViewState fields
 * directly via raw `runInAction`; every state transition goes through a named `@action`.
 */
import { Change } from "sivkit/model/Change";
import { Delta, type DeltaData } from "sivkit/model/Delta";
import { loadFromDict, type SerializedEntityData } from "sivkit/model/Entity";
import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import {
  mergeOrgActionCounts,
  OrgActivityStats,
  type OrgActionCounts,
} from "../model/OrgActivityStats";
import {
  extractActionKey,
  formatActionLabel,
  pushUndoEntry,
} from "../model/undoHistory";
import type {
  ThemeMode,
  ThemePreference,
  ThreadOpenTarget,
} from "../model/UserSettings";
import type { T3Catalog } from "../services/T3Service";

export interface T3StatusUpdate {
  connected: boolean;
  environmentId?: string | null;
  activeThreadId?: string | null;
  catalog?: T3Catalog;
}

export interface SyncedUserSettingsUpdate {
  themePreference: ThemePreference;
  themeResolvedMode: ThemeMode;
  threadOpenTarget?: ThreadOpenTarget;
  defaultT3ProjectId?: string | null;
}

class AppActions {
  @action({ issuer: "service" })
  setConnected(state: AppViewState, connected: boolean): void {
    state.connected = connected;
  }

  @action({ issuer: "service" })
  setConfigConnected(state: AppViewState, connected: boolean): void {
    state.configConnected = connected;
  }

  @action({ issuer: "service" })
  applyThemeState(
    state: AppViewState,
    preference: ThemePreference,
    resolvedMode: ThemeMode
  ): void {
    state.themePreference = preference;
    state.themeResolvedMode = resolvedMode;
  }

  @action({ issuer: "service" })
  applyAutoResolvedTheme(state: AppViewState, resolvedMode: ThemeMode): void {
    if (state.themePreference === "auto") {
      state.themeResolvedMode = resolvedMode;
    }
  }

  @action({ issuer: "service" })
  applySyncedUserSettings(state: AppViewState, update: SyncedUserSettingsUpdate): void {
    if (update.threadOpenTarget !== undefined) {
      state.threadOpenTarget = update.threadOpenTarget;
    }
    if (update.defaultT3ProjectId !== undefined) {
      state.defaultT3ProjectId = update.defaultT3ProjectId;
    }
    state.themePreference = update.themePreference;
    state.themeResolvedMode = update.themeResolvedMode;
  }

  @action({ issuer: "service" })
  applyT3Status(state: AppViewState, update: T3StatusUpdate): void {
    state.t3Connected = update.connected;
    if (update.environmentId !== undefined) {
      state.t3EnvironmentId = update.environmentId;
    }
    if (update.activeThreadId !== undefined) {
      state.t3ActiveThreadId = update.activeThreadId;
    }
    if (update.catalog !== undefined) {
      state.t3Catalog = update.catalog;
    }
  }

  @action({ issuer: "service" })
  setT3ActiveThreadId(state: AppViewState, threadId: string | null): void {
    state.t3ActiveThreadId = threadId;
  }

  @action({ issuer: "service" })
  recordUndoEntry(
    state: AppViewState,
    entry: { id: string; actionName: string; customLabel: string | null; deltaData: DeltaData }
  ): string | null {
    const actionKey = extractActionKey(entry.actionName);
    const label = formatActionLabel(entry.actionName, entry.customLabel);
    const nextStack = pushUndoEntry(state.undoStack, {
      id: entry.id,
      actionKey,
      label,
      delta: entry.deltaData,
    });
    state.undoStack = nextStack;
    state.redoStack = [];
    const top = nextStack[nextStack.length - 1];
    return top ? top.id : null;
  }

  @action({ issuer: "service" })
  dropUndoEntry(state: AppViewState, entryId: string): void {
    const idx = state.undoStack.findIndex((e) => e.id === entryId);
    if (idx >= 0) {
      state.undoStack = [
        ...state.undoStack.slice(0, idx),
        ...state.undoStack.slice(idx + 1),
      ];
    }
  }

  @action({ issuer: "service" })
  applyOrgActivityIncrements(increments: OrgActionCounts): void {
    const store = triage.storage.store;
    const existing = store.getOrgActivityStats();
    if (existing) {
      const nextCounts = mergeOrgActionCounts(existing.counts, increments);
      existing.replace({ counts: nextCounts as Record<string, number> });
      store.updateOne(existing);
    } else {
      store.insertOne(
        OrgActivityStats.create({
          counts: mergeOrgActionCounts({}, increments) as Record<string, number>,
        })
      );
    }
  }

  @action
  recordBufferCapture(data: SerializedEntityData): Delta {
    const delta = Delta.fromChanges([Change.create(loadFromDict(data))]);
    triage.storage.receiveServerDelta(delta);
    return delta;
  }
}

export const appActions = new AppActions();
