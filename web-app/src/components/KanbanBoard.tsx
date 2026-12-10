import React, { useLayoutEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { kanbanActions } from "../actions/kanban";
import { treeActions } from "../actions/tree";
import { computeAutoCollapsedKanbanColumns } from "../model/kanbanLayout";
import { isSaveShortcut } from "../model/shortcuts";
import { CollapseColumnIcon, DoneIcon, ExpandColumnIcon } from "./Icons";
import { DragPayload } from "./TreePane";

type KanbanDrag =
  | { kind: "column"; colId: string }
  | { kind: "card"; cardId: string; fromColId: string };

interface KanbanBoardProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

export const KanbanBoard: React.FC<KanbanBoardProps> = observer(({ state, dragRef: externalDragRef }) => {
  const dragRef = useRef<KanbanDrag | null>(null);
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [recentExpandedIds, setRecentExpandedIds] = useState<string[]>([]);
  const [colDrop, setColDrop] = useState<{
    colId: string;
    position: "before" | "after";
  } | null>(null);
  const [cardDrop, setCardDrop] = useState<{
    colId: string;
    cardId: string | null;
    position: "before" | "after";
  } | null>(null);

  const [addingCol, setAddingCol] = useState(false);
  const [newColTitle, setNewColTitle] = useState("");
  const [cardDrafts, setCardDrafts] = useState<Record<string, string>>({});

  const [editingColId, setEditingColId] = useState<string | null>(null);
  const [editingColTitle, setEditingColTitle] = useState("");
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [editingCardTitle, setEditingCardTitle] = useState("");

  useLayoutEffect(() => {
    if (state.kanbanCollapsed) return;
    const el = columnsRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.clientWidth);
      setContainerWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state.kanbanCollapsed]);

  if (state.kanbanCollapsed) return null;

  const columns = state.kanbanColumns;
  const cardsByCol = state.kanbanCardsByColumnId;
  const autoCollapsedIds = computeAutoCollapsedKanbanColumns(
    columns.map((c) => c.id),
    state.collapsedKanbanColumnIds,
    containerWidth,
    recentExpandedIds
  );

  const handleCollapseColumn = (colId: string) => {
    if (editingColId === colId) setEditingColId(null);
    setRecentExpandedIds((prev) => prev.filter((id) => id !== colId));
    kanbanActions.toggleColumnCollapsed(state, colId, true);
  };

  const handleExpandColumn = (colId: string) => {
    setRecentExpandedIds((prev) => [colId, ...prev.filter((id) => id !== colId)]);
    if (state.collapsedKanbanColumnIds.has(colId)) {
      kanbanActions.toggleColumnCollapsed(state, colId, false);
    }
  };

  const getExternalTaskIds = (): string[] => {
    const ext = externalDragRef.current;
    if (!ext) return [];
    if (ext.source !== "priority" && ext.source !== "tree") return [];
    return ext.ids.filter((id) => state.itemsById.has(id));
  };

  const clearDrag = () => {
    dragRef.current = null;
    setColDrop(null);
    setCardDrop(null);
  };

  const commitNewCol = () => {
    const clean = newColTitle.trim();
    if (clean) {
      kanbanActions.addColumn(state, clean);
    }
    setNewColTitle("");
    setAddingCol(false);
  };

  const commitColRename = (colId: string) => {
    const clean = editingColTitle.trim();
    if (clean) kanbanActions.renameColumn(state, colId, clean);
    setEditingColId(null);
  };

  const commitCardRename = (cardId: string) => {
    const clean = editingCardTitle.trim();
    if (clean) kanbanActions.renameCard(state, cardId, clean);
    setEditingCardId(null);
  };

  return (
    <section
      className="kanban-pane"
      style={{ height: `${state.kanbanHeight}px` }}
      aria-label="Kanban board"
    >
      <div className="kanban-columns" ref={columnsRef}>
        {columns.map((col) => {
          const cards = cardsByCol.get(col.id) || [];
          const isManuallyCollapsed = state.collapsedKanbanColumnIds.has(col.id);
          const isAutoCollapsed = !isManuallyCollapsed && autoCollapsedIds.has(col.id);
          const isCollapsed = isManuallyCollapsed || isAutoCollapsed;
          const isEditingCol = !isCollapsed && editingColId === col.id;
          const colDropCls =
            colDrop && colDrop.colId === col.id ? `col-drop-${colDrop.position}` : "";
          const isCardDropCol =
            cardDrop && cardDrop.colId === col.id && cardDrop.cardId === null;

          return (
            <div
              key={col.id}
              data-col-id={col.id}
              data-auto-collapsed={isAutoCollapsed ? "true" : undefined}
              className={`kanban-col ${isCollapsed ? "collapsed" : ""} ${colDropCls} ${isCardDropCol ? "card-drop-col" : ""}`}
              onDragOver={(e) => {
                const drag = dragRef.current;
                const extIds = !drag ? getExternalTaskIds() : [];
                if (!drag && extIds.length === 0) return;
                if (drag && drag.kind === "column") {
                  if (drag.colId === col.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pos: "before" | "after" =
                    e.clientX - rect.left < rect.width / 2 ? "before" : "after";
                  setCardDrop(null);
                  setColDrop((prev) =>
                    prev && prev.colId === col.id && prev.position === pos
                      ? prev
                      : { colId: col.id, position: pos }
                  );
                } else {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setColDrop(null);
                  setCardDrop((prev) =>
                    prev && prev.colId === col.id && prev.cardId === null
                      ? prev
                      : { colId: col.id, cardId: null, position: "after" }
                  );
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setColDrop((prev) => (prev && prev.colId === col.id ? null : prev));
                  setCardDrop((prev) => (prev && prev.colId === col.id ? null : prev));
                }
              }}
              onDrop={(e) => {
                const drag = dragRef.current;
                const extIds = !drag ? getExternalTaskIds() : [];
                if (!drag && extIds.length === 0) return;
                e.preventDefault();
                if (drag && drag.kind === "column" && colDrop && colDrop.colId === col.id) {
                  kanbanActions.moveColumn(state, drag.colId, col.id, colDrop.position);
                } else if (drag && drag.kind === "card") {
                  kanbanActions.moveCard(state, drag.cardId, col.id, null, "after");
                } else if (extIds.length > 0) {
                  for (const taskId of extIds) {
                    kanbanActions.addOrMoveTaskCard(state, taskId, col.id, null, "after");
                  }
                  externalDragRef.current = null;
                }
                clearDrag();
              }}
            >
              {isCollapsed ? (
                <div
                  className="kanban-col-slip"
                  draggable
                  title={
                    isAutoCollapsed
                      ? `${col.title} (${cards.length}) — Auto-collapsed to fit; click to expand, drag to reorder`
                      : `${col.title} (${cards.length}) — Click to expand, drag to reorder`
                  }
                  onClick={() => handleExpandColumn(col.id)}
                  onDragStart={(e) => {
                    dragRef.current = { kind: "column", colId: col.id };
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", col.id);
                  }}
                  onDragEnd={clearDrag}
                >
                  <button
                    type="button"
                    className="kanban-icon-collapse"
                    title={`Expand ${col.title}`}
                    aria-label={`Expand ${col.title} column`}
                    aria-expanded={false}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleExpandColumn(col.id);
                    }}
                  >
                    <ExpandColumnIcon />
                  </button>
                  <span className="kanban-col-count">{cards.length}</span>
                  <span className="kanban-col-title">{col.title}</span>
                </div>
              ) : (
                <>
                  <div
                    className="kanban-col-head"
                    draggable={!isEditingCol}
                    onDragStart={(e) => {
                      if (isEditingCol) {
                        e.preventDefault();
                        return;
                      }
                      dragRef.current = { kind: "column", colId: col.id };
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", col.id);
                    }}
                    onDragEnd={clearDrag}
                  >
                    <button
                      type="button"
                      className="kanban-icon-collapse"
                      title="Collapse column into vertical slip"
                      aria-label={`Collapse ${col.title} column`}
                      aria-expanded={true}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCollapseColumn(col.id);
                      }}
                    >
                      <CollapseColumnIcon />
                    </button>
                    {isEditingCol ? (
                      <input
                        className="kanban-inline-input"
                        autoFocus
                        value={editingColTitle}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditingColTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || isSaveShortcut(e)) {
                            e.preventDefault();
                            e.stopPropagation();
                            commitColRename(col.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingColId(null);
                          }
                        }}
                        onBlur={() => commitColRename(col.id)}
                      />
                    ) : (
                      <span
                        className="kanban-col-title"
                        title="Click to rename, drag header to reorder"
                        onClick={() => {
                          setEditingColId(col.id);
                          setEditingColTitle(col.title);
                        }}
                      >
                        {col.title}
                      </span>
                    )}
                    <span className="kanban-col-count">{cards.length}</span>
                    <button
                      type="button"
                      className="kanban-icon-del"
                      title="Delete column"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        kanbanActions.deleteColumn(state, col.id);
                      }}
                    >
                      ×
                    </button>
                  </div>

                  <div className="kanban-col-cards">
                    {cards.map((card) => {
                      const isEditingCard = editingCardId === card.id;
                      const linkedTaskId = card.linkedTaskItemId;
                      const linkedTask = linkedTaskId ? state.getTreeNode(linkedTaskId) : undefined;
                      const canMarkDone = Boolean(linkedTask && !linkedTask.isPeriodicSelf);
                      const displayTitle = linkedTask?.title || card.title;
                      const isSelected = Boolean(linkedTaskId && state.selectedId === linkedTaskId);
                      const isPrivate = Boolean(
                        linkedTaskId && state.isEffectivelyPrivate(linkedTaskId)
                      );
                      const cDropCls =
                        cardDrop && cardDrop.cardId === card.id
                          ? `card-drop-${cardDrop.position}`
                          : "";

                      return (
                        <div
                          key={card.id}
                          data-linked-id={linkedTaskId ?? undefined}
                          className={`kanban-card ${cDropCls} ${linkedTaskId ? "linked" : ""} ${isSelected ? "selected" : ""} ${isPrivate ? "is-private" : ""}`}
                          draggable={!isEditingCard}
                          onDragStart={(e) => {
                            if (isEditingCard) {
                              e.preventDefault();
                              return;
                            }
                            e.stopPropagation();
                            dragRef.current = {
                              kind: "card",
                              cardId: card.id,
                              fromColId: col.id,
                            };
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", card.id);
                          }}
                          onDragEnd={clearDrag}
                          onDragOver={(e) => {
                            const drag = dragRef.current;
                            const extIds = !drag ? getExternalTaskIds() : [];
                            const canAcceptCard = Boolean(
                              drag && drag.kind === "card" && drag.cardId !== card.id
                            );
                            if (!canAcceptCard && extIds.length === 0) return;
                            e.preventDefault();
                            e.stopPropagation();
                            e.dataTransfer.dropEffect = "move";
                            const rect = e.currentTarget.getBoundingClientRect();
                            const pos: "before" | "after" =
                              e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                            setColDrop(null);
                            setCardDrop((prev) =>
                              prev &&
                              prev.colId === col.id &&
                              prev.cardId === card.id &&
                              prev.position === pos
                                ? prev
                                : { colId: col.id, cardId: card.id, position: pos }
                            );
                          }}
                          onDrop={(e) => {
                            const drag = dragRef.current;
                            const extIds = !drag ? getExternalTaskIds() : [];
                            const pos =
                              cardDrop && cardDrop.cardId === card.id ? cardDrop.position : "after";
                            if (drag && drag.kind === "card") {
                              e.preventDefault();
                              e.stopPropagation();
                              kanbanActions.moveCard(state, drag.cardId, col.id, card.id, pos);
                              clearDrag();
                            } else if (extIds.length > 0) {
                              e.preventDefault();
                              e.stopPropagation();
                              for (const taskId of extIds) {
                                kanbanActions.addOrMoveTaskCard(state, taskId, col.id, card.id, pos);
                              }
                              externalDragRef.current = null;
                              clearDrag();
                            }
                          }}
                        >
                          {isEditingCard ? (
                            <input
                              className="kanban-inline-input"
                              autoFocus
                              value={editingCardTitle}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setEditingCardTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || isSaveShortcut(e)) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  commitCardRename(card.id);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setEditingCardId(null);
                                }
                              }}
                              onBlur={() => commitCardRename(card.id)}
                            />
                          ) : (
                            <>
                              <span
                                className={`kanban-card-title ${linkedTaskId ? "is-linked" : ""}`}
                                title={
                                  linkedTaskId
                                    ? "Click to select in tree, double-click to inspect details"
                                    : "Click to rename"
                                }
                                onClick={() => {
                                  if (linkedTaskId && linkedTask) {
                                    treeActions.revealAndSelect(state, linkedTaskId);
                                    requestAnimationFrame(() => {
                                      const el = document.querySelector<HTMLElement>(
                                        `#treePane .row[data-id="${CSS.escape(linkedTaskId)}"]`
                                      );
                                      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                                    });
                                  } else {
                                    setEditingCardId(card.id);
                                    setEditingCardTitle(card.title);
                                  }
                                }}
                                onDoubleClick={() => {
                                  if (linkedTaskId && linkedTask) {
                                    treeActions.revealAndSelect(state, linkedTaskId, { openDetail: true });
                                  }
                                }}
                              >
                                {displayTitle}
                              </span>
                              <div className="kanban-card-actions">
                                {canMarkDone && (
                                  <button
                                    type="button"
                                    className="kanban-icon-done"
                                    title="Mark done and remove from Kanban"
                                    aria-label="Mark done and remove from Kanban"
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onDoubleClick={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      kanbanActions.completeCard(state, card.id);
                                    }}
                                  >
                                    <DoneIcon />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="kanban-icon-del"
                                  title={linkedTaskId ? "Remove from Kanban (returns to Priority)" : "Delete item"}
                                  aria-label={linkedTaskId ? "Remove from Kanban (returns to Priority)" : "Delete item"}
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    kanbanActions.deleteCard(state, card.id);
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="kanban-col-add">
                    <input
                      type="text"
                      value={cardDrafts[col.id] || ""}
                      placeholder="+ Add item…"
                      onChange={(e) =>
                        setCardDrafts((prev) => ({ ...prev, [col.id]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const val = (cardDrafts[col.id] || "").trim();
                          if (val) {
                            kanbanActions.addCard(state, col.id, val);
                            setCardDrafts((prev) => ({ ...prev, [col.id]: "" }));
                          }
                        } else if (e.key === "Escape") {
                          setCardDrafts((prev) => ({ ...prev, [col.id]: "" }));
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          );
        })}

        <div className="kanban-add-col">
          {addingCol ? (
            <div className="kanban-add-col-form">
              <input
                type="text"
                autoFocus
                value={newColTitle}
                placeholder="Column name…"
                onChange={(e) => setNewColTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || isSaveShortcut(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    commitNewCol();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setNewColTitle("");
                    setAddingCol(false);
                  }
                }}
                onBlur={commitNewCol}
              />
            </div>
          ) : (
            <div className="kanban-add-col-actions">
              <button
                type="button"
                className="kanban-add-col-btn"
                onClick={() => setAddingCol(true)}
              >
                + Column
              </button>
              {columns.length === 0 && (
                <button
                  type="button"
                  className="kanban-starter-btn"
                  onClick={() => kanbanActions.seedStarterColumns(state)}
                >
                  To Do / Doing / Done
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
});
