import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import type { AppViewState } from "../AppViewState";
import { noteActions } from "../actions/notes";
import { treeActions } from "../actions/tree";
import {
  copyItemRefsToClipboard,
  getContextMenuCopyIds,
  pasteClipboardAsChildItems,
} from "../procedures/clipboard";
import { openThread } from "../procedures/t3";
import { triage } from "../facade";
import type {
  T3CatalogModel,
  T3CatalogProvider,
  T3ModelSelection,
} from "../services/T3Service";
import { CopyIcon, PasteIcon, UserIcon } from "./Icons";

export interface ItemContextMenuState {
  itemId: string;
  itemTitle: string;
  isFolder?: boolean;
  x: number;
  y: number;
}

interface AssignNewAgentMenuProps {
  state: AppViewState;
  menu: ItemContextMenuState | null;
  onClose: () => void;
}

function resolveProvider(
  providers: T3CatalogProvider[],
  preferredId: string
): T3CatalogProvider | null {
  if (providers.length === 0) return null;
  return providers.find((p) => p.id === preferredId) ?? providers[0];
}

function resolveModel(models: T3CatalogModel[], preferredSlug: string): T3CatalogModel | null {
  if (models.length === 0) return null;
  return models.find((m) => m.slug === preferredSlug) ?? models[0];
}

export const AssignNewAgentMenu: React.FC<AssignNewAgentMenuProps> = observer(
  ({ state, menu, onClose }) => {
    const catalog = state.t3Catalog;
    const projects = catalog.projects;
    const providers = catalog.providers;

    const [expanded, setExpanded] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [projectId, setProjectId] = useState("");
    const [providerId, setProviderId] = useState("");
    const [modelSlug, setModelSlug] = useState("");
    const [effortValue, setEffortValue] = useState("");
    const [customName, setCustomName] = useState("");

    const menuRef = useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

    // Reset state whenever opened for a new row/click
    useEffect(() => {
      if (!menu) return;
      setExpanded(false);
      setBusy(false);
      setError(null);
      setCustomName("");

      const boundProjId = state.getBoundT3ProjectId(menu.itemId);
      const validBound = boundProjId && projects.some((p) => p.id === boundProjId) ? boundProjId : "";
      const effDefaultId = state.getEffectiveDefaultT3ProjectId() ?? "";
      const defProjId = validBound || effDefaultId || projects[0]?.id || "";
      const defProj = projects.find((p) => p.id === defProjId) ?? null;
      const defSel = defProj?.default_model_selection ?? catalog.default_model_selection;
      const initProv = resolveProvider(providers, defSel?.instanceId ?? "");
      const initModel = resolveModel(initProv?.models ?? [], defSel?.model ?? "");
      const effId = initModel?.effort?.id ?? "";
      const effFromSel = defSel?.options?.find((o) => o.id === effId)?.value ?? "";
      const initEffort =
        effFromSel && initModel?.effort?.values.some((v) => v.id === effFromSel)
          ? effFromSel
          : (initModel?.effort?.defaultValue ?? "");

      setProjectId(defProjId);
      setProviderId(initProv?.id ?? "");
      setModelSlug(initModel?.slug ?? "");
      setEffortValue(initEffort);
    }, [menu?.itemId, menu?.x, menu?.y]);

    useLayoutEffect(() => {
      if (!menu) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const estW = expanded ? 308 : 272;
      const estH = expanded ? 482 : 242;
      let left = menu.x;
      let top = menu.y;
      if (left + estW > vw - 10) left = Math.max(10, vw - estW - 10);
      if (top + estH > vh - 10) top = Math.max(10, vh - estH - 10);
      setPos({ top, left });
    }, [menu, expanded]);

    useEffect(() => {
      if (!menu) return;
      const onPointerDown = (e: MouseEvent) => {
        if (menuRef.current?.contains(e.target as Node)) return;
        if (!busy) onClose();
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          onClose();
        }
      };
      document.addEventListener("mousedown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("mousedown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
      };
    }, [menu, busy, onClose]);

    const activeProvider = useMemo(
      () => resolveProvider(providers, providerId),
      [providers, providerId]
    );
    const models = activeProvider?.models ?? [];
    const activeModel = useMemo(
      () => resolveModel(models, modelSlug),
      [models, modelSlug]
    );
    const effortDesc = activeModel?.effort ?? null;
    const activeEffort = useMemo(() => {
      if (!effortDesc) return "";
      if (effortDesc.values.some((v) => v.id === effortValue)) return effortValue;
      return effortDesc.defaultValue;
    }, [effortDesc, effortValue]);

    if (!menu || !pos) return null;

    const boundProjId = state.getBoundT3ProjectId(menu.itemId);
    const effDefaultId = state.getEffectiveDefaultT3ProjectId();
    const folderWorkspace = menu.isFolder ? state.getProjectWorkspace(menu.itemId) : null;
    const folderPrimarySlot =
      menu.isFolder && folderWorkspace?.repoPath
        ? (state.getWorktreeSlotsForProject(menu.itemId).find((s) => s.isPrimary) ??
          state.getWorktreeSlotsForProject(menu.itemId)[0] ??
          null)
        : null;
    const issueWorktreeSlot = !menu.isFolder
      ? state.getEffectiveWorktreeSlotForIssue(menu.itemId)
      : null;
    const nonPrimaryWorktree =
      issueWorktreeSlot && !issueWorktreeSlot.isPrimary ? issueWorktreeSlot : null;
    const defaultProject =
      (boundProjId ? projects.find((p) => p.id === boundProjId) : undefined) ??
      (effDefaultId ? projects.find((p) => p.id === effDefaultId) : undefined) ??
      projects[0] ??
      null;
    const defaultSel =
      defaultProject?.default_model_selection ?? catalog.default_model_selection;
    const defaultModelName = (() => {
      const wtSuffix = nonPrimaryWorktree ? ` · ⎇ ${nonPrimaryWorktree.label}` : "";
      if (!defaultSel) return `T3 default${wtSuffix}`;
      const prov = providers.find((p) => p.id === defaultSel.instanceId);
      const m = prov?.models.find((mod) => mod.slug === defaultSel.model);
      const label = m?.name || defaultSel.model;
      return `${defaultProject ? `${defaultProject.title} · ${label}` : label}${wtSuffix}`;
    })();

    const handleSelectProject = (nextProjId: string) => {
      setProjectId(nextProjId);
      const proj = projects.find((p) => p.id === nextProjId);
      const sel = proj?.default_model_selection;
      if (sel) {
        const prov = resolveProvider(providers, sel.instanceId);
        const mod = resolveModel(prov?.models ?? [], sel.model);
        if (prov) setProviderId(prov.id);
        if (mod) {
          setModelSlug(mod.slug);
          const effId = mod.effort?.id ?? "";
          const effVal = sel.options?.find((o) => o.id === effId)?.value ?? "";
          setEffortValue(
            effVal && mod.effort?.values.some((v) => v.id === effVal)
              ? effVal
              : (mod.effort?.defaultValue ?? "")
          );
        }
      }
    };

    const handleSelectProvider = (nextId: string) => {
      setProviderId(nextId);
      const nextProv = providers.find((p) => p.id === nextId);
      const nextModel = nextProv?.models[0] ?? null;
      setModelSlug(nextModel?.slug ?? "");
      setEffortValue(nextModel?.effort?.defaultValue ?? "");
    };

    const handleSelectModel = (nextSlug: string) => {
      setModelSlug(nextSlug);
      const nextModel = models.find((m) => m.slug === nextSlug);
      if (nextModel?.effort) {
        const keep = nextModel.effort.values.some((v) => v.id === activeEffort);
        setEffortValue(keep ? activeEffort : nextModel.effort.defaultValue);
      } else {
        setEffortValue("");
      }
    };

    const spawnAndAssign = async (useCustom: boolean) => {
      if (busy || !state.t3Connected) return;
      setBusy(true);
      setError(null);
      try {
        let modelSelection: T3ModelSelection | undefined;
        let chosenProjectId: string | undefined;
        let title: string | undefined;

        if (useCustom) {
          chosenProjectId = projectId || undefined;
          if (activeProvider && activeModel) {
            modelSelection = {
              instanceId: activeProvider.id,
              model: activeModel.slug,
              ...(effortDesc && activeEffort
                ? { options: [{ id: effortDesc.id, value: activeEffort }] }
                : {}),
            };
          }
          if (customName.trim()) {
            title = customName.trim();
          }
        } else {
          const fallbackProjId =
            (boundProjId && projects.some((p) => p.id === boundProjId) ? boundProjId : "") ||
            (effDefaultId && projects.some((p) => p.id === effDefaultId) ? effDefaultId : "");
          if (fallbackProjId) {
            chosenProjectId = fallbackProjId;
          }
        }

        const res = await triage.t3.assignNewAgent(menu.itemId, {
          projectId: chosenProjectId,
          modelSelection,
          title,
          worktreePath: nonPrimaryWorktree?.worktreePath ?? undefined,
          branch: nonPrimaryWorktree?.branch ?? undefined,
          notify: false,
        });
        const envId = state.t3EnvironmentId;
        const fallbackUrl = envId
          ? `https://app.t3.codes/threads/${encodeURIComponent(envId)}/${encodeURIComponent(res.thread_id)}`
          : null;
        void openThread(
          state,
          { threadId: res.thread_id, environmentId: envId },
          fallbackUrl
        );
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const disabled = busy || !state.t3Connected;
    const copyIds = getContextMenuCopyIds(state, menu.itemId);

    return createPortal(
      <div
        ref={menuRef}
        className={`item-ctx-menu ${expanded ? "expanded" : ""}`}
        role="menu"
        style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          type="button"
          className="item-ctx-primary"
          disabled={busy}
          title="Create a new child item inside (N)"
          onClick={() => {
            treeActions.addTreeItem(state, "", menu.itemId, true, true);
            onClose();
          }}
        >
          <span className="item-ctx-icon create">+</span>
          <span className="item-ctx-text">
            <span className="item-ctx-title">New child item</span>
          </span>
          <span className="item-ctx-kbd">N</span>
        </button>

        <div className="item-ctx-sep" />

        {/* Single split-action entry: 1-click T3 default on left, chooser toggle on right */}
        <div className="item-ctx-split">
          <button
            type="button"
            className="item-ctx-primary"
            disabled={disabled}
            title={
              state.t3Connected
                ? `One-click: create a new agent using ${defaultModelName} and assign this issue`
                : "Not connected to local T3 Code server"
            }
            onClick={() => void spawnAndAssign(false)}
          >
            <span className="item-ctx-icon">✦</span>
            <span className="item-ctx-text">
              <span className="item-ctx-title">
                {busy
                  ? "Spawning agent…"
                  : menu.isFolder
                    ? "Add new agent to lobby"
                    : "Assign to new agent"}
              </span>
              <span className="item-ctx-sub">
                {state.t3Connected ? defaultModelName : "T3 offline"}
              </span>
            </span>
          </button>

          <button
            type="button"
            className={`item-ctx-toggle ${expanded ? "open" : ""}`}
            disabled={!state.t3Connected || busy}
            title="Choose project, harness, model & effort"
            aria-label="Choose model and project"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "▴" : "▾"}
          </button>
        </div>

        {expanded && (
          <div className="item-ctx-chooser">
            {projects.length > 0 && (
              <div className="ctx-field">
                <label className="ctx-label">Project</label>
                <select
                  className="ctx-select"
                  value={projectId}
                  disabled={busy}
                  onChange={(e) => handleSelectProject(e.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {providers.length > 0 && (
              <div className="ctx-field">
                <label className="ctx-label">Harness</label>
                <div className="ctx-chips">
                  {providers.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`ctx-chip ${activeProvider?.id === p.id ? "chosen" : ""}`}
                      disabled={busy}
                      onClick={() => handleSelectProvider(p.id)}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {models.length > 0 && (
              <div className="ctx-field">
                <label className="ctx-label">Model</label>
                <select
                  className="ctx-select"
                  value={activeModel?.slug ?? ""}
                  disabled={busy}
                  onChange={(e) => handleSelectModel(e.target.value)}
                >
                  {models.map((m) => (
                    <option key={m.slug} value={m.slug}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {effortDesc && effortDesc.values.length > 0 && (
              <div className="ctx-field">
                <label className="ctx-label">{effortDesc.label}</label>
                <div className="ctx-chips">
                  {effortDesc.values.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      className={`ctx-chip ${activeEffort === v.id ? "chosen" : ""}`}
                      disabled={busy}
                      onClick={() => setEffortValue(v.id)}
                    >
                      {v.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="ctx-field">
              <label className="ctx-label">Agent name</label>
              <input
                type="text"
                className="ctx-input"
                value={customName}
                placeholder="Random Bulgarian name…"
                disabled={busy}
                onChange={(e) => setCustomName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void spawnAndAssign(true);
                  }
                }}
              />
            </div>

            <div className="ctx-actions">
              <button
                type="button"
                className="tandem-btn secondary compact"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="tandem-btn primary compact"
                disabled={disabled}
                onClick={() => void spawnAndAssign(true)}
              >
                {busy ? "Assigning…" : "Assign"}
              </button>
            </div>
          </div>
        )}

        {!menu.isFolder && (
          <button
            type="button"
            className="item-ctx-primary"
            disabled={busy}
            title={`Assign this issue to ${state.selfName}`}
            onClick={() => {
              noteActions.assignSelfToItem(state, menu.itemId);
              onClose();
            }}
          >
            <span className="item-ctx-icon human">
              <UserIcon />
            </span>
            <span className="item-ctx-text">
              <span className="item-ctx-title">Assign to {state.selfName}</span>
            </span>
          </button>
        )}

        {folderPrimarySlot && (
          <>
            <div className="item-ctx-sep" />
            <button
              type="button"
              className="item-ctx-primary"
              disabled={busy}
              title={`Fast-forward pull ${folderPrimarySlot.label}${folderPrimarySlot.upstream ? ` from ${folderPrimarySlot.upstream}` : ""}`}
              onClick={() => {
                void (async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    const res = await triage.worktrees.pullWorktree(folderPrimarySlot.id);
                    noteActions.setStatusBanner(
                      state,
                      {
                        kind: "info",
                        message: `Pulled ${folderPrimarySlot.label}: ${res.output.split("\n")[0]}`,
                      },
                      4000
                    );
                    onClose();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              <span className="item-ctx-icon wt-ctx-pull">↓</span>
              <span className="item-ctx-text">
                <span className="item-ctx-title">
                  Git Pull ({folderPrimarySlot.label})
                  {folderPrimarySlot.behindCount > 0 ? ` · ↓${folderPrimarySlot.behindCount}` : ""}
                </span>
              </span>
            </button>

            <button
              type="button"
              className="item-ctx-primary"
              disabled={busy}
              title={`Push ${folderPrimarySlot.label}${folderPrimarySlot.upstream ? ` to ${folderPrimarySlot.upstream}` : ""}`}
              onClick={() => {
                void (async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    const res = await triage.worktrees.pushWorktree(folderPrimarySlot.id);
                    noteActions.setStatusBanner(
                      state,
                      {
                        kind: "info",
                        message: `Pushed ${folderPrimarySlot.label}: ${res.output.split("\n")[0]}`,
                      },
                      4000
                    );
                    onClose();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              <span className="item-ctx-icon wt-ctx-push">↑</span>
              <span className="item-ctx-text">
                <span className="item-ctx-title">
                  Git Push ({folderPrimarySlot.label})
                  {folderPrimarySlot.aheadCount > 0 ? ` · ↑${folderPrimarySlot.aheadCount}` : ""}
                </span>
              </span>
            </button>

            <button
              type="button"
              className="item-ctx-primary"
              disabled={busy}
              title="Run git fetch and refresh worktree status"
              onClick={() => {
                void (async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await triage.worktrees.refreshProjectWorktrees(menu.itemId, true);
                    onClose();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              <span className="item-ctx-icon">↻</span>
              <span className="item-ctx-text">
                <span className="item-ctx-title">Fetch &amp; Refresh Git</span>
              </span>
            </button>
          </>
        )}

        <div className="item-ctx-sep" />

        <button
          type="button"
          className="item-ctx-primary"
          disabled={busy || copyIds.length === 0}
          title={
            copyIds.length > 1
              ? `Copy ${copyIds.length} selected item references for agent chat (Ctrl+C)`
              : "Copy item reference for agent chat (Ctrl+C)"
          }
          onClick={() => {
            void copyItemRefsToClipboard(state, copyIds);
            onClose();
          }}
        >
          <span className="item-ctx-icon copy">
            <CopyIcon />
          </span>
          <span className="item-ctx-text">
            <span className="item-ctx-title">
              {copyIds.length > 1 ? `Copy ${copyIds.length} references` : "Copy reference"}
            </span>
          </span>
          <span className="item-ctx-kbd">Ctrl+C</span>
        </button>

        <button
          type="button"
          className="item-ctx-primary"
          disabled={busy}
          title="Paste clipboard text split by blank lines (\n\n) as child items (Ctrl+V)"
          onClick={() => {
            void pasteClipboardAsChildItems(state, menu.itemId);
            onClose();
          }}
        >
          <span className="item-ctx-icon copy">
            <PasteIcon />
          </span>
          <span className="item-ctx-text">
            <span className="item-ctx-title">Paste child items</span>
          </span>
          <span className="item-ctx-kbd">Ctrl+V</span>
        </button>

        {error && <div className="item-ctx-error">{error}</div>}
      </div>,
      document.body
    );
  }
);
