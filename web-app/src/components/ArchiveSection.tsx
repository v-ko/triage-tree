import React, { useMemo, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { ArchiveBoxIcon, DoneIcon, RejectIcon, SnowflakeIcon } from "./Icons";

function formatShortDate(iso: string): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  const now = new Date();
  const sameYear = dt.getFullYear() === now.getFullYear();
  return dt.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

export const ArchiveSection: React.FC<{
  state: AppViewState;
  sectionRef?: React.RefObject<HTMLElement>;
}> = observer(({ state, sectionRef }) => {
  const [query, setQuery] = useState("");
  const allRows = state.archivedTreeRows;
  const rootCount = useMemo(
    () => allRows.filter((r) => r.isRootArchived).length,
    [allRows]
  );

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allRows;
    return allRows.filter(
      (r) =>
        r.item.title.toLowerCase().includes(q) ||
        r.chain.some((c) => c.toLowerCase().includes(q)) ||
        r.item.description.toLowerCase().includes(q)
    );
  }, [allRows, query]);

  return (
    <section ref={sectionRef} className="archive-section" aria-label="Archive">
      <div className="archive-section-header">
        <span className="archive-section-icon">
          <ArchiveBoxIcon />
        </span>
        <span className="archive-section-title">Archive</span>
        <span className="archive-section-count">{rootCount}</span>
        {allRows.length > 5 && (
          <input
            type="text"
            className="archive-search-input"
            value={query}
            placeholder="Filter archive…"
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        <div className="spacer" />
        <button
          type="button"
          className="panel-close-btn"
          title="Hide archive"
          onClick={() => treeActions.toggleShowArchive(state, false)}
        >
          ×
        </button>
      </div>

      {allRows.length === 0 ? (
        <div className="archive-empty">
          Archive is empty. Mark items Done or Rejected and use{" "}
          <strong>Archive Settled</strong> above to sweep them here.
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="archive-empty">No archived items match "{query}".</div>
      ) : (
        <div className="archive-list">
          {filteredRows.map(({ item, depth, chain, isRootArchived }) => {
            const isSelected = state.selectedIds.has(item.id);
            const dateStr = formatShortDate(item.archivedAt || item.createdAt);
            return (
              <div
                key={`arch-${item.id}`}
                className={`archive-row ${item.isDone ? "is-done" : ""} ${
                  item.isRejected ? "is-rejected" : ""
                } ${isSelected ? "selected" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  treeActions.selectArchiveItem(state, item.id);
                }}
              >
                <div className="archive-row-gutter" aria-hidden="true" />
                <div
                  className="archive-row-main"
                  style={{ paddingLeft: `${12 + depth * 24}px` }}
                >
                  <span
                    className={`archive-row-status ${
                      item.isDone
                        ? "done"
                        : item.isRejected
                          ? "rejected"
                          : item.isFrozenSelf
                            ? "frozen"
                            : "other"
                    }`}
                    title={
                      item.isDone
                        ? "Done"
                        : item.isRejected
                          ? "Rejected"
                          : item.isFrozenSelf
                            ? "Frozen"
                            : "Archived"
                    }
                  >
                    {item.isDone ? (
                      <DoneIcon />
                    ) : item.isRejected ? (
                      <RejectIcon />
                    ) : item.isFrozenSelf ? (
                      <SnowflakeIcon />
                    ) : (
                      <ArchiveBoxIcon />
                    )}
                  </span>

                  <span className="archive-row-title" title={item.title}>
                    {item.title}
                  </span>

                  {isRootArchived && chain.length > 0 && (
                    <span className="archive-row-chain" title={chain.join(" › ")}>
                      {chain.join(" › ")}
                    </span>
                  )}

                  <div className="spacer" />

                  {item.lastAssigneeName && (
                    <span className="archive-row-assignee" title={`Assigned to ${item.lastAssigneeName}`}>
                      {item.lastAssigneeName}
                    </span>
                  )}

                  {isRootArchived && dateStr && (
                    <span className="archive-row-date" title={item.archivedAt || item.createdAt}>
                      {dateStr}
                    </span>
                  )}

                  <div className="archive-row-actions">
                    {isRootArchived && (
                      <button
                        type="button"
                        className="archive-action-btn restore"
                        title="Restore to active tree"
                        onClick={(e) => {
                          e.stopPropagation();
                          treeActions.setArchivedState(state, item.id, false);
                        }}
                      >
                        ↩ Restore
                      </button>
                    )}
                    <button
                      type="button"
                      className="archive-action-btn delete"
                      title="Delete permanently"
                      onClick={(e) => {
                        e.stopPropagation();
                        treeActions.deleteItem(state, item.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
