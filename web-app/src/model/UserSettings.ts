import { Entity, EntityData, entityType } from "sivkit/model/Entity";

export type ThreadOpenTarget = "triage-tree" | "t3";
export type ThemePreference = "light" | "dark" | "auto";
export type ThemeMode = "light" | "dark";

export function normalizeThemePreference(raw: unknown): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  return "auto";
}

export function normalizeOptionalId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  return clean || null;
}

export const USER_SETTINGS_ID = "user-settings";

export interface UserSettingsData extends EntityData {
  thread_open_target: ThreadOpenTarget;
  theme_preference: ThemePreference;
  default_t3_project_id: string | null;
}

@entityType("UserSettings")
export class UserSettings extends Entity<UserSettingsData> {
  static create(opts?: Partial<Omit<UserSettingsData, "id">>): UserSettings {
    return new UserSettings({
      id: USER_SETTINGS_ID,
      parent_id: opts?.parent_id ?? "",
      thread_open_target: opts?.thread_open_target ?? "triage-tree",
      theme_preference: normalizeThemePreference(opts?.theme_preference),
      default_t3_project_id: normalizeOptionalId(opts?.default_t3_project_id),
    });
  }

  get threadOpenTarget(): ThreadOpenTarget {
    return this._data.thread_open_target === "t3" ? "t3" : "triage-tree";
  }

  get themePreference(): ThemePreference {
    return normalizeThemePreference(this._data.theme_preference);
  }

  get defaultT3ProjectId(): string | null {
    return normalizeOptionalId(this._data.default_t3_project_id);
  }
}
