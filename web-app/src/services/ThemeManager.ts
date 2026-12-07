import { IReactionDisposer, reaction } from "mobx";
import type { AppViewState } from "../AppViewState";
import {
  normalizeThemePreference,
  type ThemeMode,
  type ThemePreference,
} from "../model/UserSettings";

export const STORAGE_KEY_THEME_PREF = "triage-tree:theme-pref";

export function resolveThemeMode(
  pref: ThemePreference,
  prefersDark: boolean
): ThemeMode {
  if (pref === "auto") {
    return prefersDark ? "dark" : "light";
  }
  return pref;
}

export function readThemeHint(): ThemePreference {
  try {
    return normalizeThemePreference(window.localStorage.getItem(STORAGE_KEY_THEME_PREF));
  } catch {
    return "auto";
  }
}

export function writeThemeHint(pref: ThemePreference): void {
  try {
    window.localStorage.setItem(STORAGE_KEY_THEME_PREF, pref);
  } catch {
    // Ignore storage quota / private-mode restrictions
  }
}

/**
 * Pure theme service inspired by Pamet's ThemeManager.
 * Resolves Light/Dark/Auto via prefers-color-scheme and syncs
 * `document.documentElement.dataset.theme` + `colorScheme` from AppViewState.
 * Actual color token values live in CSS (`styles/tokens.css`) to avoid JS/CSS drift.
 */
export class ThemeManager {
  private _mediaQuery: MediaQueryList | null = null;
  private _mediaListener: ((e: MediaQueryListEvent) => void) | null = null;
  private _reactionDisposer: IReactionDisposer | null = null;

  resolveMode(pref: ThemePreference): ThemeMode {
    const prefersDark =
      this._mediaQuery?.matches ??
      (typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
        : false);
    return resolveThemeMode(pref, prefersDark);
  }

  initialize(
    viewState: AppViewState,
    onSystemResolvedChange: (resolved: ThemeMode) => void
  ): void {
    this.dispose();

    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      this._mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      this._mediaListener = () => {
        if (viewState.themePreference === "auto") {
          onSystemResolvedChange(this.resolveMode("auto"));
        }
      };
      this._mediaQuery.addEventListener("change", this._mediaListener);
    }

    this._reactionDisposer = reaction(
      () => viewState.themeResolvedMode,
      (mode) => this._applyToDOM(mode),
      { fireImmediately: true }
    );
  }

  dispose(): void {
    if (this._mediaQuery && this._mediaListener) {
      this._mediaQuery.removeEventListener("change", this._mediaListener);
    }
    this._mediaListener = null;
    this._reactionDisposer?.();
    this._reactionDisposer = null;
  }

  readCssVar(name: string, fallback = ""): string {
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
      return fallback;
    }
    const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return val || fallback;
  }

  private _applyToDOM(mode: ThemeMode): void {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.style.colorScheme = mode;
  }
}
