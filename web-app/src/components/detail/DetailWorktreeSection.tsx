import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import type { AppViewState, TreeNodeViewState } from "../../AppViewState";
import { triage } from "../../facade";

export interface DetailWorktreeSectionProps {
  state: AppViewState;
  item: TreeNodeViewState;
}

export const DetailWorktreeSection: React.FC<DetailWorktreeSectionProps> = observer(
  ({ state, item }) => {
    const [wtBusy, setWtBusy] = useState(false);
    const [showNewWt, setShowNewWt] = useState(false);
    const [newWtBranch, setNewWtBranch] = useState("");
    const [wtError, setWtError] = useState<string | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const isStoredIssue = item.nodeKind === "issue";
    const enclosingProjectId = isStoredIssue ? state.getEnclosingProjectId(item.id) : null;
    const enclosingProjectWs = enclosingProjectId
      ? state.getProjectWorkspace(enclosingProjectId)
      : null;

    if (!isStoredIssue || !enclosingProjectId || !enclosingProjectWs?.repoPath) {
      return null;
    }

    const enclosingProjectWorktrees = state.getWorktreeSlotsForProject(enclosingProjectId);
    const explicitIssueWt = state.getExplicitWorktreeSlotForIssue(item.id);

    const handleBindIssueWorktree = async (slotId: string) => {
      if (wtBusy) return;
      setWtBusy(true);
      setWtError(null);
      try {
        await triage.worktrees.bindIssueWorktree(item.id, slotId || null);
      } catch (err) {
        if (mountedRef.current) {
          setWtError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) setWtBusy(false);
      }
    };

    const handleCreateIssueWorktree = async () => {
      if (!newWtBranch.trim() || wtBusy) return;
      setWtBusy(true);
      setWtError(null);
      try {
        await triage.worktrees.createWorktree(enclosingProjectId, {
          branch: newWtBranch.trim(),
          bindIssueId: item.id,
        });
        if (mountedRef.current) {
          setNewWtBranch("");
          setShowNewWt(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setWtError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) setWtBusy(false);
      }
    };

    return (
      <div>
        <span className="detail-label">Worktree</span>
        <div className="detail-wt-row">
          <select
            className="gcal-repeat-select"
            value={explicitIssueWt?.id ?? ""}
            disabled={wtBusy}
            onChange={(e) => void handleBindIssueWorktree(e.target.value)}
          >
            <option value="">
              Primary ({enclosingProjectWorktrees.find((s) => s.isPrimary)?.label ?? "main"})
            </option>
            {enclosingProjectWorktrees
              .filter((s) => !s.isPrimary)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  ⎇ {s.label}
                  {s.activeIssueId && s.activeIssueId !== item.id ? " (locked)" : ""}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="detail-chip"
            disabled={wtBusy}
            onClick={() => setShowNewWt((prev) => !prev)}
          >
            {showNewWt ? "Cancel" : "+ New…"}
          </button>
        </div>
        {showNewWt && (
          <div className="detail-meta-add" style={{ marginTop: 6 }}>
            <input
              type="text"
              value={newWtBranch}
              placeholder="new branch (e.g. feat/my-fix)"
              disabled={wtBusy}
              onChange={(e) => setNewWtBranch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreateIssueWorktree();
                }
              }}
            />
            <button
              type="button"
              className="detail-chip"
              disabled={wtBusy || !newWtBranch.trim()}
              onClick={() => void handleCreateIssueWorktree()}
            >
              {wtBusy ? "Creating…" : "Create & Bind"}
            </button>
          </div>
        )}
        {wtError && <div className="item-ctx-error">{wtError}</div>}
      </div>
    );
  }
);
