import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import {
  type ThemePreference,
  type ThreadOpenTarget,
  UserSettings,
} from "../model/UserSettings";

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

  @action
  setThemePreference(_state: AppViewState, pref: ThemePreference): void {
    const store = triage.configStorage.store;
    const existing = store.getUserSettings();
    if (existing) {
      if (existing.themePreference === pref) return;
      existing.replace({ theme_preference: pref });
      store.updateOne(existing);
    } else {
      store.insertOne(UserSettings.create({ theme_preference: pref }));
    }
  }

  @action
  setDefaultT3ProjectId(_state: AppViewState, projectId: string | null): void {
    const clean = (projectId || "").trim() || null;
    const store = triage.configStorage.store;
    const existing = store.getUserSettings();
    if (existing) {
      if (existing.defaultT3ProjectId === clean) return;
      existing.replace({ default_t3_project_id: clean });
      store.updateOne(existing);
    } else {
      store.insertOne(UserSettings.create({ default_t3_project_id: clean }));
    }
  }
}

export const settingsActions = new SettingsActions();
