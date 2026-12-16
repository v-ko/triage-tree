import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, type ArchivableSettledAgent } from "../AppViewState";
import { archiveSettled } from "../procedures/archive";
import { noteActions } from "../actions/notes";
import { formatEuroDateTime } from "../model/dateFormat";
import { CheckMarkIcon, DoneIcon, RejectIcon, SparklesIcon } from "./Icons";

interface ArchiveSettledModalProps {
  state: AppViewState;
  open: boolean;
  onClose: () => void;
}

const CONFETTI_PIECES = [
  { x: -120, y: -64, rot: -42, color: "#34b876", delay: 0 },
  { x: -86, y: -92, rot: 28, color: "#f59e0b", delay: 30 },
  { x: -48, y: -102, rot: -64, color: "#4a90e2", delay: 15 },
  { x: -12, y: -108, rot: 54, color: "#ec6b8a", delay: 45 },
  { x: 22, y: -104, rot: -30, color: "#2ea96c", delay: 10 },
  { x: 58, y: -94, rot: 68, color: "#f59e0b", delay: 35 },
  { x: 96, y: -76, rot: -52, color: "#6c8ce6", delay: 20 },
  { x: 124, y: -52, rot: 36, color: "#34b876", delay: 50 },
  { x: -104, y: -22, rot: 75, color: "#9b7be6", delay: 40 },
  { x: 108, y: -16, rot: -70, color: "#ec6b8a", delay: 25 },
  { x: -66, y: -56, rot: 18, color: "#2ea96c", delay: 55 },
  { x: 70, y: -50, rot: -22, color: "#f59e0b", delay: 45 },
];

function computeDropDestinationLabel(
  state: AppViewState,
  candidate: ArchivableSettledAgent,
  selectedItemIdSet: ReadonlySet<string>
): string | null {
  const firstArchivedIdx = candidate.ancestorIds.findIndex((id) => selectedItemIdSet.has(id));
  if (firstArchivedIdx < 0) return null;
  for (let i = firstArchivedIdx - 1; i >= 0; i -= 1) {
    const folder = state.foldersById.get(candidate.ancestorIds[i]);
    if (folder) {
      return `${folder.title} lobby`;
    }
  }
  return "Buffer";
}

export const ArchiveSettledModal: React.FC<ArchiveSettledModalProps> = observer(
  ({ state, open, onClose }) => {
    const itemCandidates = state.archivableSettledItems;
    const agentCandidates = state.archivableSettledAgents;
    const [excludedItemIds, setExcludedItemIds] = useState<Set<string>>(() => new Set());
    const [excludedAgentIds, setExcludedAgentIds] = useState<Set<string>>(() => new Set());
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
      if (open) {
        setExcludedItemIds(new Set());
        setExcludedAgentIds(new Set());
        setSubmitting(false);
      }
    }, [open]);

    useEffect(() => {
      if (!open) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !submitting) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      };
      document.addEventListener("keydown", onKeyDown, true);
      return () => document.removeEventListener("keydown", onKeyDown, true);
    }, [open, submitting, onClose]);

    const selectedItems = useMemo(
      () => itemCandidates.filter((c) => !excludedItemIds.has(c.item.id)),
      [itemCandidates, excludedItemIds]
    );
    const selectedAgents = useMemo(
      () => agentCandidates.filter((c) => !excludedAgentIds.has(c.agent.id)),
      [agentCandidates, excludedAgentIds]
    );
    const leftAgents = useMemo(
      () => agentCandidates.filter((c) => excludedAgentIds.has(c.agent.id)),
      [agentCandidates, excludedAgentIds]
    );
    const selectedItemIdSet = useMemo(
      () => new Set(selectedItems.map((c) => c.item.id)),
      [selectedItems]
    );

    if (!open) return null;

    const doneCount = selectedItems.filter((c) => c.item.isDone).length;
    const rejectedCount = selectedItems.filter((c) => c.item.isRejected).length;
    const nestedTotal = selectedItems.reduce((acc, c) => acc + c.nestedCount, 0);
    const agentCount = selectedAgents.length;
    const selectedCount = selectedItems.length + agentCount;
    const orgTotal = state.orgActivityTotal;
    const orgBreakdown = state.orgActivityBreakdown;
    const hasListCandidates = itemCandidates.length > 0 || agentCandidates.length > 0;
    const canConfirm = selectedCount > 0 || orgTotal > 0;
    const lastSettledTitle = state.orgStatsLastSettledAt
      ? `Last settled: ${formatEuroDateTime(state.orgStatsLastSettledAt)}`
      : undefined;

    const headline =
      selectedCount === 0
        ? !hasListCandidates && orgTotal > 0
          ? orgTotal === 1
            ? "1 organization action logged"
            : `${orgTotal} organization actions logged`
          : "Nothing selected to archive"
        : selectedItems.length === 0 && agentCount > 0
          ? agentCount === 1
            ? "1 settled agent ready to archive"
            : `${agentCount} settled agents ready to archive`
          : doneCount > 0 && rejectedCount === 0
            ? doneCount === 1
              ? "One more checked off!"
              : `${doneCount} wins ready to sweep!`
            : doneCount > 0
              ? `Nice progress — ${doneCount} done, ${rejectedCount} trimmed`
              : selectedItems.length === 1
                ? "Ready to clear this rejected item?"
                : `Ready to clear ${selectedItems.length} settled items?`;

    const subtitle =
      !hasListCandidates && orgTotal > 0
        ? "No finished items to archive right now. Review what you organized since the last settle, or reset the counters to start a fresh cycle."
        : agentCandidates.length > 0
          ? "Move finished items to the Archive and archive settled agents in T3. Uncheck an agent to leave it — if its issue is archived, it drops to the enclosing lobby."
          : "Move finished items out of your active tree and into the Archive. Nothing is deleted — you can browse or restore them anytime.";

    const toggleItemCandidate = (id: string) => {
      setExcludedItemIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    const toggleAgentCandidate = (id: string) => {
      setExcludedAgentIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    const handleConfirm = async () => {
      if (!canConfirm || submitting) return;
      setSubmitting(true);
      try {
        const res = await archiveSettled(
          state,
          selectedItems.map((c) => c.item.id),
          selectedAgents.map((c) => c.agent.id),
          leftAgents.map((c) => c.agent.id)
        );
        if (res.failedAgents.length > 0) {
          const names = res.failedAgents.map((f) => f.name).join(", ");
          noteActions.setStatusBanner(
            state,
            {
              kind: "error",
              message: `Could not archive agent${res.failedAgents.length === 1 ? "" : "s"} in T3 (${names}): ${res.failedAgents[0].error}`,
            },
            7000
          );
        }
        onClose();
      } finally {
        setSubmitting(false);
      }
    };

    const confirmLabel = submitting
      ? selectedCount > 0
        ? "Archiving…"
        : "Settling…"
      : selectedCount === 0 && orgTotal > 0
        ? !hasListCandidates
          ? "Settle & reset"
          : "Reset org stats"
        : selectedItems.length > 0 && agentCount > 0
          ? `Archive ${selectedItems.length} item${selectedItems.length === 1 ? "" : "s"} & ${agentCount} agent${agentCount === 1 ? "" : "s"}`
          : agentCount > 0
            ? `Archive ${agentCount} agent${agentCount === 1 ? "" : "s"}`
            : `Archive ${selectedItems.length} item${selectedItems.length === 1 ? "" : "s"}`;

    const showSectionHeaders = itemCandidates.length > 0 && agentCandidates.length > 0;

    return createPortal(
      <div
        className="archive-modal-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !submitting) onClose();
        }}
      >
        <div
          className="archive-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="archiveSettledTitle"
        >
          <div className="archive-modal-hero">
            <div className="archive-confetti-stage" aria-hidden="true">
              {CONFETTI_PIECES.map((p, idx) => (
                <span
                  key={idx}
                  className="archive-confetti-piece"
                  style={
                    {
                      "--tx": `${p.x}px`,
                      "--ty": `${p.y}px`,
                      "--rot": `${p.rot}deg`,
                      "--bg": p.color,
                      "--delay": `${p.delay}ms`,
                    } as React.CSSProperties
                  }
                />
              ))}
            </div>
            <div className="archive-modal-emblem">
              <SparklesIcon />
            </div>
            <h2 id="archiveSettledTitle" className="archive-modal-title">
              {headline}
            </h2>
            <p className="archive-modal-sub">{subtitle}</p>
            <div className="archive-modal-pills">
              {doneCount > 0 && (
                <span className="archive-stat-pill done">
                  <DoneIcon />
                  <span>{doneCount} done</span>
                </span>
              )}
              {rejectedCount > 0 && (
                <span className="archive-stat-pill rejected">
                  <RejectIcon />
                  <span>{rejectedCount} rejected</span>
                </span>
              )}
              {agentCount > 0 && (
                <span className="archive-stat-pill agent">
                  <CheckMarkIcon />
                  <span>
                    {agentCount} agent{agentCount === 1 ? "" : "s"}
                  </span>
                </span>
              )}
              {nestedTotal > 0 && (
                <span className="archive-stat-pill nested">
                  +{nestedTotal} sub-item{nestedTotal === 1 ? "" : "s"}
                </span>
              )}
            </div>
          </div>

          {orgTotal > 0 && (
            <div
              className="archive-org-summary"
              data-testid="archive-org-summary"
              title={lastSettledTitle}
            >
              <div className="archive-org-summary-header">
                <span className="archive-org-summary-title">Organized since last settle</span>
                <span className="archive-org-summary-total" data-testid="archive-org-total">
                  {orgTotal} {orgTotal === 1 ? "action" : "actions"}
                </span>
              </div>
              <div className="archive-org-pills">
                {orgBreakdown.map((entry) => (
                  <span
                    key={entry.category}
                    className={`archive-org-pill cat-${entry.category}`}
                    data-org-category={entry.category}
                    title={entry.label}
                  >
                    <span className="archive-org-pill-count">{entry.count}</span>
                    <span className="archive-org-pill-label">{entry.shortLabel}</span>
                  </span>
                ))}
              </div>
            </div>
          )}

          {hasListCandidates && (
            <div className="archive-modal-list">
              {showSectionHeaders && (
                <div className="archive-modal-section-label">
                  Items ({selectedItems.length}/{itemCandidates.length})
                </div>
              )}
              {itemCandidates.map(({ item, chain, nestedCount }) => {
                const checked = !excludedItemIds.has(item.id);
                return (
                  <label
                    key={item.id}
                    className={`archive-modal-row ${checked ? "" : "unchecked"}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={submitting}
                      onChange={() => toggleItemCandidate(item.id)}
                    />
                    <span
                      className={`archive-row-status ${item.isDone ? "done" : "rejected"}`}
                      title={item.isDone ? "Done" : "Rejected"}
                    >
                      {item.isDone ? <DoneIcon /> : <RejectIcon />}
                    </span>
                    <span className="archive-modal-row-text">
                      <span className="archive-modal-row-title">{item.title}</span>
                      {chain.length > 0 && (
                        <span className="archive-modal-row-chain">{chain.join(" › ")}</span>
                      )}
                    </span>
                    {nestedCount > 0 && (
                      <span className="archive-modal-nested-tag">+{nestedCount}</span>
                    )}
                  </label>
                );
              })}

              {showSectionHeaders && (
                <div className="archive-modal-section-label">
                  Settled agents ({agentCount}/{agentCandidates.length})
                </div>
              )}
              {agentCandidates.map((cand) => {
                const { agent, chain } = cand;
                const checked = !excludedAgentIds.has(agent.id);
                const dropTarget = !checked
                  ? computeDropDestinationLabel(state, cand, selectedItemIdSet)
                  : null;
                return (
                  <label
                    key={agent.id}
                    className={`archive-modal-row archive-modal-agent-row ${checked ? "" : "unchecked"}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={submitting}
                      onChange={() => toggleAgentCandidate(agent.id)}
                    />
                    <span
                      className="archive-row-status agent"
                      title="Settled agent"
                    >
                      <CheckMarkIcon />
                    </span>
                    <span className="archive-modal-row-text">
                      <span className="archive-modal-row-title">
                        {agent.name || "Untitled agent"}
                      </span>
                      {chain.length > 0 && (
                        <span className="archive-modal-row-chain">{chain.join(" › ")}</span>
                      )}
                    </span>
                    {checked ? (
                      <span className="archive-modal-agent-tag archive">
                        {agent.archived ? "Remove" : "Archive in T3"}
                      </span>
                    ) : dropTarget ? (
                      <span
                        className="archive-modal-agent-tag lobby"
                        title={`Assigned issue is archived — agent will drop to ${dropTarget}`}
                      >
                        → {dropTarget}
                      </span>
                    ) : (
                      <span className="archive-modal-agent-tag leave">Leave</span>
                    )}
                  </label>
                );
              })}
            </div>
          )}

          <div className="archive-modal-footer">
            <button
              type="button"
              className="tandem-btn"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="tandem-btn primary archive-confirm-btn"
              disabled={!canConfirm || submitting}
              onClick={() => void handleConfirm()}
            >
              <SparklesIcon />
              <span>{confirmLabel}</span>
            </button>
          </div>
        </div>
      </div>,
      document.body
    );
  }
);
