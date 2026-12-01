import { action } from "sivkit/registries/Action";
import { getLogger } from "sivkit/logging";
import { AppViewState } from "./AppViewState";
import { TriageStorage } from "./TriageStorage";
import { mainProjection } from "./actions/projector";
import { storeWsUrl } from "./config";
import { LinkOverlayService } from "./services/LinkOverlayService";
import { T3Service } from "./services/T3Service";
import { bindUiStatePersistence } from "./services/UiStatePersistence";

const log = getLogger("TriageFacade");

class TriageFacade {
  t3 = new T3Service();
  storage = new TriageStorage(
    storeWsUrl(),
    (delta, store) => mainProjection(this.appViewState, delta, store),
    (connected) => this._setConnected(connected)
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

  setAppViewState(viewState: AppViewState): void {
    this._disposeUiPersistence?.();
    this._appViewState = viewState;
    this._disposeUiPersistence = bindUiStatePersistence(viewState);
  }

  async initialize(): Promise<void> {
    await this.storage.initialize();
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
}

export const triage = new TriageFacade();
