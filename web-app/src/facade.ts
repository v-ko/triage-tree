import { action } from "sivkit/registries/Action";
import { getLogger } from "sivkit/logging";
import { AppViewState } from "./AppViewState";
import { TriageStorage } from "./TriageStorage";
import { mainProjection } from "./actions/projector";
import { storeWsUrl } from "./config";

const log = getLogger("TriageFacade");

class TriageFacade {
  storage = new TriageStorage(storeWsUrl(), (delta, store) =>
    mainProjection(this.appViewState, delta, store)
  );

  private _appViewState: AppViewState | null = null;

  get appViewState(): AppViewState {
    if (!this._appViewState) {
      throw new Error("AppViewState not set.");
    }
    return this._appViewState;
  }

  setAppViewState(viewState: AppViewState): void {
    this._appViewState = viewState;
  }

  async initialize(): Promise<void> {
    await this.storage.initialize();
    this._markConnected();
    log.info("Triage Tree WebSocket sync connected");
  }

  @action
  private _markConnected(): void {
    // Root action completion triggers mainProjection to hydrate initial store items
    this.appViewState.connected = true;
  }
}

export const triage = new TriageFacade();
