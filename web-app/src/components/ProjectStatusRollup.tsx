import React, { useLayoutEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, CollapsedChildStatusEntry } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { computeStatusRollupGrid, type IssueStatus } from "../model/TaskItem";
import { renderStatusGlyph, STATUS_LABELS, statusCssKey } from "./StatusMenuButton";

interface ProjectStatusRollupProps {
  state: AppViewState;
  entries: readonly CollapsedChildStatusEntry[];
  linking: boolean;
}

const ROLLUP_BOX_HEIGHT = 28;

export const ProjectStatusRollup: React.FC<ProjectStatusRollupProps> = observer(
  ({ state, entries, linking }) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [boxW, setBoxW] = useState<number>(0);

    useLayoutEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const measure = () => {
        const nextW = Math.floor(el.clientWidth);
        setBoxW((prev) => (prev === nextW ? prev : nextW));
      };
      measure();

      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    const effectiveW = boxW > 0 ? boxW : 240;
    const layout = computeStatusRollupGrid(entries.length, effectiveW, ROLLUP_BOX_HEIGHT);

    if (entries.length === 0) return null;

    if (layout.compact) {
      const groups: Array<{ status: IssueStatus; items: CollapsedChildStatusEntry[] }> = [];
      for (const entry of entries) {
        const last = groups[groups.length - 1];
        if (last && last.status === entry.status) {
          last.items.push(entry);
        } else {
          groups.push({ status: entry.status, items: [entry] });
        }
      }

      return (
        <div
          ref={containerRef}
          className="project-status-rollup is-compact"
          data-count={entries.length}
          data-layout="compact"
        >
          <div className="project-status-compact">
            {groups.map((g) => {
              const cssKey = statusCssKey(g.status);
              const label = STATUS_LABELS[g.status];
              const preview = g.items
                .slice(0, 6)
                .map((x) => x.title || "Untitled")
                .join(", ");
              const more = g.items.length > 6 ? `, +${g.items.length - 6} more` : "";
              return (
                <button
                  key={cssKey}
                  type="button"
                  className={`project-status-compact-pill state-${cssKey}`}
                  title={`${g.items.length} ${label}: ${preview}${more}`}
                  aria-label={`${g.items.length} ${label}`}
                  onMouseDown={(e) => {
                    if (!linking) e.stopPropagation();
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    if (linking) return;
                    e.stopPropagation();
                    treeActions.revealAndSelect(state, g.items[0].id, { focusTree: true });
                  }}
                >
                  <span className="project-status-compact-icon">
                    {g.status === "" ? (
                      <span className="project-status-dot" />
                    ) : (
                      renderStatusGlyph(g.status)
                    )}
                  </span>
                  <span className="project-status-compact-count">{g.items.length}</span>
                </button>
              );
            })}
          </div>
        </div>
      );
    }

    const densityClass =
      layout.size <= 10 ? "is-tiny" : layout.rows >= 2 ? "is-multi" : "is-single";

    return (
      <div
        ref={containerRef}
        className="project-status-rollup"
        data-count={entries.length}
        data-rows={layout.rows}
        data-cols={layout.cols}
        data-size={layout.size}
      >
        <div
          className={`project-status-grid ${densityClass}`}
          style={{
            gridTemplateColumns: `repeat(${layout.cols}, ${layout.size}px)`,
            gridTemplateRows: `repeat(${layout.rows}, ${layout.size}px)`,
            gap: `${layout.gap}px`,
          }}
        >
          {entries.map((entry) => {
            const cssKey = statusCssKey(entry.status);
            const iconPx =
              entry.status === ""
                ? Math.max(4, Math.round(layout.size * 0.5))
                : Math.max(5, Math.round(layout.size * 0.68));
            const label = STATUS_LABELS[entry.status];
            return (
              <button
                key={entry.id}
                type="button"
                className={`project-status-chip state-${cssKey} ${entry.frozen ? "is-frozen" : ""}`}
                style={
                  {
                    width: `${layout.size}px`,
                    height: `${layout.size}px`,
                    "--chip-icon-size": `${iconPx}px`,
                  } as React.CSSProperties
                }
                title={`${entry.title || "Untitled"} — ${label}${entry.frozen ? " (Frozen)" : ""}`}
                aria-label={`${entry.title || "Untitled"}: ${label}`}
                onMouseDown={(e) => {
                  if (!linking) e.stopPropagation();
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  if (linking) return;
                  e.stopPropagation();
                  treeActions.revealAndSelect(state, entry.id, { focusTree: true });
                }}
              >
                {entry.status === "" ? (
                  <span className="project-status-dot" />
                ) : (
                  renderStatusGlyph(entry.status)
                )}
              </button>
            );
          })}
        </div>
      </div>
    );
  }
);
