import React from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, VisibleTreeRow } from "../AppViewState";
import { DropPosition, treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import { triage } from "../facade";
import { isLocalT3Ref, parseT3ThreadUri, t3ThreadWebUrl } from "../model/Note";
import { isSelfAssigneeUri } from "../model/TaskItem";
import {
  BlockedIcon,
  DoneIcon,
  InProgressIcon,
  ProjectIcon,
  ReadyIcon,
  RejectIcon,
  SnowflakeIcon,
} from "./Icons";
import { AgentChatPill } from "./AgentChatPill";
import { AgentDispatchButton } from "./AgentDispatchButton";
import type { ItemContextMenuState } from "./AssignNewAgentMenu";
import { ImportanceCell, PhaseCell } from "./TreeRowCells";
import type { DragPayload } from "./TreePane";

interface TreeRowProps {
  state: AppViewState;
  row: VisibleTreeRow;
  rowIndex: number;
  dragRef: React.MutableRefObject<DragPayload | null>;
  dropState: { id: string | null; position: DropPosition; fork?: boolean } | null;
  setDropState: React.Dispatch<
    React.SetStateAction<{ id: string | null; position: DropPosition; fork?: boolean } | null>
  >;
  inlineDraft: string;
  setInlineDraft: React.Dispatch<React.SetStateAction<string>>;
  paneRef: React.RefObject<HTMLDivElement>;
  rangeSelectingRef: React.MutableRefObject<boolean>;
  gutterDeselectIdRef: React.MutableRefObject<string | null>;
  isFocalBlocker: boolean;
  isFocalNext: boolean;
  rootMostSelection: (clickedId: string) => string[];
  onOpenContextMenu: (menu: ItemContextMenuState) => void;
}

export const TreeRow: React.FC<TreeRowProps> = observer(
  ({
    state,
    row,
    rowIndex,
    dragRef,
    dropState,
    setDropState,
    inlineDraft,
    setInlineDraft,
    paneRef,
    rangeSelectingRef,
    gutterDeselectIdRef,
    isFocalBlocker,
    isFocalNext,
    rootMostSelection,
    onOpenContextMenu,
  }) => {
    const {
      item,
      depth,
      effFrozen,
      effSettled,
      effPrivate,
      isBlocked,
      blockerCount,
      hasChildren,
      isCollapsed,
    } = row;
    const linking = state.linkingDep;
    const isSel = state.selectedIds.has(item.id);
    const isReviewCurrent = state.reviewMode && state.reviewId === item.id;
    const isEditing = state.editingId === item.id;
    const isLinkingSource = linking?.itemId === item.id;
    const isLinkingCandidate = Boolean(linking && linking.itemId !== item.id);
    const isAgentDrag =
      dragRef.current?.source === "assignee" ||
      (dragRef.current?.source === "note" &&
        dragRef.current.ids.some((nid) => Boolean(state.notesById.get(nid)?.t3Ref)));
    const dropClass =
      dropState && dropState.id === item.id
        ? isAgentDrag
          ? dropState.fork
            ? "drop-fork"
            : "drop-assign"
          : `drop-${dropState.position}`
        : "";

    const assigneeIsHuman = item.isAssigneeSelf;
    const assigneeRef = assigneeIsHuman ? null : item.assigneeT3Ref;
    const assigneeIsLocalT3 = isLocalT3Ref(assigneeRef, state.t3EnvironmentId);
    const assigneeLive =
      assigneeRef && assigneeIsLocalT3
        ? state.t3ThreadsById.get(assigneeRef.threadId) ?? null
        : null;
    const assigneeDisplayState = assigneeLive?.display_state ?? "regular";
    const assigneeTitle = assigneeIsHuman
      ? state.selfName || item.assigneeTitle || "Me"
      : (assigneeLive?.title && assigneeLive.title !== "New thread" ? assigneeLive.title : "") ||
        item.assigneeTitle ||
        assigneeLive?.title ||
        (assigneeRef ? `T3 ${assigneeRef.threadId.slice(0, 8)}` : item.assignee);
    const assigneeIsActiveChat = Boolean(
      assigneeRef && assigneeIsLocalT3 && state.activeChatThreadId === assigneeRef.threadId
    );
    const assigneeWebUrl =
      !assigneeIsHuman && item.assignee
        ? t3ThreadWebUrl(item.assignee, state.t3EnvironmentId)
        : null;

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
        data-id={item.id}
        className={[
          `row depth-${depth}`,
          isSel && !isReviewCurrent ? "selected" : "",
          isReviewCurrent ? "review-current" : "",
          effFrozen && !item.isFrozenRipened && !item.isDone && !item.isRejected
            ? "is-frozen"
            : "",
          effSettled ? "is-settled" : "",
          effPrivate ? "is-private" : "",
          isBlocked ? "is-blocked" : "",
          item.isDone ? "is-done" : "",
          item.isRejected ? "is-rejected" : "",
          item.isProjectSelf ? "is-project" : "",
          isFocalBlocker ? "is-dep-blocker" : "",
          isFocalNext ? "is-dep-next" : "",
          isLinkingSource ? "is-linking-source" : "",
          isLinkingCandidate ? "is-linking-candidate" : "",
          dropClass,
        ]
          .filter(Boolean)
          .join(" ")}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenContextMenu({
            itemId: item.id,
            itemTitle: item.title,
            x: e.clientX,
            y: e.clientY,
          });
        }}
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
          if (drag.source === "assignee" && drag.ids.includes(item.id)) return;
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

          const ctrlHeld = Boolean(e.ctrlKey || e.metaKey);
          let wantsFork = false;
          let wantsCopyHuman = false;
          if (ctrlHeld && drag.source === "assignee" && drag.uri) {
            if (isSelfAssigneeUri(drag.uri)) {
              wantsCopyHuman = true;
            } else {
              const ref = parseT3ThreadUri(drag.uri);
              wantsFork = Boolean(ref && isLocalT3Ref(ref, state.t3EnvironmentId));
            }
          } else if (ctrlHeld && drag.source === "note" && drag.ids.length === 1) {
            const draggedNote = state.notesById.get(drag.ids[0]);
            wantsFork = Boolean(
              draggedNote?.t3Ref && isLocalT3Ref(draggedNote.t3Ref, state.t3EnvironmentId)
            );
          }

          e.dataTransfer.dropEffect = wantsFork || wantsCopyHuman ? "copy" : "move";
          const rect = e.currentTarget.getBoundingClientRect();
          const relY = (e.clientY - rect.top) / rect.height;
          const pos: DropPosition =
            drag.source === "note" || drag.source === "assignee"
              ? "into"
              : relY < 0.25
                ? "before"
                : relY > 0.75
                  ? "after"
                  : "into";
          setDropState((prev) =>
            prev &&
            prev.id === item.id &&
            prev.position === pos &&
            Boolean(prev.fork) === wantsFork
              ? prev
              : { id: item.id, position: pos, fork: wantsFork }
          );
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const drag = dragRef.current;
          const isFork = Boolean(e.ctrlKey || e.metaKey);
          if (drag && dropState && dropState.id === item.id) {
            if (drag.source === "assignee" && drag.uri) {
              if (isFork) {
                if (isSelfAssigneeUri(drag.uri)) {
                  noteActions.assignAgentToItem(state, item.id, {
                    uri: drag.uri,
                    title: drag.title,
                  });
                } else {
                  const ref = parseT3ThreadUri(drag.uri);
                  if (ref && isLocalT3Ref(ref, state.t3EnvironmentId)) {
                    void noteActions.forkAgentToItem(state, ref.threadId, item.id);
                  } else {
                    noteActions.setStatusBanner(
                      state,
                      { kind: "error", message: "Only local T3 threads can be forked." },
                      4000
                    );
                  }
                }
              } else {
                noteActions.assignAgentToItem(state, item.id, {
                  uri: drag.uri,
                  title: drag.title,
                  sourceItemId: drag.ids[0],
                });
              }
            } else if (drag.source === "note") {
              for (const nid of drag.ids) {
                const draggedNote = state.notesById.get(nid);
                if (draggedNote?.t3Ref) {
                  if (isFork) {
                    if (isLocalT3Ref(draggedNote.t3Ref, state.t3EnvironmentId)) {
                      void noteActions.forkAgentToItem(state, draggedNote.t3Ref.threadId, item.id);
                    } else {
                      noteActions.setStatusBanner(
                        state,
                        { kind: "error", message: "Only local T3 threads can be forked." },
                        4000
                      );
                    }
                  } else {
                    noteActions.assignAgentToItem(state, item.id, {
                      uri: draggedNote.url,
                      title: draggedNote.text,
                      sourceNoteId: draggedNote.id,
                    });
                  }
                } else {
                  noteActions.reparentNote(state, nid, item.id);
                }
              }
            } else if (drag.source === "buffer-note") {
              for (const nid of drag.ids) {
                noteActions.promoteNoteToTree(state, nid, item.id, dropState.position);
              }
            } else {
              treeActions.moveItemsToTree(state, drag.ids, item.id, dropState.position);
            }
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
          {isSel ? "✓" : String(rowIndex + 1)}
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

            {item.isProjectSelf && !isEditing && (
              <span className="project-icon" title="Project" aria-label="Project">
                <ProjectIcon />
              </span>
            )}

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

            <div className="row-status-controls">
              {row.reviewable && (
                <span
                  className="untriaged-badge"
                  title="Untriaged (pending review)"
                  aria-label="Untriaged"
                >
                  <span className="untriaged-dot" />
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
                className={`ready-toggle ${item.isReady ? "active" : ""}`}
                title={item.isReady ? "Ready (click to clear)" : "Mark ready"}
                onClick={(e) => {
                  e.stopPropagation();
                  treeActions.toggleReadyItem(state, item.id);
                }}
              >
                <ReadyIcon />
              </button>

              {item.isInProgressExplicit && !item.assignee && (
                <span className="in-progress-badge" title="In progress" aria-label="In progress">
                  <InProgressIcon />
                </span>
              )}

              <button
                type="button"
                className={`freeze-toggle ${item.isFrozenSelf ? "active" : ""} ${
                  item.isFrozenRipened ? "ripened" : ""
                }`}
                title={
                  item.isFrozenSelf
                    ? frozenUntil
                      ? `Frozen until ${frozenUntil} (click to unfreeze)`
                      : "Frozen / Backlog (click to unfreeze)"
                    : "Freeze / Backlog"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  treeActions.toggleFreezeItem(state, item.id);
                }}
              >
                <SnowflakeIcon />
                {item.isFrozenSelf && frozenUntil && <span>{frozenUntil}</span>}
              </button>

              <button
                type="button"
                className={`done-toggle ${item.isDone ? "active" : ""}`}
                title={
                  item.isPeriodicSelf
                    ? "Complete current cycle and schedule next"
                    : item.isDone
                      ? "Done (click to reopen)"
                      : "Mark done"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  treeActions.toggleDoneItem(state, item.id);
                }}
              >
                <DoneIcon />
              </button>

              <button
                type="button"
                className={`reject-toggle ${item.isRejected ? "active" : ""}`}
                title={item.isRejected ? "Rejected (click to clear)" : "Mark rejected"}
                onClick={(e) => {
                  e.stopPropagation();
                  treeActions.toggleRejectItem(state, item.id);
                }}
              >
                <RejectIcon />
              </button>
            </div>

            {item.assignee && (
              <div
                className="row-assignee-slot"
                draggable
                onClick={(e) => e.stopPropagation()}
                onDragStart={(e) => {
                  e.stopPropagation();
                  dragRef.current = {
                    source: "assignee",
                    ids: [item.id],
                    uri: item.assignee,
                    title: assigneeTitle,
                  };
                  e.dataTransfer.effectAllowed = "copyMove";
                  e.dataTransfer.setData("text/plain", item.assignee);
                }}
                onDragEnd={(e) => {
                  e.stopPropagation();
                  dragRef.current = null;
                  setDropState(null);
                }}
              >
                <AgentChatPill
                  title={assigneeTitle}
                  tooltip={
                    assigneeIsHuman
                      ? `${assigneeTitle}\nDrag to move · Ctrl+drag to copy · right-click to rename`
                      : assigneeRef && assigneeIsLocalT3
                        ? `${assigneeTitle}\nClick to open in T3 · right-click to open here or rename · drag to reassign · Ctrl+drag to fork`
                        : `${assigneeTitle}\nDrag to reassign`
                  }
                  displayState={assigneeDisplayState}
                  isLocalT3={assigneeIsLocalT3}
                  isHuman={assigneeIsHuman}
                  isActiveChat={assigneeIsActiveChat}
                  isArchived={Boolean(assigneeLive?.archived)}
                  snoozedUntil={assigneeLive?.snoozed_until ?? null}
                  connected={state.t3Connected}
                  compact
                  onOpen={(e) => {
                    e.stopPropagation();
                    if (assigneeRef) {
                      void noteActions.openInT3(state, assigneeRef, assigneeWebUrl);
                    }
                  }}
                  onOpenHere={
                    assigneeRef && assigneeIsLocalT3
                      ? () => noteActions.openT3Chat(state, assigneeRef.threadId)
                      : undefined
                  }
                  onSelectState={
                    assigneeRef && assigneeIsLocalT3
                      ? (target, opts) =>
                          void noteActions
                            .setT3ThreadTargetState(state, assigneeRef.threadId, target, opts)
                            .catch(() => {})
                      : undefined
                  }
                  onRename={
                    assigneeIsHuman
                      ? (opts) => {
                          if (opts.title) noteActions.setSelfName(state, opts.title);
                        }
                      : assigneeRef && assigneeIsLocalT3
                        ? async (opts) => {
                            await noteActions.renameT3Agent(assigneeRef.threadId, opts);
                          }
                        : undefined
                  }
                />
                {item.isAssigneePending && assigneeRef && assigneeIsLocalT3 && (
                  <AgentDispatchButton state={state} item={item} />
                )}
                <button
                  type="button"
                  className="row-assignee-unassign"
                  title="Unassign"
                  onClick={(e) => {
                    e.stopPropagation();
                    noteActions.unassignItem(state, item.id, false);
                  }}
                >
                  ×
                </button>
              </div>
            )}
          </div>

          {isReviewCurrent && item.notes.trim() && (
            <div className="review-notes">{item.notes}</div>
          )}
        </div>

        <PhaseCell state={state} row={row} linking={Boolean(linking)} />
        <ImportanceCell state={state} itemId={item.id} importance={item.importance} />
      </div>
    );
  }
);
