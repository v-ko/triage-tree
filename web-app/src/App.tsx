import React, { useEffect, useRef } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "./AppViewState";
import { treeActions } from "./actions/tree";
import { noteActions } from "./actions/notes";
import { tandemActions } from "./actions/tandem";
import { kanbanActions } from "./actions/kanban";
import {
  copyItemRefsToClipboard,
  getPasteTargetParentId,
  getSelectedCopyIds,
  pasteTextAsChildItems,
} from "./actions/clipboard";
import { isCopyShortcut } from "./model/itemRef";
import {
  isNewItemShortcut,
  isSaveShortcut,
  matchesLetterKey,
  parseDigitShortcut,
} from "./model/shortcuts";
import { isRedoShortcut, isUndoShortcut } from "./model/undoHistory";
import { triage } from "./facade";
import { TreeHeader } from "./components/TreeHeader";
import { KanbanBoard } from "./components/KanbanBoard";
import { DragPayload, TreePane } from "./components/TreePane";
import { BufferPane } from "./components/BufferPane";
import { PriorityPane } from "./components/PriorityPane";
import { DetailPane } from "./components/DetailPane";
import { LinkOverlay } from "./components/LinkOverlay";
import type { OverlayLink, OverlayLinkKind } from "./services/LinkOverlayService";

export const App: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const mainRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragPayload | null>(null);
  const resizingRef = useRef<null | "buffer" | "kanban">(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!resizingRef.current) return;
      if (resizingRef.current === "buffer") {
        const raw = window.innerWidth - e.clientX;
        const clamped = Math.max(240, Math.min(window.innerWidth * 0.45, raw));
        treeActions.setBufferWidth(state, Math.round(clamped));
        triage.linkOverlay.notifyLayoutChanged();
      } else if (resizingRef.current === "kanban") {
        // TreeHeader is 40px tall at the top of .tree-column
        const raw = e.clientY - 40;
        const clamped = Math.max(120, Math.min(window.innerHeight * 0.65, raw));
        kanbanActions.setKanbanHeight(state, Math.round(clamped));
        triage.linkOverlay.notifyLayoutChanged();
      }
    };
    const onUp = () => {
      resizingRef.current = null;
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
      // Never let browser native Save Page (Ctrl+S / Cmd+S) trigger anywhere on the page
      if (isSaveShortcut(e)) {
        e.preventDefault();
        return;
      }

      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName;
      const isTextEditable =
        tag === "TEXTAREA" ||
        Boolean(activeEl?.isContentEditable) ||
        (tag === "INPUT" &&
          !["range", "checkbox", "radio", "button", "submit", "reset", "color", "file"].includes(
            (activeEl as HTMLInputElement).type?.toLowerCase() || ""
          ));
      const isFormControl = isTextEditable || tag === "INPUT" || tag === "SELECT";

      if (isTextEditable) {
        if (e.key === "Escape") activeEl?.blur();
        return;
      }

      if (isUndoShortcut(e)) {
        e.preventDefault();
        tandemActions.undo(state);
        return;
      }
      if (isRedoShortcut(e)) {
        e.preventDefault();
        tandemActions.redo(state);
        return;
      }

      if (isCopyShortcut(e)) {
        const nativeSelection = window.getSelection()?.toString() ?? "";
        if (nativeSelection.length > 0) return;
        const copyIds = getSelectedCopyIds(state);
        if (copyIds.length > 0) {
          e.preventDefault();
          void copyItemRefsToClipboard(state, copyIds);
          return;
        }
      }

      if (isFormControl) {
        if (e.key === "Escape") activeEl?.blur();
        return;
      }

      // Never intercept browser/OS modifier shortcuts (Ctrl+F, Ctrl+P, Ctrl+R, Alt+Arrow, etc.)
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (matchesLetterKey(e, "r")) {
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
        if (state.selectedSuggestionId) {
          e.preventDefault();
          tandemActions.setSelectedSuggestion(state, null);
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
        } else if (e.key === "ArrowDown" || matchesLetterKey(e, "j")) {
          e.preventDefault();
          treeActions.stepReview(state, 1);
          return;
        } else if (e.key === "ArrowUp" || matchesLetterKey(e, "k")) {
          e.preventDefault();
          treeActions.stepReview(state, -1);
          return;
        }
      }

      const rows = state.visibleTreeRows;
      const idx = rows.findIndex((r) => r.item.id === state.selectedId);
      const current = idx >= 0 ? rows[idx] : null;
      const digit = parseDigitShortcut(e);

      if (e.key === "ArrowDown" || matchesLetterKey(e, "j")) {
        e.preventDefault();
        const next = rows[Math.min(idx + 1, rows.length - 1)];
        if (next) {
          if (e.shiftKey && state.rangeAnchorId) {
            treeActions.selectRange(state, state.rangeAnchorId, next.item.id);
          } else {
            treeActions.selectSingle(state, next.item.id);
          }
        }
      } else if (e.key === "ArrowUp" || matchesLetterKey(e, "k")) {
        e.preventDefault();
        const prev = rows[Math.max(idx - 1, 0)];
        if (prev) {
          if (e.shiftKey && state.rangeAnchorId) {
            treeActions.selectRange(state, state.rangeAnchorId, prev.item.id);
          } else {
            treeActions.selectSingle(state, prev.item.id);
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
          const parent = triage.storage.store.getNode(current.item.parentId);
          if (parent) {
            treeActions.selectSingle(state, parent.id);
          }
        }
      } else if (isNewItemShortcut(e)) {
        e.preventDefault();
        treeActions.addTreeItem(
          state,
          "",
          current ? current.item.id : null,
          Boolean(current),
          true
        );
      } else if (matchesLetterKey(e, "e") && current) {
        e.preventDefault();
        treeActions.openDetail(state, current.item.id);
        setTimeout(() => {
          const el = document.getElementById("detailTitle") as HTMLInputElement | null;
          el?.focus();
          el?.select();
        }, 0);
      } else if (matchesLetterKey(e, "a") && current) {
        e.preventDefault();
        treeActions.togglePeriodicSelected(state);
      } else if (matchesLetterKey(e, "f") && current) {
        e.preventDefault();
        treeActions.toggleFreezeSelected(state);
      } else if (matchesLetterKey(e, "h") && current) {
        e.preventDefault();
        treeActions.toggleHotSelected(state);
      } else if (matchesLetterKey(e, "p") && current) {
        e.preventDefault();
        treeActions.togglePrivateSelected(state);
      } else if (matchesLetterKey(e, "b") && current) {
        e.preventDefault();
        const targetId = state.reviewMode && state.reviewId ? state.reviewId : current.item.id;
        if (state.linkingDep?.itemId === targetId) {
          treeActions.cancelLinkingDep(state);
        } else {
          treeActions.startLinkingDep(state, targetId, "depends-on");
        }
      } else if (digit !== null && current) {
        e.preventDefault();
        treeActions.setImportanceSelected(state, digit === 0 ? null : digit);
      } else if (
        (e.key === "Delete" || e.key === "Backspace") &&
        (state.selectedIds.size > 0 || (state.reviewMode && Boolean(state.reviewId)))
      ) {
        e.preventDefault();
        const bufferItem = state.selectedBufferItem;
        if (bufferItem) {
          if (state.bufferCollapsed || bufferItem.isArchivedSelf) return;
          if (bufferItem.nodeKind === "note") noteActions.deleteNote(state, bufferItem.id);
          else if (!state.hidePrivate || !bufferItem.isPrivateSelf) {
            treeActions.deleteItem(state, bufferItem.id);
          }
        } else if (state.reviewMode && state.reviewId) {
          treeActions.deleteItem(state, state.reviewId);
        } else {
          treeActions.deleteSelectedTreeItems(state);
        }
      }
    };

    const onPaste = (e: ClipboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        activeEl?.isContentEditable ||
        document.querySelector(".modal-backdrop")
      ) {
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text.trim()) return;
      e.preventDefault();
      pasteTextAsChildItems(state, text, getPasteTargetParentId(state));
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("paste", onPaste);
    };
  }, [state]);

  // Derive declarative cross-pane OverlayLinks purely from state (zero DOM coupling)
  const overlayLinks: OverlayLink[] = [];
  if (!state.bufferCollapsed) {
    // Count how many suggestions claim each buffer entity so collisions fall back to standalone cards
    const inlineClaimCounts = new Map<string, number>();
    for (const r of state.resolvedSuggestions) {
      const id = r.treeInspection.inlineBufferEntityId;
      if (id) inlineClaimCounts.set(id, (inlineClaimCounts.get(id) ?? 0) + 1);
    }

    for (const r of state.resolvedSuggestions) {
      const sid = r.suggestion.id;
      const firstTree = r.treeInspection.targets[0];
      if (!firstTree) continue;

      const treeKind: OverlayLinkKind =
        firstTree.kind === "delete"
          ? "tree-delete"
          : firstTree.kind === "move"
            ? "move"
            : firstTree.kind === "update"
              ? "tree-update"
              : "tree-insert";

      const inlineId = r.treeInspection.inlineBufferEntityId;
      const isInline = Boolean(inlineId && inlineClaimCounts.get(inlineId) === 1);

      if (isInline && inlineId) {
        // Inline suggestion lives directly on the buffer card/pill: one clean arrow to the tree slot
        overlayLinks.push({
          id: `${sid}:inline`,
          groupId: sid,
          from: { pane: "buffer", key: `${sid}:left` },
          to: { pane: "left", key: sid },
          kind: treeKind,
          routing: "cross-pane",
        });
      } else {
        // Standalone suggestion card connector + center-to-center arrows from any consumed buffer items
        overlayLinks.push({
          id: `${sid}:left`,
          groupId: sid,
          from: { pane: "buffer", key: `${sid}:left` },
          to: { pane: "left", key: sid },
          kind: treeKind,
          routing: "cross-pane",
        });
        for (const srcId of r.treeInspection.bufferSourceIds) {
          overlayLinks.push({
            id: `${sid}:move-src:${srcId}`,
            groupId: sid,
            from: { pane: "buffer", key: `src:${srcId}` },
            to: { pane: "left", key: sid },
            kind: "move",
            routing: "cross-pane",
          });
        }
      }
    }
  }

  const activeSuggestionId = state.hoveredSuggestionId ?? state.selectedSuggestionId;

  return (
    <div className="app">
      <div ref={mainRef} className="main">
        <section className="tree-column">
          <TreeHeader state={state} />
          <KanbanBoard state={state} dragRef={dragRef} />
          {!state.kanbanCollapsed && (
            <div
              className="h-resizer"
              title="Drag to resize Kanban height"
              onMouseDown={(e) => {
                e.preventDefault();
                resizingRef.current = "kanban";
              }}
            />
          )}
          <TreePane state={state} dragRef={dragRef} />
          <DetailPane state={state} />
        </section>

        <div
          className={`resizer ${state.sidePaneCollapsed ? "collapsed" : ""}`}
          title="Drag to resize side panel"
          onMouseDown={(e) => {
            e.preventDefault();
            resizingRef.current = "buffer";
          }}
        />

        <BufferPane state={state} dragRef={dragRef} />
        <PriorityPane state={state} dragRef={dragRef} />

        <LinkOverlay
          service={triage.linkOverlay}
          containerRef={mainRef}
          links={overlayLinks}
          activeGroupId={activeSuggestionId}
        />
      </div>
    </div>
  );
});
