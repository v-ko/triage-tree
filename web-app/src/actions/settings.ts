import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { type ThreadOpenTarget, UserSettings } from "../model/UserSettings";

class SettingsActions {
  @action
  setThreadOpenTarget(_state: AppViewState, target: ThreadOpenTarget): void {
    const store = triage.configStorage.store;
    const existing = store.getUserSettings();
    if (existing) {
      if (existing.threadOpenTarget === target) return;
      existing.replace({ thread_open_target: target });
      store.updateOne(existing);
    } else {
      store.insertOne(UserSettings.create({ thread_open_target: target }));
    }
  }
}

export const settingsActions = new SettingsActions();
