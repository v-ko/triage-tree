import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { Origin } from "sivkit/storage/domain-store/Origin";
import { WebSocketSyncedStore } from "sivkit/storage/sync/WebSocketSyncedStore";
import { Delta } from "sivkit/model/Delta";
import { action, registerRootActionChangesHandler } from "sivkit/registries/Action";
import { Projector, registerProjection } from "sivkit/registries/Projection";
import { getLogger } from "sivkit/logging";
import { USER_SETTINGS_ID, UserSettings } from "./model/UserSettings";

// Ensure @entityType("UserSettings") is registered at startup
void UserSettings;

const log = getLogger("ConfigStorage");

export class ConfigStore extends InMemoryStore {
  getUserSettings(): UserSettings | undefined {
    const found = this.findOne({ id: USER_SETTINGS_ID });
    return found instanceof UserSettings ? found : undefined;
  }
}

export class ConfigStorage {
  store = new ConfigStore();
  private _syncService: WebSocketSyncedStore;
  private readonly _revertOrigin = new Origin("revert");

  constructor(
    wsUrl: string,
    project: Projector<ConfigStore>,
    onConnectionStateChanged?: (connected: boolean) => void
  ) {
    this._syncService = new WebSocketSyncedStore({
      role: "receiver",
      url: wsUrl,
      onConnectionStateChanged,
    });
    this._syncService.setStore(this.store);
    registerProjection(this.store, project);
    registerRootActionChangesHandler(this.store, (_rootAction, changes) => {
      const local = new Delta({});
      for (const change of changes) {
        if (change.origin !== this._syncService.origin && change.origin !== this._revertOrigin) {
          local.mergeWithPriority(change.delta.copy());
        }
      }
      if (Object.keys(local.data).length > 0) this._push(local);
    });
  }

  initialize(): Promise<void> {
    return this._syncService.initialize();
  }

  private _push(delta: Delta): void {
    this._syncService.pushDelta(delta).catch((err) => {
      log.error("Pushing config changes failed, reverting", err);
      this._revert(delta);
    });
  }

  @action({ issuer: "service" })
  private _revert(delta: Delta): void {
    this.store.applyDelta(delta.reversed(), this._revertOrigin, true);
  }
}
