/**
 * App-level & service-issued synchronous `@action` mutations on `AppViewState` and `TriageStore`.
 *
 * Per SivKit principles, every state transition goes through a named `@action` (with the sole
 * documented exception of local undo-stack recording inside SivKit's root-action change handler
 * in `facade.ts`, where starting a nested `@action` would re-enter root-action dispatch).
 */
import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { dumpToDict, loadFromDict, type SerializedEntityData } from "sivkit/model/Entity";
import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import type { TriageStorage, TriageStore } from "../TriageStorage";
import type { ActiveChatInfo } from "../model/ActiveChatState";
import {
  mergeOrgActionCounts,
  OrgActivityStats,
  type OrgActionCounts,
} from "../model/OrgActivityStats";
import { rollbackUndoStacks, type UndoPushReceipt } from "../model/undoHistory";
import type { ThemeMode, ThemePreference } from "../model/UserSettings";
import type { T3StatusUpdate } from "../services/T3Service";

export type { T3StatusUpdate };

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
  applyT3Status(state: AppViewState, update: T3StatusUpdate): void {
    state.t3Connected = update.connected;
    if (update.environmentId !== undefined) {
      state.t3EnvironmentId = update.environmentId;
    }
    if (update.activeChat !== undefined) {
      state.activeChatTarget = update.activeChat.target;
      state.activeChatThreadId = update.activeChat.threadId;
      state.activeChatConnected = update.activeChat.connected;
    }
    if (update.catalog !== undefined) {
      state.t3Catalog = update.catalog;
    }
  }

  @action({ issuer: "service" })
  setActiveChat(state: AppViewState, info: ActiveChatInfo): void {
    state.activeChatTarget = info.target;
    state.activeChatThreadId = info.threadId;
    state.activeChatConnected = info.connected;
  }

  @action({ issuer: "service" })
  rollbackUndoEntry(
    state: AppViewState,
    receipt: UndoPushReceipt,
    store?: TriageStore
  ): void {
    const next = rollbackUndoStacks(state.undoStack, state.redoStack, receipt, {
      readEntity: store
        ? (entityId) => {
            const ent = store.findOne({ id: entityId });
            return ent ? (dumpToDict(ent) as Record<string, any>) : null;
          }
        : undefined,
    });
    state.undoStack = next.undoStack;
    state.redoStack = next.redoStack;
  }

  @action({ issuer: "service" })
  applyOrgActivityIncrements(store: TriageStore, increments: OrgActionCounts): void {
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
  recordBufferCapture(storage: TriageStorage, data: SerializedEntityData): Delta {
    const delta = Delta.fromChanges([Change.create(loadFromDict(data))]);
    storage.receiveServerDelta(delta);
    return delta;
  }
}

export const appActions = new AppActions();
