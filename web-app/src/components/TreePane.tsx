import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { DropPosition, treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import { tandemActions } from "../actions/tandem";
import { triage } from "../facade";
import { TREE_ROOT_ID } from "../model/TaskItem";
import {
  classifyVerticalVisibility,
  domRectToSimple,
  observeDomViewport,
} from "../services/LinkOverlayService";
import { ArchiveSection } from "./ArchiveSection";
import { AssignNewAgentMenu, type ItemContextMenuState } from "./AssignNewAgentMenu";
import { DependencyArrowsOverlay } from "./DependencyArrowsOverlay";
import { TomatoIcon } from "./Icons";
import { LinkContextMenu, type LinkContextMenuState } from "./LinkContextMenu";
import { ResourceNoteRow } from "./ResourceNoteRow";
import { TreeRow } from "./TreeRow";
import { WorktreeContextMenu, type WorktreeContextMenuState } from "./WorktreeContextMenu";
import { WorktreeLinksOverlay } from "./WorktreeLinksOverlay";
import {
  WorktreePopover,
  worktreePopoverBadgeId,
  type WorktreePopoverState,
} from "./WorktreePopover";

export interface DragPayload {
  source: "tree" | "buffer" | "note" | "buffer-note" | "agent" | "human" | "priority";
  ids: string[];
  sourceParentId?: string;
  uri?: string;
  title?: string;
}

interface TreePaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

interface TreeSlotInfo {
  suggestionId: string;
  titles: string[];
  depth: number;
  kind: "insert" | "move";
}

export const TreePane: React.FC<TreePaneProps> = observer(({ state, dragRef }) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const addRowRef = useRef<HTMLDivElement>(null);
  const archiveRef = useRef<HTMLElement>(null);
  const prevShowArchiveRef = useRef<boolean>(state.showArchive);
  const rangeSelectingRef = useRef(false);
  const gutterDeselectIdRef = useRef<string | null>(null);
  const paneBgMouseDownRef = useRef(false);
  const [dropState, setDropState] = useState<{
    id: string | null;
    position: DropPosition;
    fork?: boolean;
  } | null>(null);
  const [newRootTitle, setNewRootTitle] = useState("");
  const [ctxMenu, setCtxMenu] = useState<ItemContextMenuState | null>(null);
  const [linkCtxMenu, setLinkCtxMenu] = useState<LinkContextMenuState | null>(null);
  const [wtPopover, setWtPopover] = useState<WorktreePopoverState | null>(null);
  const [wtCtxMenu, setWtCtxMenu] = useState<WorktreeContextMenuState | null>(null);
  const scrollRequest = state.treeScrollRequest;

  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!pane || !scrollRequest) return;
    const row = pane.querySelector<HTMLElement>(
      `.row[data-id="${CSS.escape(scrollRequest.itemId)}"]`
    );
    if (!row) return;
    if (scrollRequest.focusTree) pane.focus({ preventScroll: true });

    // Measure after ancestor expansion and any DetailPane resize have committed.
    const viewportTop = pane.getBoundingClientRect().top + pane.clientTop;
    const viewportHeight = pane.clientHeight - (addRowRef.current?.offsetHeight ?? 0);
    if (viewportHeight <= 0) return;
    const rect = row.getBoundingClientRect();
    if (rect.top >= viewportTop && rect.bottom <= viewportTop + viewportHeight) return;

    // Center clipped rows in the space above the sticky add row. For an
    // oversized row, align its top so the start of the row is visible.
    const offset = Math.max(0, (viewportHeight - rect.height) / 2);
    pane.scrollTo({ top: pane.scrollTop + rect.top - viewportTop - offset, behavior: "instant" });
  }, [scrollRequest]);

  useEffect(() => {
    const onUp = () => {
      rangeSelectingRef.current = false;
      const pendingId = gutterDeselectIdRef.current;
      if (pendingId !== null) {
        window.setTimeout(() => {
          if (gutterDeselectIdRef.current === pendingId && !rangeSelectingRef.current) {
            gutterDeselectIdRef.current = null;
          }
        }, 0);
      }
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  useEffect(() => {
    if (state.showArchive && !prevShowArchiveRef.current) {
      requestAnimationFrame(() => {
        archiveRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
    prevShowArchiveRef.current = state.showArchive;
  }, [state.showArchive]);

  useEffect(() => {
    if (state.reviewMode && state.reviewId) {
      requestAnimationFrame(() => {
        const el = paneRef.current?.querySelector(".row.review-current");
        if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    }
  }, [state.reviewMode, state.reviewId]);

  const rows = state.visibleTreeRows;
  const resolvedSuggestions = state.resolvedSuggestions;
  const activeSuggestionId = state.hoveredSuggestionId ?? state.selectedSuggestionId;
  const singleSelectedItem =
    state.selectedIds.size === 1
      ? rows.find((r) => state.selectedIds.has(r.item.id))?.item ?? null
      : null;
  const focalId = state.focalItemId;
  const focalBlockerSet = new Set(focalId ? state.getDependsOnIds(focalId) : []);
  const focalDependantSet = new Set(focalId ? state.getDependantIds(focalId) : []);
  const linking = state.linkingDep;

  // Map each Suggestion's tree insertion/move targets to visual preview slots
  const slotsAfterRowIdx = new Map<number, TreeSlotInfo[]>();
  const rootSlots: TreeSlotInfo[] = [];
  const collapsedTargetRowBySuggestion = new Map<string, string>();
  const rowIndexById = new Map<string, number>();
  rows.forEach((r, i) => rowIndexById.set(r.item.id, i));

  const findVisibleAncestorRowId = (startId: string): string | null => {
    let curId: string | undefined = startId;
    const seen = new Set<string>();
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      if (rowIndexById.has(curId)) return curId;
      curId =
        state.getTreeNode(curId)?.parentId ?? state.agentsById.get(curId)?.parentId;
    }
    return null;
  };

  for (const r of resolvedSuggestions) {
    const firstTarget = r.treeInspection.targets[0];
    if (!firstTarget) continue;
    if (firstTarget.kind !== "insert" && firstTarget.kind !== "move") {
      const anchorId = findVisibleAncestorRowId(firstTarget.itemIds[0]);
      if (anchorId) collapsedTargetRowBySuggestion.set(r.suggestion.id, anchorId);
      continue;
    }
    const slotTitles =
      firstTarget.kind === "move"
        ? firstTarget.titles
        : [...r.treeInspection.createdTitles, ...r.treeInspection.movedTitles];
    if (firstTarget.parentId === TREE_ROOT_ID) {
      rootSlots.push({
        suggestionId: r.suggestion.id,
        titles: slotTitles,
        depth: 0,
        kind: firstTarget.kind,
      });
      continue;
    }
    const parentIdx = rowIndexById.get(firstTarget.parentId);
    if (parentIdx !== undefined) {
      const parentRow = rows[parentIdx];
      if (parentRow.isCollapsed) {
        collapsedTargetRowBySuggestion.set(r.suggestion.id, parentRow.item.id);
      } else {
        let endIdx = parentIdx;
        while (endIdx + 1 < rows.length && rows[endIdx + 1].depth > parentRow.depth) {
          endIdx++;
        }
        const list = slotsAfterRowIdx.get(endIdx) ?? [];
        list.push({
          suggestionId: r.suggestion.id,
          titles: slotTitles,
          depth: parentRow.depth + 1,
          kind: firstTarget.kind,
        });
        slotsAfterRowIdx.set(endIdx, list);
      }
    } else {
      const visibleAnc = findVisibleAncestorRowId(firstTarget.parentId);
      if (visibleAnc) collapsedTargetRowBySuggestion.set(r.suggestion.id, visibleAnc);
    }
  }

  const collapsedTargetRef = useRef(collapsedTargetRowBySuggestion);
  collapsedTargetRef.current = collapsedTargetRowBySuggestion;

  // Register TreePane as "left" AnchorProvider in LinkOverlayService
  useEffect(() => {
    return triage.linkOverlay.registerProvider("left", {
      getViewportRect: () => {
        const pane = paneRef.current;
        return pane ? domRectToSimple(pane.getBoundingClientRect()) : null;
      },
      measureAnchor: (targetKey: string) => {
        const pane = paneRef.current;
        if (!pane) return null;
        const vp = domRectToSimple(pane.getBoundingClientRect());
        const slot = pane.querySelector<HTMLElement>(
          `.tree-tandem-slot[data-suggestion-id="${CSS.escape(targetKey)}"]`
        );
        if (slot) {
          const rect = domRectToSimple(slot.getBoundingClientRect());
          return {
            rect,
            visibility: classifyVerticalVisibility(rect, vp),
            attachSide: "center",
          };
        }
        const fallbackRowId = collapsedTargetRef.current.get(targetKey);
        if (fallbackRowId) {
          const row = pane.querySelector<HTMLElement>(
            `.row[data-id="${CSS.escape(fallbackRowId)}"]`
          );
          if (row) {
            const rect = domRectToSimple(row.getBoundingClientRect());
            const vis = classifyVerticalVisibility(rect, vp);
            return {
              rect,
              visibility: vis === "visible" ? "collapsed" : vis,
              attachSide: "center",
            };
          }
        }
        return null;
      },
      onLayoutInvalidated: (cb) => observeDomViewport(paneRef.current, cb),
      revealAnchor: (targetKey: string) => {
        const pane = paneRef.current;
        if (!pane) return;
        const slot = pane.querySelector<HTMLElement>(
          `.tree-tandem-slot[data-suggestion-id="${CSS.escape(targetKey)}"]`
        );
        const target =
          slot ??
          (() => {
            const id = collapsedTargetRef.current.get(targetKey);
            return id
              ? pane.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(id)}"]`)
              : null;
          })();
        if (!target) return;
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        const accent = triage.theme.readCssVar("--accent", "#3d9970");
        target.animate(
          [{ outline: `2px solid ${accent}` }, { outline: "2px solid transparent" }],
          { duration: 1100, easing: "ease-out" }
        );
      },
    });
  }, []);

  useEffect(() => {
    triage.linkOverlay.notifyLayoutChanged();
  }, [rows.length, resolvedSuggestions.length, state.notesById.size, state.agentsById.size]);

  const rootMostSelection = (clickedId: string): string[] => {
    if (!state.selectedIds.has(clickedId)) return [clickedId];
    const ordered = rows.map((r) => r.item.id).filter((id) => state.selectedIds.has(id));
    return ordered.filter(
      (id) => !ordered.some((other) => other !== id && state.isDescendant(other, id))
    );
  };

  const focusedImpCount = rows.filter(
    (r) =>
      !r.inPeriodicTemplate &&
      r.item.nodeKind === "issue" &&
      (r.item.isReady ||
        r.item.isReviewNeeded ||
        r.item.isQaNeeded ||
        state.isNodeInProgress(r.item)) &&
      !r.item.isDone &&
      !r.item.isRejected &&
      r.item.importance !== null
  ).length;
  const fallbackImpCount = rows.filter(
    (r) =>
      !r.inPeriodicTemplate &&
      !r.item.isPeriodicSelf &&
      (r.item.nodeKind === "issue" || r.item.nodeKind === "folder") &&
      !r.effFrozen &&
      !r.item.isDone &&
      !r.item.isRejected &&
      r.item.importance !== null
  ).length;
  const rescaleCount = focusedImpCount > 0 ? focusedImpCount : fallbackImpCount;
  const rescaleLabel = focusedImpCount > 0 ? "focused" : "non-frozen";

  const renderSlot = (slot: TreeSlotInfo, key: string) => (
    <div
      key={key}
      data-suggestion-id={slot.suggestionId}
      className={`tree-tandem-slot ${slot.kind === "move" ? "move" : ""} ${
        activeSuggestionId === slot.suggestionId ? "active" : ""
      }`}
      style={{ paddingLeft: `${46 + 12 + slot.depth * 30}px` }}
      onMouseEnter={() => tandemActions.setHoveredSuggestion(state, slot.suggestionId)}
      onMouseLeave={() => {
        if (state.hoveredSuggestionId === slot.suggestionId) {
          tandemActions.setHoveredSuggestion(state, null);
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        tandemActions.setSelectedSuggestion(state, slot.suggestionId);
      }}
    >
      <span className="tree-tandem-slot-plus">{slot.kind === "move" ? "→" : "+"}</span>
      <span className="tree-tandem-slot-label">{slot.titles.join(" · ")}</span>
    </div>
  );

  return (
    <div ref={stageRef} className="tree-stage">
      <div className="tree-col-header">
        <div className="tree-col-hdr-gutter" />
        <div className="tree-col-hdr-main">
          <span>Item</span>
          <label
            className="col-combine-toggle"
            title="Switch between separate Leeway + Importance columns and a combined stacked Priority column"
          >
            <input
              type="checkbox"
              checked={state.combinePriorityColumn}
              onChange={(e) =>
                treeActions.setCombinePriorityColumn(state, e.target.checked)
              }
            />
            <span>Priority col</span>
          </label>
        </div>
        <div
          className="tree-col-hdr-tomatoes"
          title="Tomatoes logged (30-min work increments)"
        >
          <TomatoIcon className="tree-col-hdr-tomato-icon" />
        </div>
        {state.combinePriorityColumn ? (
          <div className="tree-col-hdr-priority">
            <span title="Stacked Leeway + Importance sliders with live Priority score">
              Priority
            </span>
            <button
              type="button"
              className="col-norm-btn"
              disabled={rescaleCount < 2}
              title={
                rescaleCount >= 2
                  ? `Spread ${rescaleCount} ${rescaleLabel} items incrementally in log-space (click again to widen)`
                  : "Rate at least 2 open items to spread"
              }
              onClick={() => treeActions.rescaleImportances(state)}
            >
              Spread
            </button>
          </div>
        ) : (
          <>
            <div
              className="tree-col-hdr-phase"
              title="Leeway & periodic cadence scaled to the Horizon in the top menubar"
            >
              <span>Leeway</span>
            </div>
            <div className="tree-col-hdr-importance">
              <span>Importance</span>
              <button
                type="button"
                className="col-norm-btn"
                disabled={rescaleCount < 2}
                title={
                  rescaleCount >= 2
                    ? `Spread ${rescaleCount} ${rescaleLabel} items incrementally in log-space (click again to widen)`
                    : "Rate at least 2 open items to spread"
                }
                onClick={() => treeActions.rescaleImportances(state)}
              >
                Spread
              </button>
            </div>
          </>
        )}
      </div>

      <div
        ref={paneRef}
        id="treePane"
        tabIndex={0}
        className={`tree-pane ${state.reviewMode ? "review-mode" : ""} ${
          linking ? `linking-mode linking-${linking.mode}` : ""
        } ${dropState && dropState.id === null ? "drop-empty" : ""}`}
        onDragOver={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.source === "agent" || drag.source === "human") return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDropState({ id: null, position: "after" });
        }}
        onDragLeave={(e) => {
          if (e.target === paneRef.current) setDropState(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (dragRef.current) {
            if (dragRef.current.source === "agent" || dragRef.current.source === "human") {
              // Agents must be dropped onto a Project, Issue, or Buffer
            } else if (dragRef.current.source === "note") {
              for (const nid of dragRef.current.ids) {
                noteActions.reparentNote(state, nid, TREE_ROOT_ID);
              }
            } else if (dragRef.current.source === "buffer-note") {
              for (const nid of dragRef.current.ids) {
                noteActions.moveBufferNoteToTree(state, nid, null, "after");
              }
            } else {
              treeActions.moveItemsToTree(state, dragRef.current.ids, null, "after");
            }
          }
          dragRef.current = null;
          setDropState(null);
        }}
        onMouseDownCapture={(e) => {
          paneBgMouseDownRef.current =
            e.target === paneRef.current ||
            (e.target as HTMLElement).classList.contains("empty-drop-hint");
        }}
        onClick={(e) => {
          const startedOnBg = paneBgMouseDownRef.current;
          paneBgMouseDownRef.current = false;
          if (!startedOnBg) return;
          if (
            e.target === paneRef.current ||
            (e.target as HTMLElement).classList.contains("empty-drop-hint")
          ) {
            if (linking) {
              treeActions.cancelLinkingDep(state);
            } else {
              treeActions.clearSelection(state);
            }
          }
        }}
      >
        {rows.map((r, idx) => (
          <React.Fragment key={r.item.id}>
            <TreeRow
              state={state}
              row={r}
              rowIndex={idx}
              dragRef={dragRef}
              dropState={dropState}
              setDropState={setDropState}
              paneRef={paneRef}
              rangeSelectingRef={rangeSelectingRef}
              gutterDeselectIdRef={gutterDeselectIdRef}
              isFocalBlocker={focalBlockerSet.has(r.item.id)}
              isFocalNext={focalDependantSet.has(r.item.id)}
              rootMostSelection={rootMostSelection}
              onOpenContextMenu={(menu) => {
                setLinkCtxMenu(null);
                setWtPopover(null);
                setWtCtxMenu(null);
                setCtxMenu(menu);
              }}
              openWorktreeBadgeId={
                wtPopover && wtPopover.projectId === r.item.id
                  ? worktreePopoverBadgeId(wtPopover)
                  : null
              }
              onOpenWorktreePopover={(pop) => {
                setCtxMenu(null);
                setLinkCtxMenu(null);
                setWtCtxMenu(null);
                setWtPopover((prev) =>
                  prev &&
                  prev.projectId === pop.projectId &&
                  worktreePopoverBadgeId(prev) === worktreePopoverBadgeId(pop)
                    ? null
                    : pop
                );
              }}
              onOpenWorktreeContextMenu={(menu) => {
                setCtxMenu(null);
                setLinkCtxMenu(null);
                setWtPopover(null);
                setWtCtxMenu(menu);
              }}
            />
            {!r.isCollapsed &&
              (state.attachmentNotesByParentId.get(r.item.id) || []).map((note) => (
                <ResourceNoteRow
                  key={`note-${note.id}`}
                  state={state}
                  note={note}
                  depth={r.depth + 1}
                  dragRef={dragRef}
                  onOpenLinkContextMenu={(menu) => {
                    setCtxMenu(null);
                    setLinkCtxMenu(menu);
                  }}
                />
              ))}
            {slotsAfterRowIdx
              .get(idx)
              ?.map((slot) => renderSlot(slot, `slot-${slot.suggestionId}`))}
          </React.Fragment>
        ))}

        {(state.attachmentNotesByParentId.get(TREE_ROOT_ID) || []).map((note) => (
          <ResourceNoteRow
            key={`root-note-${note.id}`}
            state={state}
            note={note}
            depth={0}
            dragRef={dragRef}
            onOpenLinkContextMenu={(menu) => {
              setCtxMenu(null);
              setLinkCtxMenu(menu);
            }}
          />
        ))}

        {rootSlots.map((slot) => renderSlot(slot, `root-slot-${slot.suggestionId}`))}

        {/* Quiet inline add row */}
        <div ref={addRowRef} className="tree-add-row">
          <div className="tree-add-gutter">+</div>
          <input
            className="tree-add-input"
            value={newRootTitle}
            placeholder={
              singleSelectedItem
                ? `Add child to "${singleSelectedItem.title}"…`
                : rows.length
                  ? "Add item…"
                  : "Add first item, or drag from Buffer…"
            }
            onChange={(e) => setNewRootTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && newRootTitle.trim()) {
                e.preventDefault();
                treeActions.addTreeItem(
                  state,
                  newRootTitle.trim(),
                  singleSelectedItem ? singleSelectedItem.id : null,
                  Boolean(singleSelectedItem),
                  false,
                  false
                );
                setNewRootTitle("");
              }
            }}
          />
          <div className="row-tomatoes-col disabled" />
          {state.combinePriorityColumn ? (
            <div className="row-priority-col" />
          ) : (
            <>
              <div className="row-phase-col" />
              <div className="row-importance-col" />
            </>
          )}
        </div>

        {rows.length === 0 && (
          <div className="empty-drop-hint">
            Tree is empty. Type above or drag items from Buffer.
          </div>
        )}

        {state.showArchive && <ArchiveSection state={state} sectionRef={archiveRef} />}
      </div>

      <DependencyArrowsOverlay state={state} stageRef={stageRef} paneRef={paneRef} />
      <WorktreeLinksOverlay state={state} stageRef={stageRef} paneRef={paneRef} />
      <AssignNewAgentMenu state={state} menu={ctxMenu} onClose={() => setCtxMenu(null)} />
      <LinkContextMenu state={state} menu={linkCtxMenu} onClose={() => setLinkCtxMenu(null)} />
      <WorktreePopover state={state} popover={wtPopover} onClose={() => setWtPopover(null)} />
      <WorktreeContextMenu state={state} menu={wtCtxMenu} onClose={() => setWtCtxMenu(null)} />
    </div>
  );
});
