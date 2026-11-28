import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { DragPayload } from "./TreePane";

interface BufferPaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

export const BufferPane: React.FC<BufferPaneProps> = observer(({ state, dragRef }) => {
  const [input, setInput] = useState("");
  const [dropOverPane, setDropOverPane] = useState(false);
  const [cardDrop, setCardDrop] = useState<{ id: string; position: "before" | "after" } | null>(
    null
  );

  const items = state.bufferItems;

  const submit = () => {
    if (!input.trim()) return;
    treeActions.addBufferItem(state, input);
    setInput("");
  };

  return (
    <aside
      className={`buffer-pane ${state.bufferCollapsed ? "collapsed" : ""} ${
        dropOverPane ? "drop-over" : ""
      }`}
      style={{ width: `${state.bufferWidth}px` }}
      onDragOver={(e) => {
        if (!dragRef.current) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setCardDrop(null);
        setDropOverPane(true);
      }}
      onDragLeave={(e) => {
        if (e.target === e.currentTarget) setDropOverPane(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (dragRef.current) {
          treeActions.moveItemsToBuffer(state, dragRef.current.ids, null, "after");
        }
        dragRef.current = null;
        setDropOverPane(false);
        setCardDrop(null);
      }}
    >
      <div className="buffer-header">
        <span className="buffer-title">Buffer</span>
        <span className="buffer-count">{items.length}</span>
        <div className="spacer" />
        <button
          className="panel-close-btn"
          type="button"
          title="Collapse buffer"
          onClick={() => treeActions.toggleBufferCollapsed(state, true)}
        >
          ×
        </button>
      </div>

      <div className="buffer-add">
        <input
          type="text"
          value={input}
          placeholder="Add new item to buffer…"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
        />
        <button type="button" onClick={submit}>
          Add
        </button>
      </div>

      <div className="buffer-list">
        {items.length === 0 && (
          <div className="buffer-empty">
            Buffer is empty.
            <br />
            Add incoming items above, push via REST API, or drag items here from the tree.
          </div>
        )}

        {items.map((item) => {
          const dropCls =
            cardDrop && cardDrop.id === item.id ? `drop-${cardDrop.position}` : "";
          const frozenUntil = item.metadata["frozen-until"];

          return (
            <div
              key={item.id}
              className={`buf-card ${state.detailId === item.id ? "selected" : ""} ${dropCls}`}
              draggable
              onClick={() => treeActions.openDetail(state, item.id)}
              onDragStart={(e) => {
                dragRef.current = { source: "buffer", ids: [item.id] };
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", item.id);
              }}
              onDragEnd={() => {
                dragRef.current = null;
                setDropOverPane(false);
                setCardDrop(null);
              }}
              onDragOver={(e) => {
                const drag = dragRef.current;
                if (!drag) return;
                if (drag.source === "buffer" && drag.ids.includes(item.id)) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                setDropOverPane(false);
                const rect = e.currentTarget.getBoundingClientRect();
                const pos: "before" | "after" =
                  e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                setCardDrop({ id: item.id, position: pos });
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (dragRef.current && cardDrop && cardDrop.id === item.id) {
                  treeActions.moveItemsToBuffer(
                    state,
                    dragRef.current.ids,
                    item.id,
                    cardDrop.position
                  );
                }
                dragRef.current = null;
                setDropOverPane(false);
                setCardDrop(null);
              }}
            >
              <div className="buf-card-top">
                <div className="buf-card-title">{item.title}</div>
                <button
                  type="button"
                  className="buf-card-del"
                  title="Remove from buffer"
                  onClick={(e) => {
                    e.stopPropagation();
                    treeActions.deleteItem(state, item.id);
                  }}
                >
                  ×
                </button>
              </div>
              {item.notes && <div className="buf-card-notes">{item.notes}</div>}
              {item.isFrozenSelf && (
                <div className="buf-card-meta">
                  <span
                    className={`freeze-toggle active ${item.isFrozenRipened ? "ripened" : ""}`}
                  >
                    ❄ {frozenUntil || ""}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
});
