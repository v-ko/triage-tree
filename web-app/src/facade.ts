import { runInAction } from "mobx";
import { action } from "sivkit/registries/Action";
import { getLogger } from "sivkit/logging";
import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { loadFromDict, type SerializedEntityData } from "sivkit/model/Entity";
import { AppViewState } from "./AppViewState";
import { ConfigStorage, ConfigStore } from "./ConfigStorage";
import { TriageStorage } from "./TriageStorage";
import { mainProjection } from "./actions/projector";
import { configStoreWsUrl, storeWsUrl } from "./config";
import {
  classifyOrgAction,
  mergeOrgActionCounts,
  OrgActivityStats,
  totalOrgActionCount,
  type OrgActionCounts,
} from "./model/OrgActivityStats";
import {
  extractActionKey,
  formatActionLabel,
  pushUndoEntry,
} from "./model/undoHistory";
import { BlobService } from "./services/BlobService";
import { DocsService } from "./services/DocsService";
import { LinkOverlayService } from "./services/LinkOverlayService";
import { T3Service } from "./services/T3Service";
import {
  readThemeHint,
  ThemeManager,
  writeThemeHint,
} from "./services/ThemeManager";
import { bindUiStatePersistence } from "./services/UiStatePersistence";
import { WorktreeService } from "./services/WorktreeService";

const log = getLogger("TriageFacade");

class TriageFacade {
  t3 = new T3Service();
  docs = new DocsService();
  blobs = new BlobService();
  worktrees = new WorktreeService();
  theme = new ThemeManager();
  storage = new TriageStorage(
    storeWsUrl(),
    (delta, store) => mainProjection(this.appViewState, delta, store),
    (connected) => this._setConnected(connected)
  );
  configStorage = new ConfigStorage(
    configStoreWsUrl(),
    (_delta, store) => this._projectConfig(store),
    (connected) => this._setConfigConnected(connected)
  );
  linkOverlay = new LinkOverlayService();

  private _appViewState: AppViewState | null = null;
  private _disposeUiPersistence: (() => void) | null = null;
  private _nextUndoLabel: string | null = null;
  private _undoSeq = 0;

  constructor() {
    this.storage.setUndoHooks({
      onUserDelta: (actionName, delta) => this._recordUserDelta(actionName, delta),
      onPushFailed: (entryId) => this._dropFailedUndoEntry(entryId),
      onOrgUserDelta: (actionName, delta) => this._recordOrgUserDelta(actionName, delta),
    });
  }

  private _recordOrgUserDelta(actionName: string, delta: Delta): void {
    const increments = classifyOrgAction(actionName, delta.data);
    if (totalOrgActionCount(increments) === 0) return;
    this._applyOrgActivityIncrements(increments);
  }

  @action({ issuer: "service" })
  private _applyOrgActivityIncrements(increments: OrgActionCounts): void {
    const store = this.storage.store;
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

  setNextUndoLabel(label: string | null): void {
    this._nextUndoLabel = label;
  }

  @action
  recordBufferCapture(data: SerializedEntityData): void {
    const delta = Delta.fromChanges([Change.create(loadFromDict(data))]);
    this.storage.receiveServerDelta(delta);
    this._recordUserDelta(data.type_name === "TaskItem" ? "addTreeItem" : "addBufferNote", delta);
  }

  private _recordUserDelta(actionName: string, delta: Delta): string | null {
    const customLabel = this._nextUndoLabel;
    this._nextUndoLabel = null;
    if (!this._appViewState || delta.isEmpty()) return null;

    const id = `undo-${++this._undoSeq}`;
    const actionKey = extractActionKey(actionName);
    const label = formatActionLabel(actionName, customLabel);
    const nextStack = pushUndoEntry(this._appViewState.undoStack, {
      id,
      actionKey,
      label,
      delta: delta.copy().data,
    });
    this._appViewState.undoStack = nextStack;
    this._appViewState.redoStack = [];
    const top = nextStack[nextStack.length - 1];
    return top ? top.id : null;
  }

  private _dropFailedUndoEntry(entryId: string): void {
    if (!this._appViewState) return;
    runInAction(() => {
      if (!this._appViewState) return;
      const idx = this._appViewState.undoStack.findIndex((e) => e.id === entryId);
      if (idx >= 0) {
        this._appViewState.undoStack = [
          ...this._appViewState.undoStack.slice(0, idx),
          ...this._appViewState.undoStack.slice(idx + 1),
        ];
      }
    });
  }

  get appViewState(): AppViewState {
    if (!this._appViewState) {
      throw new Error("AppViewState not set.");
    }
    return this._appViewState;
  }

  setAppViewState(
    viewState: AppViewState,
    opts: { persistUi?: boolean } = {}
  ): void {
    this._disposeUiPersistence?.();
    this._disposeUiPersistence = null;
    this._appViewState = viewState;
    const hintPref = readThemeHint();
    runInAction(() => {
      viewState.themePreference = hintPref;
      viewState.themeResolvedMode = this.theme.resolveMode(hintPref);
    });
    this.theme.initialize(viewState, (resolved) => {
      runInAction(() => {
        if (this._appViewState && this._appViewState.themePreference === "auto") {
          this._appViewState.themeResolvedMode = resolved;
        }
      });
    });
    if (opts.persistUi !== false) {
      this._disposeUiPersistence = bindUiStatePersistence(viewState);
    }
  }

  async initialize(): Promise<void> {
    await Promise.all([this.storage.initialize(), this.configStorage.initialize()]);
    if (this._appViewState) {
      this.t3.start(this._appViewState);
    }
    log.info("Triage Tree WebSocket sync connected");
  }

  @action
  private _setConnected(connected: boolean): void {
    if (this._appViewState) {
      this._appViewState.connected = connected;
    }
  }

  @action
  private _setConfigConnected(connected: boolean): void {
    if (this._appViewState) {
      this._appViewState.configConnected = connected;
    }
  }

  private _projectConfig(store: ConfigStore): void {
    if (!this._appViewState) return;
    const settings = store.getUserSettings();
    const pref = settings ? settings.themePreference : "auto";
    const resolved = this.theme.resolveMode(pref);
    writeThemeHint(pref);
    runInAction(() => {
      if (!this._appViewState) return;
      if (settings) {
        this._appViewState.threadOpenTarget = settings.threadOpenTarget;
        this._appViewState.defaultT3ProjectId = settings.defaultT3ProjectId;
      }
      this._appViewState.themePreference = pref;
      this._appViewState.themeResolvedMode = resolved;
    });
  }
}

export const triage = new TriageFacade();
