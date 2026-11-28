import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { DropPosition, treeActions } from "../actions/tree";
import { triage } from "../facade";
import { ActiveIcon, BlockedIcon, SnowflakeIcon } from "./Icons";
import { DependencyArrowsOverlay } from "./DependencyArrowsOverlay";

export interface DragPayload {
  source: "tree" | "buffer";
  ids: string[];
}

interface TreePaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

export const TreePane: React.FC<TreePaneProps> = observer(({ state, dragRef }) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const rangeSelectingRef = useRef(false);
  const gutterDeselectIdRef = useRef<string | null>(null);
  const [dropState, setDropState] = useState<{
    id: string | null;
    position: DropPosition;
  } | null>(null);
  const [newRootTitle, setNewRootTitle] = useState("");
  const [inlineDraft, setInlineDraft] = useState("");

  useEffect(() => {
    const onUp = () => {
      rangeSelectingRef.current = false;
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  useEffect(() => {
    if (state.editingId) {
      const item = state.itemsById.get(state.editingId);
      setInlineDraft(item ? item.title : "");
    }
  }, [state.editingId]);

  useEffect(() => {
    if (state.reviewMode && state.reviewId) {
      requestAnimationFrame(() => {
        const el = paneRef.current?.querySelector(".row.review-current");
        if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    }
  }, [state.reviewMode, state.reviewId]);

  const rows = state.visibleTreeRows;
  const singleSelectedItem =
    state.selectedIds.size === 1
      ? rows.find((r) => state.selectedIds.has(r.item.id))?.item ?? null
      : null;
  const focalId = state.focalItemId;
  const focalBlockerSet = new Set(focalId ? state.getDependsOnIds(focalId) : []);
  const focalDependantSet = new Set(focalId ? state.getDependantIds(focalId) : []);
  const linking = state.linkingDep;

  const rootMostSelection = (clickedId: string): string[] => {
    if (!state.selectedIds.has(clickedId)) return [clickedId];
    const ordered = rows.map((r) => r.item.id).filter((id) => state.selectedIds.has(id));
    return ordered.filter(
      (id) => !ordered.some((other) => other !== id && triage.storage.store.isDescendant(other, id))
    );
  };

  return (
    <div ref={stageRef} className="tree-stage">
      <div
        ref={paneRef}
        id="treePane"
        tabIndex={0}
        className={`tree-pane ${state.reviewMode ? "review-mode" : ""} ${
          linking ? `linking-mode linking-${linking.mode}` : ""
        } ${dropState && dropState.id === null ? "drop-empty" : ""}`}
        onDragOver={(e) => {
          if (!dragRef.current) return;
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
            treeActions.moveItemsToTree(state, dragRef.current.ids, null, "after");
          }
          dragRef.current = null;
          setDropState(null);
        }}
        onClick={(e) => {
          if (
            e.target === paneRef.current ||
            (e.target as HTMLElement).classList.contains("empty-drop-hint")
          ) {
            if (linking) {
              treeActions.cancelLinkingDep(state);
            } else if (!state.reviewMode) {
              treeActions.clearSelection(state);
            }
          }
        }}
      >
        {rows.map((r, idx) => {
          const {
            item,
            depth,
            effFrozen,
            effPrivate,
            isBlocked,
            blockerCount,
            hasChildren,
            isCollapsed,
          } = r;
          const isSel = state.selectedIds.has(item.id);
          const isReviewCurrent = state.reviewMode && state.reviewId === item.id;
          const isEditing = state.editingId === item.id;
          const isFocalBlocker = focalBlockerSet.has(item.id);
          const isFocalNext = focalDependantSet.has(item.id);
          const isLinkingSource = linking?.itemId === item.id;
          const isLinkingCandidate = Boolean(linking && linking.itemId !== item.id);
          const dropClass =
            dropState && dropState.id === item.id ? `drop-${dropState.position}` : "";

          const activeUntil = item.metadata["active-until"];
          const frozenUntil = item.metadata["frozen-until"];
          const allBlockers = state
            .getDependsOnIds(item.id)
            .filter((id) => !(state.hidePrivate && state.isEffectivelyPrivate(id)));

          const depTooltip =
            allBlockers.length > 0
              ? `Blocked by: ${allBlockers
                  .map((id) => state.itemsById.get(id)?.title || id)
                  .join(", ")}\nClick to pick another blocker`
              : blockerCount > 0
                ? "Blocked by hidden private item\nClick to pick another blocker"
                : "Add blocker (click, then pick an item in the tree)";

          return (
            <div
              key={item.id}
              data-id={item.id}
              className={[
                `row depth-${depth}`,
                isSel && !isReviewCurrent ? "selected" : "",
                isReviewCurrent ? "review-current" : "",
                effFrozen && !item.isFrozenRipened ? "is-frozen" : "",
                effPrivate ? "is-private" : "",
                isBlocked ? "is-blocked" : "",
                item.isDone ? "is-done" : "",
                isFocalBlocker ? "is-dep-blocker" : "",
                isFocalNext ? "is-dep-next" : "",
                isLinkingSource ? "is-linking-source" : "",
                isLinkingCandidate ? "is-linking-candidate" : "",
                dropClass,
              ]
                .filter(Boolean)
                .join(" ")}
              onMouseEnter={() => {
                if (isLinkingCandidate || isFocalBlocker || isFocalNext) {
                  treeActions.setHoveredDepId(state, item.id);
                }
              }}
              onMouseLeave={() => {
                if (state.hoveredDepId === item.id) {
                  treeActions.setHoveredDepId(state, null);
                }
              }}
              onDragOver={(e) => {
                const drag = dragRef.current;
                if (!drag) return;
                if (drag.source === "tree") {
                  if (
                    drag.ids.includes(item.id) ||
                    drag.ids.some((id) => triage.storage.store.isDescendant(id, item.id))
                  ) {
                    return;
                  }
                }
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                const rect = e.currentTarget.getBoundingClientRect();
                const relY = (e.clientY - rect.top) / rect.height;
                const pos: DropPosition = relY < 0.25 ? "before" : relY > 0.75 ? "after" : "into";
                setDropState((prev) =>
                  prev && prev.id === item.id && prev.position === pos
                    ? prev
                    : { id: item.id, position: pos }
                );
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (dragRef.current && dropState && dropState.id === item.id) {
                  treeActions.moveItemsToTree(
                    state,
                    dragRef.current.ids,
                    item.id,
                    dropState.position
                  );
                }
                dragRef.current = null;
                setDropState(null);
              }}
            >
              {/* Left Excel-like selection gutter */}
              <div
                className="row-select-col"
                title="Click or drag to select rows"
                onMouseDown={(e) => {
                  if (linking) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.shiftKey && state.rangeAnchorId) {
                    gutterDeselectIdRef.current = null;
                    treeActions.selectRange(state, state.rangeAnchorId, item.id);
                  } else if (e.ctrlKey || e.metaKey) {
                    gutterDeselectIdRef.current = null;
                    treeActions.toggleSelect(state, item.id);
                  } else {
                    const alreadyOnlySelected =
                      !state.reviewMode &&
                      state.selectedId === item.id &&
                      state.selectedIds.size === 1;
                    gutterDeselectIdRef.current = alreadyOnlySelected ? item.id : null;
                    rangeSelectingRef.current = true;
                    if (!alreadyOnlySelected) {
                      treeActions.selectSingle(state, item.id, false);
                    }
                  }
                }}
                onMouseEnter={() => {
                  if (rangeSelectingRef.current && state.rangeAnchorId) {
                    if (gutterDeselectIdRef.current && gutterDeselectIdRef.current !== item.id) {
                      gutterDeselectIdRef.current = null;
                    }
                    treeActions.selectRange(state, state.rangeAnchorId, item.id);
                  }
                }}
                onClick={(e) => {
                  if (linking) return;
                  e.stopPropagation();
                  if (gutterDeselectIdRef.current === item.id) {
                    gutterDeselectIdRef.current = null;
                    treeActions.clearSelection(state);
                  }
                }}
              >
                {isSel ? "✓" : String(idx + 1)}
              </div>

              {/* Draggable item main area */}
              <div
                className="row-main"
                style={{ paddingLeft: `${12 + depth * 30}px` }}
                draggable={!isEditing && !linking}
                onDragStart={(e) => {
                  if (isEditing || linking) {
                    e.preventDefault();
                    return;
                  }
                  const moving = rootMostSelection(item.id);
                  dragRef.current = { source: "tree", ids: moving };
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", moving.join(","));
                }}
                onDragEnd={() => {
                  dragRef.current = null;
                  setDropState(null);
                }}
                onClick={(e) => {
                  if (isEditing) return;
                  if (linking) {
                    e.stopPropagation();
                    treeActions.applyLinkingDep(state, item.id, e.shiftKey);
                    return;
                  }
                  if (e.shiftKey && state.rangeAnchorId && !state.reviewMode) {
                    treeActions.selectRange(state, state.rangeAnchorId, item.id);
                  } else if ((e.ctrlKey || e.metaKey) && !state.reviewMode) {
                    treeActions.toggleSelect(state, item.id);
                  } else if (
                    !state.reviewMode &&
                    state.selectedId === item.id &&
                    state.selectedIds.size === 1
                  ) {
                    treeActions.clearSelection(state);
                  } else {
                    treeActions.selectSingle(state, item.id, true);
                  }
                }}
              >
                <div className={isReviewCurrent ? "review-title-line" : "normal-title-line"}>
                  <span
                    className={`chevron ${hasChildren ? "" : "leaf"}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      treeActions.toggleCollapsed(state, item.id);
                    }}
                  >
                    {isCollapsed ? "▸" : "▾"}
                  </span>

                  {isEditing ? (
                    <input
                      className="inline-input"
                      autoFocus
                      value={inlineDraft}
                      placeholder="Item title…"
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setInlineDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          treeActions.finishInlineEdit(state, item.id, inlineDraft, false);
                          paneRef.current?.focus();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          treeActions.finishInlineEdit(state, item.id, inlineDraft, true);
                          paneRef.current?.focus();
                        }
                      }}
                      onBlur={() => {
                        treeActions.finishInlineEdit(state, item.id, inlineDraft, false);
                      }}
                    />
                  ) : (
                    <span
                      className="row-title"
                      onClick={(e) => {
                        if (linking || e.shiftKey || e.ctrlKey || e.metaKey) return;
                        if (state.selectedId === item.id && state.selectedIds.size === 1) {
                          e.stopPropagation();
                          treeActions.startInlineEdit(state, item.id);
                        }
                      }}
                      onDoubleClick={(e) => {
                        if (linking) return;
                        e.stopPropagation();
                        treeActions.startInlineEdit(state, item.id);
                      }}
                    >
                      {item.title}
                    </span>
                  )}

                  {!isReviewCurrent && item.notes.trim() && (
                    <span className="note-hint" title={item.notes}>
                      ≡
                    </span>
                  )}

                  <button
                    type="button"
                    data-dep-badge="true"
                    className={[
                      "dep-toggle",
                      blockerCount > 0 ? "has-blockers" : "",
                      isLinkingSource ? "linking-active" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    title={depTooltip}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (linking && linking.itemId === item.id) {
                        treeActions.cancelLinkingDep(state);
                        return;
                      }
                      if (linking) {
                        treeActions.applyLinkingDep(state, item.id, e.shiftKey);
                        return;
                      }
                      treeActions.startLinkingDep(state, item.id, "depends-on");
                    }}
                  >
                    <BlockedIcon />
                  </button>

                  <button
                    type="button"
                    className={`active-toggle ${item.isActiveSelf ? "active" : ""} ${
                      item.isActiveRipened ? "ripened" : ""
                    }`}
                    title={
                      item.isActiveSelf
                        ? item.isActiveRipened
                          ? `Active period ripened (${activeUntil}) — click to renew 14d`
                          : `Active until ${activeUntil} (click to clear)`
                        : "Mark active (14 days)"
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      treeActions.toggleActiveItem(state, item.id);
                    }}
                  >
                    <ActiveIcon />
                    {item.isActiveSelf && activeUntil && <span>{activeUntil}</span>}
                  </button>

                  <button
                    type="button"
                    className={`freeze-toggle ${item.isFrozenSelf ? "active" : ""} ${
                      item.isFrozenRipened ? "ripened" : ""
                    }`}
                    title={
                      item.isFrozenSelf
                        ? frozenUntil
                          ? `Frozen until ${frozenUntil} (click to unfreeze)`
                          : "Frozen (click to unfreeze)"
                        : "Freeze branch"
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      treeActions.toggleFreezeItem(state, item.id);
                    }}
                  >
                    <SnowflakeIcon />
                    {item.isFrozenSelf && frozenUntil && <span>{frozenUntil}</span>}
                  </button>
                </div>

                {isReviewCurrent && item.notes.trim() && (
                  <div className="review-notes">{item.notes}</div>
                )}
              </div>
            </div>
          );
        })}

        {/* Quiet inline add row */}
        <div className="tree-add-row">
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
        </div>

        {rows.length === 0 && (
          <div className="empty-drop-hint">
            Tree is empty. Type above to add an item, or drag cards in from the Buffer panel on the
            right.
          </div>
        )}
      </div>

      <DependencyArrowsOverlay state={state} stageRef={stageRef} paneRef={paneRef} />
    </div>
  );
});
