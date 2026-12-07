import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import {
  type ThemePreference,
  type ThreadOpenTarget,
  UserSettings,
} from "../model/UserSettings";
import { writeThemeHint } from "../services/ThemeManager";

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
  setThemePreference(state: AppViewState, pref: ThemePreference): void {
    const store = triage.configStorage.store;
    const existing = store.getUserSettings();
    writeThemeHint(pref);
    state.themePreference = pref;
    state.themeResolvedMode = triage.theme.resolveMode(pref);
    if (existing) {
      if (existing.themePreference === pref) return;
      existing.replace({ theme_preference: pref });
      store.updateOne(existing);
    } else {
      store.insertOne(UserSettings.create({ theme_preference: pref }));
    }
  }
}

export const settingsActions = new SettingsActions();
