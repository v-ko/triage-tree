import { runInAction } from "mobx";
import { getLogger } from "sivkit/logging";
import { Delta } from "sivkit/model/Delta";
import { type SerializedEntityData } from "sivkit/model/Entity";
import { AppViewState } from "./AppViewState";
import { ConfigStorage, ConfigStore } from "./ConfigStorage";
import { TriageStorage } from "./TriageStorage";
import { appActions } from "./actions/app";
import { configProjection, mainProjection } from "./actions/projector";
import { configStoreWsUrl, storeWsUrl } from "./config";
import { classifyOrgAction, totalOrgActionCount } from "./model/OrgActivityStats";
import {
  extractActionKey,
  formatActionLabel,
  pushUndoEntryWithReceipt,
  type UndoPushReceipt,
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

/**
 * Thin SivKit application facade wiring storage, sync, services, and view-state lifecycle.
 * All observable ViewState and Store mutations are delegated to `@action` modules.
 */
class TriageFacade {
  t3 = new T3Service();
  docs = new DocsService();
  blobs = new BlobService();
  worktrees = new WorktreeService();
  theme = new ThemeManager();
  storage = new TriageStorage(
    storeWsUrl(),
    (delta, store) => mainProjection(this.appViewState, delta, store),
    (connected) => {
      if (this._appViewState) appActions.setConnected(this._appViewState, connected);
    }
  );
  configStorage = new ConfigStorage(
    configStoreWsUrl(),
    (_delta, store) => this._projectConfig(store),
    (connected) => {
      if (this._appViewState) appActions.setConfigConnected(this._appViewState, connected);
    }
  );
  linkOverlay = new LinkOverlayService();

  private _appViewState: AppViewState | null = null;
  private _disposeUiPersistence: (() => void) | null = null;
  private _nextUndoLabel: string | null = null;
  private _undoSeq = 0;

  constructor() {
    this.storage.setUndoHooks({
      onUserDelta: (actionName, delta) => this._recordUserDelta(actionName, delta),
      onPushFailed: (receipt) => {
        if (this._appViewState) {
          appActions.rollbackUndoEntry(this._appViewState, receipt, this.storage.store);
        }
      },
      onOrgUserDelta: (actionName, delta) => this._recordOrgUserDelta(actionName, delta),
    });
  }

  private _recordOrgUserDelta(actionName: string, delta: Delta): void {
    const increments = classifyOrgAction(actionName, delta.data);
    if (totalOrgActionCount(increments) === 0) return;
    // Invoked after server ACK of the user's push, so it runs as its own service action
    // and never increments counts for a failed push.
    appActions.applyOrgActivityIncrements(this.storage.store, increments);
  }

  setNextUndoLabel(label: string | null): void {
    this._nextUndoLabel = label;
  }

  recordBufferCapture(data: SerializedEntityData): void {
    const customLabel = this._nextUndoLabel;
    this._nextUndoLabel = null;
    const delta = appActions.recordBufferCapture(this.storage, data);
    this._recordUserDelta(
      data.type_name === "TaskItem" ? "addTreeItem" : "addBufferNote",
      delta,
      customLabel
    );
  }

  private _recordUserDelta(
    actionName: string,
    delta: Delta,
    explicitLabel?: string | null
  ): UndoPushReceipt | null {
    if (!this._appViewState || delta.isEmpty()) return null;
    const customLabel = explicitLabel !== undefined ? explicitLabel : this._nextUndoLabel;
    if (explicitLabel === undefined) this._nextUndoLabel = null;

    const id = `undo-${++this._undoSeq}`;
    const actionKey = extractActionKey(actionName);
    const label = formatActionLabel(actionName, customLabel);
    const prevRedoStack =
      this._appViewState.redoStack.length > 0 ? [...this._appViewState.redoStack] : undefined;
    const { stack: nextStack, receipt } = pushUndoEntryWithReceipt(
      this._appViewState.undoStack,
      {
        id,
        actionKey,
        label,
        delta: delta.copy().data,
      }
    );
    const receiptWithRedo: UndoPushReceipt =
      receipt.kind === "pushed" ||
      receipt.kind === "coalesced" ||
      receipt.kind === "cancelled_create"
        ? { ...receipt, prevRedoStack }
        : receipt;
    // Update undo/redo stacks in a plain MobX transaction (not a nested SivKit @action):
    // SivKit pops the action stack before running root-action change handlers, so calling an
    // @action here would re-enter root-action dispatch.
    runInAction(() => {
      if (!this._appViewState) return;
      this._appViewState.undoStack = nextStack;
      this._appViewState.redoStack = [];
    });
    return receiptWithRedo;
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
    appActions.applyThemeState(viewState, hintPref, this.theme.resolveMode(hintPref));
    this.theme.initialize(viewState, (resolved) => {
      if (this._appViewState) {
        appActions.applyAutoResolvedTheme(this._appViewState, resolved);
      }
    });
    if (opts.persistUi !== false) {
      this._disposeUiPersistence = bindUiStatePersistence(viewState);
    }
  }

  async initialize(): Promise<void> {
    await Promise.all([this.storage.initialize(), this.configStorage.initialize()]);
    if (this._appViewState) {
      this.t3.start((update) => {
        if (this._appViewState) {
          appActions.applyT3Status(this._appViewState, update);
        }
      });
    }
    log.info("Triage Tree WebSocket sync connected");
  }

  private _projectConfig(store: ConfigStore): void {
    if (!this._appViewState) return;
    configProjection(
      this._appViewState,
      store,
      (pref) => this.theme.resolveMode(pref),
      writeThemeHint
    );
  }
}

export const triage = new TriageFacade();
