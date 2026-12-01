import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { DoneIcon, RejectIcon, SparklesIcon } from "./Icons";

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

export const ArchiveSettledModal: React.FC<ArchiveSettledModalProps> = observer(
  ({ state, open, onClose }) => {
    const candidates = state.archivableSettledItems;
    const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());

    useEffect(() => {
      if (open) {
        setExcludedIds(new Set());
      }
    }, [open]);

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

    const selectedCandidates = useMemo(
      () => candidates.filter((c) => !excludedIds.has(c.item.id)),
      [candidates, excludedIds]
    );

    if (!open) return null;

    const doneCount = selectedCandidates.filter((c) => c.item.isDone).length;
    const rejectedCount = selectedCandidates.filter((c) => c.item.isRejected).length;
    const nestedTotal = selectedCandidates.reduce((acc, c) => acc + c.nestedCount, 0);
    const selectedCount = selectedCandidates.length;

    const headline =
      doneCount > 0 && rejectedCount === 0
        ? doneCount === 1
          ? "One more checked off!"
          : `${doneCount} wins ready to sweep!`
        : doneCount > 0
          ? `Nice progress — ${doneCount} done, ${rejectedCount} trimmed`
          : selectedCount === 1
            ? "Ready to clear this rejected item?"
            : `Ready to clear ${selectedCount} settled items?`;

    const toggleCandidate = (id: string) => {
      setExcludedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    const handleConfirm = () => {
      if (selectedCount === 0) return;
      treeActions.archiveItems(
        state,
        selectedCandidates.map((c) => c.item.id)
      );
      onClose();
    };

    return createPortal(
      <div
        className="archive-modal-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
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
            <p className="archive-modal-sub">
              Move finished items out of your active tree and into the Archive. Nothing is deleted
              — you can browse or restore them anytime.
            </p>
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
              {nestedTotal > 0 && (
                <span className="archive-stat-pill nested">
                  +{nestedTotal} sub-item{nestedTotal === 1 ? "" : "s"}
                </span>
              )}
            </div>
          </div>

          <div className="archive-modal-list">
            {candidates.map(({ item, chain, nestedCount }) => {
              const checked = !excludedIds.has(item.id);
              return (
                <label
                  key={item.id}
                  className={`archive-modal-row ${checked ? "" : "unchecked"}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleCandidate(item.id)}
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
          </div>

          <div className="archive-modal-footer">
            <button type="button" className="tandem-btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="tandem-btn primary archive-confirm-btn"
              disabled={selectedCount === 0}
              onClick={handleConfirm}
            >
              <SparklesIcon />
              <span>
                Archive {selectedCount} item{selectedCount === 1 ? "" : "s"}
              </span>
            </button>
          </div>
        </div>
      </div>,
      document.body
    );
  }
);
