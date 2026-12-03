import { action } from "sivkit/registries/Action";
import { getLogger } from "sivkit/logging";
import { AppViewState } from "./AppViewState";
import { ConfigStorage, ConfigStore } from "./ConfigStorage";
import { TriageStorage } from "./TriageStorage";
import { mainProjection } from "./actions/projector";
import { configStoreWsUrl, storeWsUrl } from "./config";
import { DocsService } from "./services/DocsService";
import { LinkOverlayService } from "./services/LinkOverlayService";
import { T3Service } from "./services/T3Service";
import { bindUiStatePersistence } from "./services/UiStatePersistence";

const log = getLogger("TriageFacade");

class TriageFacade {
  t3 = new T3Service();
  docs = new DocsService();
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
    if (settings) {
      this._appViewState.threadOpenTarget = settings.threadOpenTarget;
    }
  }
}

export const triage = new TriageFacade();
