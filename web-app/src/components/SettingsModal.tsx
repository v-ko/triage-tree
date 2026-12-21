import React, { useEffect } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { settingsActions } from "../actions/settings";
import type { ThemePreference, ThreadOpenTarget } from "../model/UserSettings";
import type { UpdateController, UpdateState } from "../services/UpdateService";

interface SettingsModalProps {
  state: AppViewState;
  open: boolean;
  onClose: () => void;
  updater?: UpdateController;
}

function formatUpdateStateLabel(state: UpdateState | undefined): string {
  switch (state) {
    case "up_to_date":
      return "Up to date";
    case "update_available":
      return "Update available";
    case "restart_required":
      return "Update ready";
    case "dirty":
      return "Dirty tree";
    case "updating":
      return "Updating…";
    case "offline":
      return "Dev server offline";
    case "disabled":
      return "Disabled";
    case "error":
      return "Error";
    default:
      return "Checking…";
  }
}

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemePreference;
  label: string;
}> = [
  { value: "auto", label: "Auto (System)" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const OPEN_TARGET_OPTIONS: ReadonlyArray<{
  value: ThreadOpenTarget;
  title: string;
  description: string;
}> = [
  {
    value: "vii",
    title: "Vii Chat",
    description: "Open local agent threads in Vii (detached chat window or drop-down terminal).",
  },
  {
    value: "t3",
    title: "T3 Code",
    description: "Open agent threads directly in the T3 Code app.",
  },
];

export const SettingsModal: React.FC<SettingsModalProps> = observer(
  ({ state, open, onClose, updater }) => {
    useEffect(() => {
      if (!open) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      };
      document.addEventListener("keydown", onKeyDown, true);
      return () => document.removeEventListener("keydown", onKeyDown, true);
    }, [open, onClose]);

    if (!open) return null;

    const autoDefaultId = state.getAutoDefaultT3ProjectId();
    const autoDefaultProj = autoDefaultId
      ? state.t3Catalog.projects.find((p) => p.id === autoDefaultId)
      : null;
    const savedDefaultId = state.defaultT3ProjectId ?? "";
    const savedDefaultMissing = Boolean(
      savedDefaultId && !state.t3Catalog.projects.some((p) => p.id === savedDefaultId)
    );

    return createPortal(
      <div
        className="settings-modal-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          className="settings-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-modal-title"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="settings-modal-header">
            <h2 id="settings-modal-title" className="settings-modal-title">
              Settings
            </h2>
            <span
              className={`settings-sync-pill ${state.configConnected ? "online" : ""}`}
              title={
                state.configConnected
                  ? "Synced with server settings.json"
                  : "Config store disconnected"
              }
            >
              {state.configConnected ? "Synced" : "Offline"}
            </span>
            <div className="spacer" />
            <button
              type="button"
              className="panel-close-btn"
              title="Close settings (Esc)"
              onClick={onClose}
            >
              ×
            </button>
          </div>

          <div className="settings-modal-body">
            <div className="settings-field">
              <div className="settings-field-label">Appearance</div>
              <div className="settings-field-help">
                Controls Triage Tree appearance (light, dark, or system).
              </div>
              <div
                className="settings-segmented"
                role="radiogroup"
                aria-label="Appearance theme"
              >
                {THEME_OPTIONS.map((opt) => {
                  const selected = state.themePreference === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-theme-option={opt.value}
                      className={`settings-segment-btn ${selected ? "active" : ""}`}
                      onClick={() => settingsActions.setThemePreference(state, opt.value)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="settings-field">
              <div className="settings-field-label">Open agent threads in</div>
              <div className="settings-field-help">
                Applies to clicking agent pills, resource links, and newly assigned agents.
              </div>
              <div className="settings-choice-list" role="radiogroup" aria-label="Open agent threads in">
                {OPEN_TARGET_OPTIONS.map((opt) => {
                  const selected = state.threadOpenTarget === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`settings-choice-card ${selected ? "active" : ""}`}
                      onClick={() => settingsActions.setThreadOpenTarget(state, opt.value)}
                    >
                      <span className={`settings-radio-dot ${selected ? "checked" : ""}`} />
                      <span className="settings-choice-copy">
                        <span className="settings-choice-title">{opt.title}</span>
                        <span className="settings-choice-desc">{opt.description}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="settings-field">
              <label className="settings-field-label" htmlFor="settings-default-t3-workspace">
                Default T3 Workspace
              </label>
              <div className="settings-field-help">
                Used when spawning new agents unless a Project overrides it.
              </div>
              <select
                id="settings-default-t3-workspace"
                className="settings-select"
                value={savedDefaultId}
                onChange={(e) =>
                  settingsActions.setDefaultT3ProjectId(state, e.target.value || null)
                }
              >
                <option value="">
                  {autoDefaultProj ? `Auto (${autoDefaultProj.title})` : "Auto (T3 default)"}
                </option>
                {savedDefaultMissing && (
                  <option value={savedDefaultId}>Saved ({savedDefaultId})</option>
                )}
                {state.t3Catalog.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </div>

            {updater && (
              <div className="settings-field settings-updates-field">
                <div className="settings-updates-header">
                  <span className="settings-field-label">Updates</span>
                  <span
                    className={`settings-sync-pill ${
                      updater.status?.state === "up_to_date"
                        ? "online"
                        : updater.status?.state === "update_available" ||
                            updater.status?.state === "restart_required"
                          ? "update-ready"
                          : updater.status?.state === "dirty" ||
                              updater.status?.state === "error"
                            ? "update-warn"
                            : ""
                    }`}
                  >
                    {updater.restarting
                      ? "Updating…"
                      : formatUpdateStateLabel(updater.status?.state)}
                  </span>
                </div>
                <div className="settings-updates-meta">
                  <span>
                    Running:{" "}
                    <code>
                      {updater.status?.running_version
                        ? `v${updater.status.running_version}`
                        : "dev"}
                      {updater.status?.running_short_commit
                        ? ` @ ${updater.status.running_short_commit}`
                        : ""}
                      {updater.status?.branch ? ` (${updater.status.branch})` : ""}
                    </code>
                  </span>
                  {updater.status?.latest_short_commit &&
                    updater.status.latest_short_commit !==
                      updater.status.running_short_commit && (
                      <span>
                        Latest: <code>{updater.status.latest_short_commit}</code>
                        {updater.status.commit_summary
                          ? ` — ${updater.status.commit_summary}`
                          : ""}
                      </span>
                    )}
                  {updater.status?.message && (
                    <span className="settings-field-help">{updater.status.message}</span>
                  )}
                  {(updater.actionError || updater.status?.error) && (
                    <span className="settings-updates-error">
                      {updater.actionError || updater.status?.error}
                    </span>
                  )}
                </div>
                <div className="settings-updates-actions">
                  <button
                    type="button"
                    className="hdr-btn"
                    disabled={updater.checking || updater.restarting}
                    onClick={() => void updater.checkNow()}
                  >
                    {updater.checking ? "Checking…" : "Check now"}
                  </button>
                  {(updater.status?.can_apply ||
                    updater.status?.state === "update_available" ||
                    updater.status?.state === "restart_required") && (
                    <button
                      type="button"
                      className="hdr-btn active"
                      disabled={updater.restarting || updater.status?.updating}
                      onClick={() => void updater.applyUpdate(false)}
                    >
                      {updater.restarting || updater.status?.updating
                        ? "Updating…"
                        : "Update & Restart"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="settings-modal-footer">
            <span className="settings-modal-footnote">Saved to settings.json</span>
            <button type="button" className="hdr-btn active" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </div>,
      document.body
    );
  }
);
