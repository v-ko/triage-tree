import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, WorktreeSlotViewState } from "../AppViewState";
import { noteActions } from "../actions/notes";
import { treeActions } from "../actions/tree";
import { triage } from "../facade";
import { primaryWorktreeSlotId } from "../model/Worktree";

export interface WorktreePopoverState {
  projectId: string;
  slotId: string | null;
  x: number;
  y: number;
}

export function worktreePopoverBadgeId(
  popover: Pick<WorktreePopoverState, "projectId" | "slotId">
): string {
  return popover.slotId || primaryWorktreeSlotId(popover.projectId);
}

function computeWorktreePopoverPos(
  popover: WorktreePopoverState,
  box: HTMLDivElement | null,
  showCreate: boolean
): { top: number; left: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 10;
  const popW = box?.offsetWidth || 310;
  const popH = box?.offsetHeight || (showCreate ? 330 : 240);

  const badgeId = worktreePopoverBadgeId(popover);
  const anchor = document.querySelector<HTMLElement>(
    `[data-worktree-project-id="${CSS.escape(popover.projectId)}"][data-worktree-badge-id="${CSS.escape(badgeId)}"]`
  );

  let left = popover.x;
  let top = popover.y;
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    left = rect.left;
    const belowTop = rect.bottom + 4;
    const aboveTop = rect.top - popH - 4;
    if (belowTop + popH > vh - pad && aboveTop >= pad) {
      top = aboveTop;
    } else {
      top = belowTop;
    }
  }

  left = Math.max(pad, Math.min(vw - popW - pad, left));
  top = Math.max(pad, Math.min(vh - popH - pad, top));
  return { top, left };
}

interface WorktreePopoverProps {
  state: AppViewState;
  popover: WorktreePopoverState | null;
  onClose: () => void;
}

export const WorktreePopover: React.FC<WorktreePopoverProps> = observer(
  ({ state, popover, onClose }) => {
    const boxRef = useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
    const [busy, setBusy] = useState(false);
    const [showCreate, setShowCreate] = useState(false);
    const [branchName, setBranchName] = useState("");
    const [baseRef, setBaseRef] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [drainError, setDrainError] = useState<string | null>(null);

    useEffect(() => {
      if (!popover) return;
      setBusy(false);
      setShowCreate(false);
      setBranchName("");
      setBaseRef("");
      setError(null);
      setDrainError(null);
      let cancelled = false;
      void triage.worktrees.getDrainErrors().then((errs) => {
        if (cancelled) return;
        const targetId = worktreePopoverBadgeId(popover);
        setDrainError(errs[targetId] ?? null);
      });
      return () => {
        cancelled = true;
      };
    }, [popover?.projectId, popover?.slotId, popover?.x, popover?.y]);

    const hasPos = pos !== null;

    const updatePos = useCallback(() => {
      if (!popover) {
        setPos(null);
        return;
      }
      const next = computeWorktreePopoverPos(popover, boxRef.current, showCreate);
      setPos((prev) =>
        prev && prev.top === next.top && prev.left === next.left ? prev : next
      );
    }, [popover, showCreate]);

    useLayoutEffect(() => {
      updatePos();
    }, [updatePos, hasPos]);

    useEffect(() => {
      if (!popover) return;
      const onPointerDown = (e: MouseEvent) => {
        if (e.target instanceof Node && boxRef.current?.contains(e.target)) return;
        const targetEl =
          e.target instanceof Element
            ? e.target
            : e.target instanceof Node
              ? e.target.parentElement
              : null;
        if (e.button === 0 && targetEl?.closest("[data-worktree-badge-id]")) {
          return;
        }
        if (!busy) onClose();
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          onClose();
        }
      };
      const onScroll = (e: Event) => {
        if (e.target instanceof Node && boxRef.current?.contains(e.target)) return;
        updatePos();
      };
      const onResize = () => updatePos();
      document.addEventListener("mousedown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("scroll", onScroll, true);
      window.addEventListener("resize", onResize);
      return () => {
        document.removeEventListener("mousedown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize);
      };
    }, [popover, busy, onClose, updatePos]);

    if (!popover || !pos) return null;

    const project = state.foldersById.get(popover.projectId);
    const ws = state.getProjectWorkspace(popover.projectId);
    const slots = state.getWorktreeSlotsForProject(popover.projectId);
    const slot: WorktreeSlotViewState | null =
      (popover.slotId ? state.worktreeSlotsById.get(popover.slotId) : null) ??
      slots[0] ??
      null;
    const activeIssue = slot?.activeIssueId ? state.getTreeNode(slot.activeIssueId) : null;
    const activeIsHiddenPrivate = Boolean(
      slot?.activeIssueId &&
        state.hidePrivate &&
        state.isEffectivelyPrivate(slot.activeIssueId)
    );
    const queue = slot ? state.getQueuedActionsForSlot(slot.id) : [];

    const handleRefresh = async () => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await triage.worktrees.refreshProjectWorktrees(popover.projectId, true);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const handlePull = async () => {
      if (!slot || busy) return;
      setBusy(true);
      setError(null);
      try {
        const res = await triage.worktrees.pullWorktree(slot.id);
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Pulled ${slot.label}: ${res.output.split("\n")[0]}` },
          4000
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const handlePush = async () => {
      if (!slot || busy) return;
      setBusy(true);
      setError(null);
      try {
        const res = await triage.worktrees.pushWorktree(slot.id);
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Pushed ${slot.label}: ${res.output.split("\n")[0]}` },
          4000
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const handleRelease = async () => {
      if (!slot || busy) return;
      setBusy(true);
      setError(null);
      try {
        await triage.worktrees.releaseWorktree(slot.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const handleCancelEntry = async (entryId: string) => {
      if (!slot || busy) return;
      setBusy(true);
      setError(null);
      try {
        await triage.worktrees.cancelQueuedAction(slot.id, entryId);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const handleMoveEntry = async (entryId: string, nextIdx: number) => {
      if (!slot || busy) return;
      setBusy(true);
      setError(null);
      try {
        await triage.worktrees.reorderQueuedAction(slot.id, entryId, nextIdx);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    const handleCreateWorktree = async () => {
      const cleanBranch = branchName.trim();
      if (!cleanBranch || busy) return;
      setBusy(true);
      setError(null);
      try {
        await triage.worktrees.createWorktree(popover.projectId, {
          branch: cleanBranch,
          baseRef: baseRef.trim() || undefined,
        });
        setBranchName("");
        setBaseRef("");
        setShowCreate(false);
        noteActions.setStatusBanner(
          state,
          { kind: "info", message: `Created worktree "${cleanBranch}"` },
          3500
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

    return createPortal(
      <div
        ref={boxRef}
        className="worktree-popover"
        role="dialog"
        aria-label="Worktree status and queue"
        style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="wt-pop-header">
          <span className="wt-pop-branch" title={slot?.worktreePath || "Primary checkout"}>
            ⎇ {slot ? slot.label : "main"}
          </span>
          {slot?.isPrimary && <span className="wt-pop-tag">Primary</span>}
          <div className="spacer" />
          <button
            type="button"
            className="wt-pop-icon-btn"
            disabled={busy}
            title="Fetch remote & refresh worktrees from git & T3"
            onClick={() => void handleRefresh()}
          >
            ↻
          </button>
          <button
            type="button"
            className="wt-pop-icon-btn"
            title="Close"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {slot?.worktreePath && (
          <div className="wt-pop-path" title={slot.worktreePath}>
            {slot.worktreePath}
          </div>
        )}

        {slot && (
          <div className="wt-pop-section">
            <div className="wt-pop-section-label">Git sync</div>
            <div className="wt-pop-sync-row">
              <span className="wt-pop-sync-status" title={slot.upstream || "No upstream tracking branch"}>
                {slot.upstream ? (
                  <>
                    <span className="wt-pop-upstream">{slot.upstream}</span>
                    {slot.aheadCount > 0 && (
                      <span className="project-wt-sync-up">↑{slot.aheadCount}</span>
                    )}
                    {slot.behindCount > 0 && (
                      <span className="project-wt-sync-down">↓{slot.behindCount}</span>
                    )}
                    {slot.aheadCount === 0 && slot.behindCount === 0 && (
                      <span className="wt-pop-sync-clean">up to date</span>
                    )}
                  </>
                ) : (
                  <span className="wt-pop-muted">No upstream branch</span>
                )}
              </span>
              <div className="wt-pop-sync-actions">
                <button
                  type="button"
                  className={`wt-pop-btn ${slot.behindCount > 0 ? "primary" : ""}`}
                  disabled={busy}
                  title="Fast-forward pull from upstream (git pull --ff-only)"
                  onClick={() => void handlePull()}
                >
                  ↓ Pull{slot.behindCount > 0 ? ` (${slot.behindCount})` : ""}
                </button>
                <button
                  type="button"
                  className="wt-pop-btn"
                  disabled={busy}
                  title="Push current branch to upstream (git push)"
                  onClick={() => void handlePush()}
                >
                  ↑ Push{slot.aheadCount > 0 ? ` (${slot.aheadCount})` : ""}
                </button>
              </div>
            </div>
            {slot.behindCount > 0 && (
              <div className="wt-pop-behind-note">
                Behind remote — Pull before starting new Implement runs.
              </div>
            )}
          </div>
        )}

        <div className="wt-pop-section">
          <div className="wt-pop-section-label">Active lock</div>
          {slot?.activeIssueId ? (
            <div className="wt-pop-active-row">
              {activeIsHiddenPrivate ? (
                <span className="wt-pop-issue-link" style={{ cursor: "default" }}>
                  <span className="wt-pop-lock-dot" />
                  <span className="wt-pop-issue-title">Private issue</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="wt-pop-issue-link"
                  title="Jump to active issue"
                  onClick={() => {
                    if (slot.activeIssueId) {
                      treeActions.revealAndSelect(state, slot.activeIssueId);
                    }
                    onClose();
                  }}
                >
                  <span className="wt-pop-lock-dot" />
                  <span className="wt-pop-issue-title">
                    {activeIssue?.title || slot.activeIssueId}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="wt-pop-btn"
                disabled={busy}
                title="Release lock (removes triage.lock.json and triggers next queued action if any)"
                onClick={() => void handleRelease()}
              >
                Unlock
              </button>
            </div>
          ) : slot?.externalLockOwner ? (
            <div className="wt-pop-active-row">
              <span className="wt-pop-issue-link" style={{ cursor: "default" }}>
                <span className="wt-pop-lock-dot" />
                <span
                  className="wt-pop-issue-title"
                  title={`Locked via triage.lock.json by ${slot.externalLockOwner}${slot.externalLockSource ? ` (${slot.externalLockSource})` : ""}`}
                >
                  External: {slot.externalLockOwner}
                </span>
              </span>
              <button
                type="button"
                className="wt-pop-btn"
                disabled={busy}
                title="Remove external triage.lock.json lock"
                onClick={() => void handleRelease()}
              >
                Unlock
              </button>
            </div>
          ) : (
            <div className="wt-pop-muted">Unlocked — ready for immediate dispatch</div>
          )}
        </div>

        <div className="wt-pop-section">
          <div className="wt-pop-section-label">Next-action queue ({queue.length})</div>
          {drainError && <div className="item-ctx-error">{drainError}</div>}
          {queue.length === 0 ? (
            <div className="wt-pop-muted">No queued actions</div>
          ) : (
            <div className="wt-pop-queue-list">
              {queue.map((entry, idx) => {
                const qItem = state.getTreeNode(entry.issueId);
                const qPrivate = Boolean(
                  state.hidePrivate && state.isEffectivelyPrivate(entry.issueId)
                );
                return (
                  <div key={entry.id} className="wt-pop-queue-row">
                    <span className="wt-pop-queue-idx">#{idx + 1}</span>
                    {qPrivate ? (
                      <span className="wt-pop-issue-link" style={{ cursor: "default" }}>
                        <span className="wt-pop-issue-title">Private issue</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="wt-pop-issue-link"
                        onClick={() => {
                          treeActions.revealAndSelect(state, entry.issueId);
                          onClose();
                        }}
                      >
                        <span className="wt-pop-issue-title">{qItem?.title || entry.issueId}</span>
                      </button>
                    )}
                    <span className="wt-pop-action-tag">{entry.actionKind}</span>
                    <button
                      type="button"
                      className="wt-pop-icon-btn"
                      disabled={busy || idx === 0}
                      title="Move up"
                      onClick={() => void handleMoveEntry(entry.id, idx - 1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="wt-pop-icon-btn"
                      disabled={busy || idx === queue.length - 1}
                      title="Move down"
                      onClick={() => void handleMoveEntry(entry.id, idx + 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="wt-pop-icon-btn danger"
                      disabled={busy}
                      title="Cancel queued action"
                      onClick={() => void handleCancelEntry(entry.id)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="wt-pop-footer">
          {!ws?.repoPath ? (
            <button
              type="button"
              className="wt-pop-btn"
              onClick={() => {
                if (project) treeActions.selectSingle(state, project.id, { openDetail: true });
                onClose();
              }}
            >
              Bind repo in Project properties…
            </button>
          ) : !showCreate ? (
            <button
              type="button"
              className="wt-pop-btn primary"
              disabled={busy}
              onClick={() => setShowCreate(true)}
            >
              + New worktree
            </button>
          ) : (
            <div className="wt-pop-create-form">
              <input
                type="text"
                className="ctx-input"
                autoFocus
                value={branchName}
                placeholder="Branch name (e.g. feat/worktree-lock)"
                disabled={busy}
                onChange={(e) => setBranchName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateWorktree();
                  }
                }}
              />
              <input
                type="text"
                className="ctx-input"
                value={baseRef}
                placeholder="Base ref (optional, e.g. main)"
                disabled={busy}
                onChange={(e) => setBaseRef(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateWorktree();
                  }
                }}
              />
              <div className="wt-pop-create-actions">
                <button
                  type="button"
                  className="wt-pop-btn"
                  disabled={busy}
                  onClick={() => setShowCreate(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="wt-pop-btn primary"
                  disabled={busy || !branchName.trim()}
                  onClick={() => void handleCreateWorktree()}
                >
                  {busy ? "Creating…" : "Create"}
                </button>
              </div>
            </div>
          )}
        </div>

        {error && <div className="item-ctx-error">{error}</div>}
      </div>,
      document.body
    );
  }
);
