import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, WorktreeSlotViewState } from "../AppViewState";
import { noteActions } from "../actions/notes";
import { triage } from "../facade";

export interface WorktreeContextMenuState {
  projectId: string;
  slotId: string;
  x: number;
  y: number;
}

interface WorktreeContextMenuProps {
  state: AppViewState;
  menu: WorktreeContextMenuState | null;
  onClose: () => void;
}

export const WorktreeContextMenu: React.FC<WorktreeContextMenuProps> = observer(
  ({ state, menu, onClose }) => {
    const menuRef = useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
    const [busyAction, setBusyAction] = useState<"pull" | "push" | "fetch" | "unlock" | null>(
      null
    );
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
      if (!menu) return;
      setBusyAction(null);
      setError(null);
    }, [menu?.projectId, menu?.slotId, menu?.x, menu?.y]);

    useLayoutEffect(() => {
      if (!menu) {
        setPos(null);
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const estW = 248;
      const estH = 210;
      let left = menu.x;
      let top = menu.y;
      if (left + estW > vw - 10) left = Math.max(10, vw - estW - 10);
      if (top + estH > vh - 10) top = Math.max(10, vh - estH - 10);
      setPos({ top, left });
    }, [menu]);

    useEffect(() => {
      if (!menu) return;
      const onPointerDown = (e: MouseEvent) => {
        if (menuRef.current?.contains(e.target as Node)) return;
        if (!busyAction) onClose();
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !busyAction) {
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
    }, [menu, busyAction, onClose]);

    if (!menu || !pos) return null;

    const slot: WorktreeSlotViewState | null = state.worktreeSlotsById.get(menu.slotId) ?? null;
    if (!slot) return null;

    const busy = busyAction !== null;

    const runPull = async () => {
      if (busy) return;
      setBusyAction("pull");
      setError(null);
      try {
        const res = await triage.worktrees.pullWorktree(slot.id);
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Pulled ${slot.label}: ${res.output.split("\n")[0]}` },
          4000
        );
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    };

    const runPush = async () => {
      if (busy) return;
      setBusyAction("push");
      setError(null);
      try {
        const res = await triage.worktrees.pushWorktree(slot.id);
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Pushed ${slot.label}: ${res.output.split("\n")[0]}` },
          4000
        );
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    };

    const runFetch = async () => {
      if (busy) return;
      setBusyAction("fetch");
      setError(null);
      try {
        await triage.worktrees.refreshProjectWorktrees(menu.projectId, true);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    };

    const runUnlock = async () => {
      if (busy) return;
      setBusyAction("unlock");
      setError(null);
      try {
        await triage.worktrees.releaseWorktree(slot.id);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    };

    return createPortal(
      <div
        ref={menuRef}
        className="item-ctx-menu"
        role="menu"
        style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="wt-ctx-header" title={slot.worktreePath || slot.label}>
          ⎇ {slot.label}
          {slot.upstream && <span className="wt-ctx-upstream">→ {slot.upstream}</span>}
        </div>

        <button
          type="button"
          className="item-ctx-primary"
          disabled={busy}
          title={`git pull --ff-only in ${slot.worktreePath || slot.label}`}
          onClick={() => void runPull()}
        >
          <span className="item-ctx-icon">↓</span>
          <span className="item-ctx-text">
            <span className="item-ctx-title">
              {busyAction === "pull" ? "Pulling…" : "Git Pull"}
            </span>
            {slot.behindCount > 0 && (
              <span className="item-ctx-sub">
                {slot.behindCount} commit{slot.behindCount === 1 ? "" : "s"} behind
              </span>
            )}
          </span>
          {slot.behindCount > 0 && (
            <span className="wt-ctx-badge down">↓{slot.behindCount}</span>
          )}
        </button>

        <button
          type="button"
          className="item-ctx-primary"
          disabled={busy}
          title={`git push from ${slot.worktreePath || slot.label}`}
          onClick={() => void runPush()}
        >
          <span className="item-ctx-icon">↑</span>
          <span className="item-ctx-text">
            <span className="item-ctx-title">
              {busyAction === "push" ? "Pushing…" : "Git Push"}
            </span>
            {slot.aheadCount > 0 && (
              <span className="item-ctx-sub">
                {slot.aheadCount} commit{slot.aheadCount === 1 ? "" : "s"} ahead
              </span>
            )}
          </span>
          {slot.aheadCount > 0 && (
            <span className="wt-ctx-badge up">↑{slot.aheadCount}</span>
          )}
        </button>

        <button
          type="button"
          className="item-ctx-primary"
          disabled={busy}
          title="Run git fetch --prune and refresh worktree status"
          onClick={() => void runFetch()}
        >
          <span className="item-ctx-icon">↻</span>
          <span className="item-ctx-text">
            <span className="item-ctx-title">
              {busyAction === "fetch" ? "Fetching…" : "Fetch & Refresh"}
            </span>
          </span>
        </button>

        {slot.isLocked && (
          <>
            <div className="item-ctx-sep" />
            <button
              type="button"
              className="item-ctx-primary"
              disabled={busy}
              title="Release worktree lock and remove triage.lock.json"
              onClick={() => void runUnlock()}
            >
              <span className="item-ctx-icon">🔓</span>
              <span className="item-ctx-text">
                <span className="item-ctx-title">
                  {busyAction === "unlock" ? "Unlocking…" : "Unlock worktree"}
                </span>
                {slot.externalLockOwner && !slot.activeIssueId && (
                  <span className="item-ctx-sub">External: {slot.externalLockOwner}</span>
                )}
              </span>
            </button>
          </>
        )}

        {error && <div className="item-ctx-error">{error}</div>}
      </div>,
      document.body
    );
  }
);
