import React, { useEffect, useRef } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "./AppViewState";
import { treeActions } from "./actions/tree";
import { triage } from "./facade";
import { TreeHeader } from "./components/TreeHeader";
import { DragPayload, TreePane } from "./components/TreePane";
import { BufferPane } from "./components/BufferPane";
import { DetailPane } from "./components/DetailPane";

export const App: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const dragRef = useRef<DragPayload | null>(null);
  const resizingRef = useRef(false);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!resizingRef.current) return;
      const detailW = state.detailItem ? 360 : 0;
      const raw = window.innerWidth - detailW - e.clientX;
      const clamped = Math.max(240, Math.min(window.innerWidth * 0.5, raw));
      treeActions.setBufferWidth(state, Math.round(clamped));
    };
    const onUp = () => {
      resizingRef.current = false;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [state]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        if (e.key === "Escape") activeEl?.blur();
        return;
      }

      if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        treeActions.setReviewMode(state, !state.reviewMode);
        return;
      }

      if (e.key === "Escape") {
        if (state.linkingDep) {
          e.preventDefault();
          treeActions.cancelLinkingDep(state);
          return;
        }
        if (state.reviewMode) {
          e.preventDefault();
          treeActions.setReviewMode(state, false);
          return;
        }
        if (state.detailId) {
          e.preventDefault();
          treeActions.closeDetail(state);
          return;
        }
      }

      if (state.reviewMode) {
        if (e.key === " ") {
          e.preventDefault();
          treeActions.stepReview(state, e.shiftKey ? -1 : 1);
          return;
        } else if (e.key === "ArrowDown" || e.key === "j") {
          e.preventDefault();
          treeActions.stepReview(state, 1);
          return;
        } else if (e.key === "ArrowUp" || e.key === "k") {
          e.preventDefault();
          treeActions.stepReview(state, -1);
          return;
        }
      }

      const rows = state.visibleTreeRows;
      const idx = rows.findIndex((r) => r.item.id === state.selectedId);
      const current = idx >= 0 ? rows[idx] : null;

      if (e.key === "ArrowDown" || e.key === "j") {
        e.preventDefault();
        const next = rows[Math.min(idx + 1, rows.length - 1)];
        if (next) {
          if (e.shiftKey && state.rangeAnchorId) {
            treeActions.selectRange(state, state.rangeAnchorId, next.item.id);
          } else {
            treeActions.selectSingle(state, next.item.id, Boolean(state.detailId));
          }
        }
      } else if (e.key === "ArrowUp" || e.key === "k") {
        e.preventDefault();
        const prev = rows[Math.max(idx - 1, 0)];
        if (prev) {
          if (e.shiftKey && state.rangeAnchorId) {
            treeActions.selectRange(state, state.rangeAnchorId, prev.item.id);
          } else {
            treeActions.selectSingle(state, prev.item.id, Boolean(state.detailId));
          }
        }
      } else if (e.key === "ArrowRight" && current && current.hasChildren) {
        e.preventDefault();
        treeActions.toggleCollapsed(state, current.item.id, false);
      } else if (e.key === "ArrowLeft" && current) {
        e.preventDefault();
        if (current.hasChildren && !current.isCollapsed) {
          treeActions.toggleCollapsed(state, current.item.id, true);
        } else {
          const parent = triage.storage.store.getItem(current.item.parentId);
          if (parent) {
            treeActions.selectSingle(state, parent.id, Boolean(state.detailId));
          }
        }
      } else if (e.key === "Enter" && current) {
        e.preventDefault();
        treeActions.addTreeItem(state, "", current.item.id, false, true);
      } else if (e.key === "Tab" && current) {
        e.preventDefault();
        treeActions.addTreeItem(state, "", current.item.id, true, true);
      } else if (e.key === "e" && current) {
        e.preventDefault();
        treeActions.openDetail(state, current.item.id);
        setTimeout(() => {
          const el = document.getElementById("detailTitle") as HTMLInputElement | null;
          el?.focus();
          el?.select();
        }, 0);
      } else if (e.key === "a" && current) {
        e.preventDefault();
        treeActions.toggleActiveSelected(state);
      } else if (e.key === "f" && current) {
        e.preventDefault();
        treeActions.toggleFreezeSelected(state);
      } else if (e.key === "p" && current) {
        e.preventDefault();
        treeActions.togglePrivateSelected(state);
      } else if (e.key === "b" && current) {
        e.preventDefault();
        const targetId = state.reviewMode && state.reviewId ? state.reviewId : current.item.id;
        if (state.linkingDep?.itemId === targetId) {
          treeActions.cancelLinkingDep(state);
        } else {
          treeActions.startLinkingDep(state, targetId, "depends-on");
        }
      } else if ((e.key === "Delete" || e.key === "Backspace") && state.selectedIds.size) {
        e.preventDefault();
        treeActions.deleteSelectedTreeItems(state);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [state]);

  return (
    <div className="app">
      <div className="main">
        <section className="tree-column">
          <TreeHeader state={state} />
          <TreePane state={state} dragRef={dragRef} />
        </section>

        <div
          className={`resizer ${state.bufferCollapsed ? "collapsed" : ""}`}
          title="Drag to resize buffer panel"
          onMouseDown={(e) => {
            e.preventDefault();
            resizingRef.current = true;
          }}
        />

        <BufferPane state={state} dragRef={dragRef} />
        <DetailPane state={state} />
      </div>
    </div>
  );
});
