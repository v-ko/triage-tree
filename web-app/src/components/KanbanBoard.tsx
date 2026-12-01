import React, { useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { kanbanActions } from "../actions/kanban";

type KanbanDrag =
  | { kind: "column"; colId: string }
  | { kind: "card"; cardId: string; fromColId: string };

export const KanbanBoard: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const dragRef = useRef<KanbanDrag | null>(null);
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

  if (state.kanbanCollapsed) return null;

  const columns = state.kanbanColumns;
  const cardsByCol = state.kanbanCardsByColumnId;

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
      <div className="kanban-columns">
        {columns.map((col) => {
          const cards = cardsByCol.get(col.id) || [];
          const isEditingCol = editingColId === col.id;
          const colDropCls =
            colDrop && colDrop.colId === col.id ? `col-drop-${colDrop.position}` : "";
          const isCardDropCol =
            cardDrop && cardDrop.colId === col.id && cardDrop.cardId === null;

          return (
            <div
              key={col.id}
              className={`kanban-col ${colDropCls} ${isCardDropCol ? "card-drop-col" : ""}`}
              onDragOver={(e) => {
                const drag = dragRef.current;
                if (!drag) return;
                if (drag.kind === "column") {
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
                } else if (drag.kind === "card") {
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
              onDrop={(e) => {
                const drag = dragRef.current;
                if (!drag) return;
                e.preventDefault();
                if (drag.kind === "column" && colDrop && colDrop.colId === col.id) {
                  kanbanActions.moveColumn(state, drag.colId, col.id, colDrop.position);
                } else if (drag.kind === "card") {
                  kanbanActions.moveCard(state, drag.cardId, col.id, null, "after");
                }
                clearDrag();
              }}
            >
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
                {isEditingCol ? (
                  <input
                    className="kanban-inline-input"
                    autoFocus
                    value={editingColTitle}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setEditingColTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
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
                  const cDropCls =
                    cardDrop && cardDrop.cardId === card.id
                      ? `card-drop-${cardDrop.position}`
                      : "";

                  return (
                    <div
                      key={card.id}
                      className={`kanban-card ${cDropCls}`}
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
                        if (!drag || drag.kind !== "card" || drag.cardId === card.id) return;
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
                        if (!drag || drag.kind !== "card") return;
                        e.preventDefault();
                        e.stopPropagation();
                        const pos =
                          cardDrop && cardDrop.cardId === card.id ? cardDrop.position : "after";
                        kanbanActions.moveCard(state, drag.cardId, col.id, card.id, pos);
                        clearDrag();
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
                            if (e.key === "Enter") {
                              e.preventDefault();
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
                            className="kanban-card-title"
                            onClick={() => {
                              setEditingCardId(card.id);
                              setEditingCardTitle(card.title);
                            }}
                          >
                            {card.title}
                          </span>
                          <button
                            type="button"
                            className="kanban-icon-del"
                            title="Delete item"
                            onClick={(e) => {
                              e.stopPropagation();
                              kanbanActions.deleteCard(state, card.id);
                            }}
                          >
                            ×
                          </button>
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
                  if (e.key === "Enter") {
                    e.preventDefault();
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
