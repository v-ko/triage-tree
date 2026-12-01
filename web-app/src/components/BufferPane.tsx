import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, NoteViewState, ResolvedSuggestion } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import { tandemActions } from "../actions/tandem";
import { triage } from "../facade";
import { isLocalT3Ref, parseT3ThreadUri, t3ThreadWebUrl } from "../model/Note";
import { BUFFER_ROOT_ID, isSelfAssigneeUri } from "../model/TaskItem";
import {
  classifyVerticalVisibility,
  domRectToSimple,
  observeDomViewport,
} from "../services/LinkOverlayService";
import { ChatNoteIcon, ExternalLinkIcon, LinkNoteIcon } from "./Icons";
import { AgentChatPill } from "./AgentChatPill";
import {
  InlineSuggestionBar,
  StandaloneSuggestionCard,
  type SuggestionEditDraft,
} from "./SuggestionViews";
import { DragPayload } from "./TreePane";

interface BufferPaneProps {
  state: AppViewState;
  dragRef: React.MutableRefObject<DragPayload | null>;
}

export const BufferPane: React.FC<BufferPaneProps> = observer(({ state, dragRef }) => {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [input, setInput] = useState("");
  const [dropOverPane, setDropOverPane] = useState<null | "move" | "fork">(null);
  const [cardDrop, setCardDrop] = useState<{ id: string; position: "before" | "after" } | null>(
    null
  );
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteText, setEditingNoteText] = useState("");
  const [editingSugg, setEditingSugg] = useState<SuggestionEditDraft | null>(null);

  const commitNoteEdit = () => {
    if (!editingNoteId) return;
    if (editingNoteText.trim()) {
      noteActions.updateNoteText(state, editingNoteId, editingNoteText);
    }
    setEditingNoteId(null);
    setEditingNoteText("");
  };

  const commitSuggEdit = () => {
    if (!editingSugg) return;
    tandemActions.updateSuggestionEntity(
      state,
      editingSugg.suggestionId,
      editingSugg.entityId,
      {
        title: editingSugg.title,
        notes: editingSugg.isNote ? undefined : editingSugg.notes,
        frozen: editingSugg.isNote ? undefined : editingSugg.frozen,
      }
    );
    setEditingSugg(null);
  };

  const items = state.bufferItems;
  const bufferNotes = state.bufferNotes;
  const unattachedT3 = state.unattachedT3Threads;
  const suggestions = state.resolvedSuggestions;
  const activeSuggestionId = state.hoveredSuggestionId ?? state.selectedSuggestionId;

  // Partition suggestions: 1-to-1 buffer moves/promotes attach inline to their buffer card/pill
  const inlineClaimCounts = new Map<string, number>();
  for (const r of suggestions) {
    const id = r.treeInspection.inlineBufferEntityId;
    if (id) inlineClaimCounts.set(id, (inlineClaimCounts.get(id) ?? 0) + 1);
  }
  const inlineByEntityId = new Map<string, ResolvedSuggestion>();
  const standaloneSuggestions: ResolvedSuggestion[] = [];
  for (const r of suggestions) {
    const id = r.treeInspection.inlineBufferEntityId;
    if (id && inlineClaimCounts.get(id) === 1) {
      inlineByEntityId.set(id, r);
    } else {
      standaloneSuggestions.push(r);
    }
  }

  // Float buffer notes with an inline suggestion above untriaged ones
  const suggestedBufferNotes: NoteViewState[] = [];
  const regularBufferNotes: NoteViewState[] = [];
  for (const n of bufferNotes) {
    if (inlineByEntityId.has(n.id)) suggestedBufferNotes.push(n);
    else regularBufferNotes.push(n);
  }
  const orderedBufferNotes = [...suggestedBufferNotes, ...regularBufferNotes];

  // Register Buffer pane as an AnchorProvider for cross-pane SVG arrows
  useEffect(() => {
    if (state.bufferCollapsed) return;
    return triage.linkOverlay.registerProvider("buffer", {
      getViewportRect: () => {
        const list = listRef.current;
        return list ? domRectToSimple(list.getBoundingClientRect()) : null;
      },
      measureAnchor: (targetKey: string) => {
        const list = listRef.current;
        if (!list) return null;
        const vp = domRectToSimple(list.getBoundingClientRect());
        if (targetKey.startsWith("src:")) {
          const entId = targetKey.slice(4);
          const el = list.querySelector<HTMLElement>(
            `[data-buffer-entity-id="${CSS.escape(entId)}"]`
          );
          if (!el) return null;
          const rect = domRectToSimple(el.getBoundingClientRect());
          return {
            rect,
            visibility: classifyVerticalVisibility(rect, vp),
            attachSide: "center",
          };
        }
        const sideMatch = /:(left|right)$/.exec(targetKey);
        const side = (sideMatch?.[1] as "left" | "right" | undefined) ?? "left";
        const sid = sideMatch ? targetKey.slice(0, -sideMatch[0].length) : targetKey;
        const card = list.querySelector<HTMLElement>(
          `[data-suggestion-id="${CSS.escape(sid)}"]`
        );
        if (!card) return null;
        const anchorEl =
          card.querySelector<HTMLElement>(".tandem-card-head, .buf-card-top") ?? card;
        const rect = domRectToSimple(anchorEl.getBoundingClientRect());
        return {
          rect,
          visibility: classifyVerticalVisibility(rect, vp),
          attachSide: side,
        };
      },
      onLayoutInvalidated: (cb) => observeDomViewport(listRef.current, cb),
    });
  }, [state.bufferCollapsed]);

  useEffect(() => {
    triage.linkOverlay.notifyLayoutChanged();
  }, [suggestions.length, bufferNotes.length, state.bufferWidth]);

  const submit = () => {
    if (!input.trim()) return;
    noteActions.addBufferNote(state, input);
    setInput("");
  };

  const canUndo = state.tandemUndoStack.length > 0;
  const canRedo = state.tandemRedoStack.length > 0;
  const lastUndoLabel = canUndo
    ? state.tandemUndoStack[state.tandemUndoStack.length - 1].label
    : "";

  const selectSuggestion = (sid: string) => {
    const nextSel = state.selectedSuggestionId === sid ? null : sid;
    tandemActions.setSelectedSuggestion(state, nextSel);
    if (nextSel) {
      requestAnimationFrame(() => {
        triage.linkOverlay.notifyLayoutChanged();
        triage.linkOverlay.reveal("left", nextSel);
      });
    }
  };

  return (
    <aside
      className={`buffer-pane ${state.bufferCollapsed ? "collapsed" : ""} ${
        dropOverPane === "fork" ? "drop-fork" : dropOverPane === "move" ? "drop-over" : ""
      }`}
      style={{ width: `${state.bufferWidth}px` }}
      onDragOver={(e) => {
        const drag = dragRef.current;
        if (!drag) return;
        e.preventDefault();
        const ctrlHeld = Boolean(e.ctrlKey || e.metaKey);
        let wantsFork = false;
        if (ctrlHeld && drag.source === "assignee" && drag.uri && !isSelfAssigneeUri(drag.uri)) {
          const ref = parseT3ThreadUri(drag.uri);
          wantsFork = Boolean(ref && isLocalT3Ref(ref, state.t3EnvironmentId));
        } else if (ctrlHeld && drag.source === "note" && drag.ids.length === 1) {
          const draggedNote = state.notesById.get(drag.ids[0]);
          wantsFork = Boolean(
            draggedNote?.t3Ref && isLocalT3Ref(draggedNote.t3Ref, state.t3EnvironmentId)
          );
        }
        e.dataTransfer.dropEffect = wantsFork ? "copy" : "move";
        setCardDrop(null);
        setDropOverPane(wantsFork ? "fork" : "move");
      }}
      onDragLeave={(e) => {
        if (e.target === e.currentTarget) setDropOverPane(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        const drag = dragRef.current;
        const isFork = Boolean(e.ctrlKey || e.metaKey);
        if (drag) {
          if (drag.source === "assignee") {
            if (isFork && drag.uri) {
              if (!isSelfAssigneeUri(drag.uri)) {
                const ref = parseT3ThreadUri(drag.uri);
                if (ref && isLocalT3Ref(ref, state.t3EnvironmentId)) {
                  void noteActions.forkAgentToBuffer(state, ref.threadId);
                } else {
                  noteActions.setStatusBanner(
                    state,
                    { kind: "error", message: "Only local T3 threads can be forked." },
                    4000
                  );
                }
              }
            } else {
              for (const itemId of drag.ids) {
                noteActions.unassignItem(state, itemId, true);
              }
            }
          } else if (drag.source === "note" || drag.source === "buffer-note") {
            if (isFork && drag.source === "note") {
              for (const nid of drag.ids) {
                const draggedNote = state.notesById.get(nid);
                if (draggedNote?.t3Ref) {
                  if (isLocalT3Ref(draggedNote.t3Ref, state.t3EnvironmentId)) {
                    void noteActions.forkAgentToBuffer(state, draggedNote.t3Ref.threadId);
                  } else {
                    noteActions.setStatusBanner(
                      state,
                      { kind: "error", message: "Only local T3 threads can be forked." },
                      4000
                    );
                  }
                } else {
                  noteActions.reparentNote(state, nid, BUFFER_ROOT_ID);
                }
              }
            } else {
              for (const nid of drag.ids) {
                noteActions.reparentNote(state, nid, BUFFER_ROOT_ID);
              }
            }
          } else {
            treeActions.moveItemsToBuffer(state, drag.ids, null, "after");
          }
        }
        dragRef.current = null;
        setDropOverPane(null);
        setCardDrop(null);
      }}
    >
      <div className="buffer-header">
        <span className="buffer-title">Buffer</span>
        <span className="buffer-count">
          {standaloneSuggestions.length + bufferNotes.length + items.length}
        </span>
        <div className="spacer" />
        <button
          className={`hdr-btn buf-t3-pull-btn ${unattachedT3.length > 0 ? "has-items" : ""}`}
          type="button"
          disabled={!state.t3Connected || unattachedT3.length === 0}
          title={
            !state.t3Connected
              ? "Not connected to local T3 Code server"
              : unattachedT3.length > 0
                ? `Pull ${unattachedT3.length} unsettled T3 thread${unattachedT3.length === 1 ? "" : "s"} not yet in tree into buffer`
                : "All unsettled T3 threads are already in the tree or buffer"
          }
          onClick={() => noteActions.importUnattachedT3ThreadsToBuffer(state)}
        >
          <ChatNoteIcon />
          <span>+{unattachedT3.length}</span>
        </button>
        <button
          className="hdr-btn icon-btn"
          type="button"
          disabled={!canUndo}
          title={canUndo ? `Undo: ${lastUndoLabel} (Ctrl+Z)` : "Nothing to undo"}
          onClick={() => tandemActions.undo(state)}
        >
          ↶
        </button>
        <button
          className="hdr-btn icon-btn"
          type="button"
          disabled={!canRedo}
          title={canRedo ? "Redo (Ctrl+Shift+Z)" : "Nothing to redo"}
          onClick={() => tandemActions.redo(state)}
        >
          ↷
        </button>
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
          placeholder="Add note to buffer…"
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

      <div ref={listRef} className="buffer-list">
        {standaloneSuggestions.map((r) => (
          <StandaloneSuggestionCard
            key={r.suggestion.id}
            state={state}
            resolved={r}
            isActive={activeSuggestionId === r.suggestion.id}
            isSelected={state.selectedSuggestionId === r.suggestion.id}
            editingSugg={editingSugg}
            setEditingSugg={setEditingSugg}
            onCommitEdit={commitSuggEdit}
            onSelect={selectSuggestion}
          />
        ))}

        {standaloneSuggestions.length === 0 && bufferNotes.length === 0 && items.length === 0 && (
          <div className="buffer-empty">
            Buffer is empty.
            <br />
            Add notes above, drag from the tree, pull unsettled T3 threads, or have an agent push
            Suggestions via MCP / REST API.
          </div>
        )}

        {orderedBufferNotes.map((note) => {
          const t3Ref = note.t3Ref;
          const isLocalT3 = isLocalT3Ref(t3Ref, state.t3EnvironmentId);
          const live =
            t3Ref && isLocalT3 ? state.t3ThreadsById.get(t3Ref.threadId) ?? null : null;
          const displayState = live?.display_state ?? "regular";
          const displayTitle =
            (live?.title && live.title !== "New thread" ? live.title : "") ||
            note.text ||
            live?.title ||
            (t3Ref ? `T3 ${t3Ref.threadId.slice(0, 8)}` : note.url || "Untitled note");
          const isActiveChat = Boolean(
            t3Ref && isLocalT3 && state.activeChatThreadId === t3Ref.threadId
          );
          const webUrl = note.url ? t3ThreadWebUrl(note.url, state.t3EnvironmentId) : null;
          const isPlainTextNote = !t3Ref && !note.url;
          const dropCls =
            cardDrop && cardDrop.id === note.id ? `drop-${cardDrop.position}` : "";

          const inlineSugg = inlineByEntityId.get(note.id) ?? null;
          const isSuggActive = Boolean(
            inlineSugg && activeSuggestionId === inlineSugg.suggestion.id
          );
          const isSuggSelected = Boolean(
            inlineSugg && state.selectedSuggestionId === inlineSugg.suggestion.id
          );

          const handleOpenNote = (e: React.MouseEvent) => {
            e.stopPropagation();
            if (t3Ref) {
              void noteActions.openInT3(state, t3Ref, webUrl);
            } else if (/^https?:\/\//i.test(note.url)) {
              window.open(note.url, "_blank", "noopener,noreferrer");
            }
          };

          const suggHandlers = inlineSugg
            ? {
                "data-suggestion-id": inlineSugg.suggestion.id,
                onMouseEnter: () =>
                  tandemActions.setHoveredSuggestion(state, inlineSugg.suggestion.id),
                onMouseLeave: () => {
                  if (state.hoveredSuggestionId === inlineSugg.suggestion.id) {
                    tandemActions.setHoveredSuggestion(state, null);
                  }
                },
                onClick: (e: React.MouseEvent) => {
                  if ((e.target as HTMLElement).closest("button, a")) return;
                  selectSuggestion(inlineSugg.suggestion.id);
                },
              }
            : {};

          if (isPlainTextNote) {
            const isEditingNote = editingNoteId === note.id;
            return (
              <div
                key={`buf-note-${note.id}`}
                data-buffer-entity-id={note.id}
                {...suggHandlers}
                className={[
                  "buf-card",
                  inlineSugg ? "has-suggestion" : "",
                  isSuggActive ? "sugg-active" : "",
                  isSuggSelected ? "selected" : "",
                  isEditingNote ? "editing" : "",
                  dropCls,
                ]
                  .filter(Boolean)
                  .join(" ")}
                draggable={!isEditingNote}
                onDragStart={(e) => {
                  if (isEditingNote) return;
                  dragRef.current = { source: "buffer-note", ids: [note.id] };
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", note.id);
                }}
                onDragEnd={() => {
                  dragRef.current = null;
                  setDropOverPane(null);
                  setCardDrop(null);
                }}
                onDragOver={(e) => {
                  const drag = dragRef.current;
                  if (!drag || (drag.source !== "buffer-note" && drag.source !== "note")) return;
                  if (drag.ids.includes(note.id)) return;
                  if (
                    (e.ctrlKey || e.metaKey) &&
                    drag.source === "note" &&
                    drag.ids.some((nid) => Boolean(state.notesById.get(nid)?.t3Ref))
                  ) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  setDropOverPane(null);
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pos: "before" | "after" =
                    e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                  setCardDrop({ id: note.id, position: pos });
                }}
                onDrop={(e) => {
                  if (
                    dragRef.current?.source !== "buffer-note" &&
                    dragRef.current?.source !== "note"
                  ) {
                    return;
                  }
                  if (
                    (e.ctrlKey || e.metaKey) &&
                    dragRef.current.source === "note" &&
                    dragRef.current.ids.some((nid) => Boolean(state.notesById.get(nid)?.t3Ref))
                  ) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  if (dragRef.current && cardDrop && cardDrop.id === note.id) {
                    noteActions.reorderBufferNote(
                      state,
                      dragRef.current.ids[0],
                      note.id,
                      cardDrop.position
                    );
                  }
                  dragRef.current = null;
                  setDropOverPane(null);
                  setCardDrop(null);
                }}
              >
                {isEditingNote ? (
                  <div className="sugg-inline-editor" onClick={(e) => e.stopPropagation()}>
                    <textarea
                      className="sugg-edit-textarea"
                      value={editingNoteText}
                      rows={Math.min(8, Math.max(2, editingNoteText.split("\n").length + 1))}
                      autoFocus
                      onChange={(e) => setEditingNoteText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingNoteId(null);
                          setEditingNoteText("");
                        } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          commitNoteEdit();
                        }
                      }}
                    />
                    <div className="sugg-edit-bar">
                      <div className="spacer" />
                      <button
                        type="button"
                        className="tandem-btn secondary compact"
                        onClick={() => {
                          setEditingNoteId(null);
                          setEditingNoteText("");
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="tandem-btn primary compact"
                        onClick={commitNoteEdit}
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="buf-card-top">
                    <div
                      className="buf-card-title editable"
                      title="Click to edit note"
                      onClick={(e) => {
                        if (inlineSugg) return;
                        e.stopPropagation();
                        setEditingNoteId(note.id);
                        setEditingNoteText(note.text);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setEditingNoteId(note.id);
                        setEditingNoteText(note.text);
                      }}
                    >
                      {note.text}
                    </div>
                    <button
                      type="button"
                      className="buf-card-del"
                      title="Edit note"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingNoteId(note.id);
                        setEditingNoteText(note.text);
                      }}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="buf-card-del"
                      title="Remove note from buffer"
                      onClick={(e) => {
                        e.stopPropagation();
                        noteActions.deleteNote(state, note.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
                {inlineSugg && (
                  <InlineSuggestionBar
                    state={state}
                    resolved={inlineSugg}
                    rawSourceText={note.text}
                    editingSugg={editingSugg}
                    setEditingSugg={setEditingSugg}
                    onCommitEdit={commitSuggEdit}
                  />
                )}
              </div>
            );
          }

          return (
            <div
              key={`buf-note-${note.id}`}
              data-buffer-entity-id={note.id}
              {...suggHandlers}
              className={[
                "buf-card buf-note-card",
                t3Ref ? "is-t3" : "",
                inlineSugg ? "has-suggestion" : "",
                isSuggActive ? "sugg-active" : "",
                isActiveChat || isSuggSelected ? "selected" : "",
                displayState === "settled" ? "is-settled" : "",
                displayState === "done" ? "is-unread" : "",
                dropCls,
              ]
                .filter(Boolean)
                .join(" ")}
              draggable
              onDragStart={(e) => {
                dragRef.current = { source: "note", ids: [note.id] };
                e.dataTransfer.effectAllowed = t3Ref ? "copyMove" : "move";
                e.dataTransfer.setData("text/plain", note.id);
              }}
              onDragEnd={() => {
                dragRef.current = null;
                setDropOverPane(null);
                setCardDrop(null);
              }}
            >
              <div className="buf-card-top">
                {t3Ref ? (
                  <AgentChatPill
                    title={displayTitle}
                    tooltip={
                      isLocalT3
                        ? `${displayTitle}\nClick to open in T3 · right-click to open here or rename · drag onto an issue · Ctrl+drag to fork`
                        : note.url
                    }
                    displayState={displayState}
                    isLocalT3={isLocalT3}
                    isActiveChat={isActiveChat}
                    isArchived={Boolean(live?.archived)}
                    snoozedUntil={live?.snoozed_until ?? null}
                    hasNotes={Boolean(note.notesHint.trim())}
                    notesHint={note.notesHint}
                    connected={state.t3Connected}
                    fillWidth
                    onOpen={handleOpenNote}
                    onOpenHere={
                      isLocalT3 ? () => noteActions.openT3Chat(state, t3Ref.threadId) : undefined
                    }
                    onSelectState={(target, opts) =>
                      void noteActions
                        .setT3ThreadTargetState(state, t3Ref.threadId, target, opts)
                        .catch(() => {})
                    }
                    onRename={async (opts) => {
                      await noteActions.renameT3Agent(t3Ref.threadId, opts);
                    }}
                  />
                ) : (
                  <>
                    <span className="buf-note-icon">
                      <LinkNoteIcon />
                    </span>
                    <button
                      type="button"
                      className="buf-note-title-btn"
                      title={note.url}
                      onClick={handleOpenNote}
                    >
                      {displayTitle}
                    </button>
                  </>
                )}
                {webUrl && (
                  <a
                    className="buf-card-del buf-note-ext"
                    href={webUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Open in T3 Code"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <ExternalLinkIcon />
                  </a>
                )}
                <button
                  type="button"
                  className="buf-card-del"
                  title="Remove from buffer (keeps T3 thread)"
                  onClick={(e) => {
                    e.stopPropagation();
                    noteActions.deleteNote(state, note.id);
                  }}
                >
                  ×
                </button>
              </div>
              {inlineSugg && (
                <InlineSuggestionBar
                  state={state}
                  resolved={inlineSugg}
                  rawSourceText={displayTitle}
                  editingSugg={editingSugg}
                  setEditingSugg={setEditingSugg}
                  onCommitEdit={commitSuggEdit}
                />
              )}
            </div>
          );
        })}

        {items.map((item) => {
          const dropCls =
            cardDrop && cardDrop.id === item.id ? `drop-${cardDrop.position}` : "";
          const frozenUntil = item.metadata["frozen-until"];

          return (
            <div
              key={item.id}
              data-buffer-entity-id={item.id}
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
                setDropOverPane(null);
                setCardDrop(null);
              }}
              onDragOver={(e) => {
                const drag = dragRef.current;
                if (
                  !drag ||
                  drag.source === "note" ||
                  drag.source === "buffer-note" ||
                  drag.source === "assignee"
                ) {
                  return;
                }
                if (drag.source === "buffer" && drag.ids.includes(item.id)) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                setDropOverPane(null);
                const rect = e.currentTarget.getBoundingClientRect();
                const pos: "before" | "after" =
                  e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                setCardDrop({ id: item.id, position: pos });
              }}
              onDrop={(e) => {
                if (
                  dragRef.current?.source === "note" ||
                  dragRef.current?.source === "buffer-note" ||
                  dragRef.current?.source === "assignee"
                ) {
                  return;
                }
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
                setDropOverPane(null);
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
