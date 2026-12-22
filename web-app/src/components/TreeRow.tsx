import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AgentViewState, AppViewState, VisibleTreeRow } from "../AppViewState";
import { DropPosition, treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import {
  forkAgentToItem,
  openInT3,
  openT3Chat,
  openThread,
  renameT3Agent,
  setT3ThreadTargetState,
} from "../procedures/t3";
import { triage } from "../facade";
import { extractDroppedResourceUris } from "../model/Note";
import { buildRowBgImageStyle } from "../model/folderBackground";
import { isSaveShortcut } from "../model/shortcuts";
import { formatEuroDate, SELF_ASSIGNEE_URI } from "../model/TaskItem";
import { primaryWorktreeSlotId } from "../model/Worktree";
import {
  BlockedIcon,
  SunIcon,
  PeriodicIcon,
  PropertiesIcon,
  SnowflakeIcon,
} from "./Icons";
import { AgentChatPill } from "./AgentChatPill";
import { AgentDispatchButton } from "./AgentDispatchButton";
import type { ItemContextMenuState } from "./AssignNewAgentMenu";
import { ProjectStatusRollup } from "./ProjectStatusRollup";
import { StatusMenuButton } from "./StatusMenuButton";
import { ImportanceCell, PhaseCell, PriorityCell, TomatoesCell } from "./TreeRowCells";
import type { DragPayload } from "./TreePane";
import type { WorktreeContextMenuState } from "./WorktreeContextMenu";
import type { WorktreePopoverState } from "./WorktreePopover";

interface InlineTitleInputProps {
  initialValue: string;
  placeholder: string;
  onFinish: (value: string, cancelled: boolean) => void;
}

const InlineTitleInput: React.FC<InlineTitleInputProps> = ({
  initialValue,
  placeholder,
  onFinish,
}) => {
  const [draft, setDraft] = useState(initialValue);
  const finishedRef = useRef(false);

  const commit = (cancelled: boolean) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onFinish(draft, cancelled);
  };

  return (
    <input
      className="inline-input"
      autoFocus
      value={draft}
      placeholder={placeholder}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || isSaveShortcut(e)) {
          e.preventDefault();
          e.stopPropagation();
          commit(false);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          commit(true);
        }
      }}
      onBlur={() => commit(false)}
    />
  );
};

interface TreeRowProps {
  state: AppViewState;
  row: VisibleTreeRow;
  rowIndex: number;
  dragRef: React.MutableRefObject<DragPayload | null>;
  dropState: { id: string | null; position: DropPosition; fork?: boolean } | null;
  setDropState: React.Dispatch<
    React.SetStateAction<{ id: string | null; position: DropPosition; fork?: boolean } | null>
  >;
  paneRef: React.RefObject<HTMLDivElement>;
  rangeSelectingRef: React.MutableRefObject<boolean>;
  gutterDeselectIdRef: React.MutableRefObject<string | null>;
  isFocalBlocker: boolean;
  isFocalNext: boolean;
  rootMostSelection: (clickedId: string) => string[];
  onOpenContextMenu: (menu: ItemContextMenuState) => void;
  openWorktreeBadgeId?: string | null;
  onOpenWorktreePopover?: (popover: WorktreePopoverState) => void;
  onOpenWorktreeContextMenu?: (menu: WorktreeContextMenuState) => void;
}

export const TreeRow: React.FC<TreeRowProps> = observer(
  ({
    state,
    row,
    rowIndex,
    dragRef,
    dropState,
    setDropState,
    paneRef,
    rangeSelectingRef,
    gutterDeselectIdRef,
    isFocalBlocker,
    isFocalNext,
    rootMostSelection,
    onOpenContextMenu,
    openWorktreeBadgeId,
    onOpenWorktreePopover,
    onOpenWorktreeContextMenu,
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
    const isFolder = item.nodeKind === "folder";
    const isNote = item.nodeKind === "note";
    const linking = state.linkingDep;
    const isSel = state.selectedIds.has(item.id);
    const isReviewCurrent = state.reviewMode && state.reviewId === item.id;
    const isEditing = state.editingId === item.id;
    const canInlineEditTitle =
      !linking && state.selectedId === item.id && state.selectedIds.size === 1;
    const [showPropsTip, setShowPropsTip] = useState(false);
    const propsTipTimerRef = useRef<number | null>(null);

    const clearPropsTip = () => {
      if (propsTipTimerRef.current !== null) {
        window.clearTimeout(propsTipTimerRef.current);
        propsTipTimerRef.current = null;
      }
      setShowPropsTip(false);
    };

    const flashPropsTip = () => {
      if (propsTipTimerRef.current !== null) {
        window.clearTimeout(propsTipTimerRef.current);
      }
      setShowPropsTip(true);
      propsTipTimerRef.current = window.setTimeout(() => {
        propsTipTimerRef.current = null;
        setShowPropsTip(false);
      }, 1800);
    };

    useEffect(() => {
      return () => {
        if (propsTipTimerRef.current !== null) {
          window.clearTimeout(propsTipTimerRef.current);
        }
      };
    }, []);
    const isLinkingSource = linking?.itemId === item.id;
    const isLinkingCandidate = Boolean(linking && linking.itemId !== item.id);
    const isAgentDrag =
      dragRef.current?.source === "agent" || dragRef.current?.source === "human";
    const dropClass =
      dropState && dropState.id === item.id
        ? isAgentDrag
          ? dropState.fork
            ? "drop-fork"
            : "drop-assign"
          : `drop-${dropState.position}`
        : "";

    const nodeAgents = state.getAgentsForNode(item.id);
    const primaryAgent: AgentViewState | null = !isFolder ? (nodeAgents[0] ?? null) : null;
    const assigneeIsHuman = item.isAssigneeSelf;
    const isProjectFolder = item.nodeKind === "folder" && item.isProject;
    const folderBg = isFolder ? item.background : null;
    const isPeriodicFolder = item.nodeKind === "folder" && item.isPeriodicSelf;
    const isPeriodicGroup = isPeriodicFolder && row.periodicTemplateChildCount > 0;
    const inPeriodicTemplate = row.inPeriodicTemplate;
    const projectHasRepo = isProjectFolder && Boolean(state.getProjectWorkspace(item.id)?.repoPath);
    const projectWorktrees = projectHasRepo ? state.getWorktreeSlotsForProject(item.id) : [];
    const collapsedStatusEntries =
      isFolder && !isPeriodicFolder && !inPeriodicTemplate && isCollapsed && !isEditing
        ? state.getFolderStatusIndicators(item.id)
        : null;
    const explicitIssueWorktree =
      item.nodeKind === "issue" ? state.getExplicitWorktreeSlotForIssue(item.id) : null;

    const allBlockers = state
      .getDependsOnIds(item.id)
      .filter((id) => !(state.hidePrivate && state.isEffectivelyPrivate(id)));

    const depTooltip =
      allBlockers.length > 0
        ? `Blocked by: ${allBlockers
            .map((id) => state.getTreeNode(id)?.title || id)
            .join(", ")}\nClick to pick another blocker`
        : blockerCount > 0
          ? "Blocked by hidden private item\nClick to pick another blocker"
          : "Add blocker (click, then pick an item in the tree)";

    const renderAgentChip = (ag: AgentViewState, inProjectLobby: boolean) => {
      const isLocalT3 = ag.isLocalT3(state.t3EnvironmentId);
      const webUrl = ag.webUrl(state.t3EnvironmentId);

      return (
        <div
          key={ag.id}
          className="row-assignee-slot"
          draggable
          onClick={(e) => e.stopPropagation()}
          onDragStart={(e) => {
            e.stopPropagation();
            dragRef.current = {
              source: "agent",
              ids: [ag.id],
              sourceParentId: item.id,
              title: ag.name,
            };
            e.dataTransfer.effectAllowed = "copyMove";
            e.dataTransfer.setData("text/plain", ag.id);
          }}
          onDragEnd={(e) => {
            e.stopPropagation();
            dragRef.current = null;
            setDropState(null);
          }}
        >
          <AgentChatPill
            title={ag.name}
            tooltip={
              isLocalT3
                ? `${ag.name}\nClick to open in ${state.threadOpenTarget === "t3" ? "T3 Code" : "Vii"} · right-click for options · drag to reassign · Ctrl+drag to fork`
                : `${ag.name}\nRight-click to ${inProjectLobby ? "move to buffer" : "unassign"} · drag to reassign`
            }
            displayState={ag.displayState}
            isLocalT3={isLocalT3}
            isArchived={ag.archived}
            activeChatTarget={isLocalT3 ? state.activeChatTargetForThread(ag.id) : null}
            contextUsedTokens={ag.contextUsedTokens}
            contextMaxTokens={ag.contextMaxTokens}
            snoozedUntil={ag.snoozedUntil}
            connected={state.t3Connected}
            compact
            onOpen={(e) => {
              e.stopPropagation();
              void openThread(state, ag.t3Ref, webUrl);
            }}
            altOpenLabel={
              state.threadOpenTarget === "t3"
                ? "Open in Vii"
                : "Open in T3 Code"
            }
            onOpenAlt={
              isLocalT3
                ? () => {
                    if (state.threadOpenTarget === "t3") {
                      void openT3Chat(state, ag.id);
                    } else {
                      void openInT3(state, ag.t3Ref, webUrl);
                    }
                  }
                : undefined
            }
            onSelectState={
              isLocalT3
                ? (target, opts) =>
                    void setT3ThreadTargetState(state, ag.id, target, opts).catch(() => {})
                : undefined
            }
            onRename={
              isLocalT3
                ? async (opts) => {
                    await renameT3Agent(ag.id, opts);
                  }
                : undefined
            }
            onUnassign={() => noteActions.unparkAgent(state, ag.id)}
            unassignLabel={inProjectLobby ? "Move to Buffer" : "Unassign"}
          />
          {!inProjectLobby &&
            !ag.archived &&
            isLocalT3 &&
            item.nodeKind === "issue" && (
              <AgentDispatchButton
                state={state}
                item={item}
                agentId={ag.id}
                pendingDispatch={ag.pendingDispatch}
              />
            )}
        </div>
      );
    };

    return (
      <div
        data-id={item.id}
        className={[
          `row depth-${depth}`,
          isSel ? "selected" : "",
          isReviewCurrent ? "review-current" : "",
          effFrozen && !item.isDone && !item.isRejected ? "is-frozen" : "",
          item.isHotSelf && !item.isDone && !item.isRejected ? "is-hot" : "",
          effSettled ? "is-settled" : "",
          effPrivate ? "is-private" : "",
          isBlocked ? "is-blocked" : "",
          item.isDone ? "is-done" : "",
          item.isRejected ? "is-rejected" : "",
          isFolder ? "is-folder" : "",
          isProjectFolder ? "is-project" : "",
          folderBg ? "has-bg" : "",
          isPeriodicFolder ? "is-periodic-host" : "",
          isPeriodicGroup ? "is-periodic-group" : "",
          inPeriodicTemplate ? "in-periodic-template" : "",
          isNote ? "is-tree-note" : "",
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
            isFolder,
            x: e.clientX,
            y: e.clientY,
          });
        }}
        onMouseEnter={(e) => {
          if (rangeSelectingRef.current && state.rangeAnchorId) {
            if ((e.buttons & 1) === 0) {
              rangeSelectingRef.current = false;
            } else {
              if (gutterDeselectIdRef.current && gutterDeselectIdRef.current !== item.id) {
                gutterDeselectIdRef.current = null;
              }
              treeActions.selectRange(state, state.rangeAnchorId, item.id);
            }
          }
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
          if (!drag) {
            const types = Array.from(e.dataTransfer.types || []);
            if (
              types.includes("text/uri-list") ||
              types.includes("text/plain") ||
              types.includes("Files")
            ) {
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = "copy";
              setDropState((prev) =>
                prev && prev.id === item.id && prev.position === "into" && !prev.fork
                  ? prev
                  : { id: item.id, position: "into" }
              );
            }
            return;
          }
          if (drag.source === "agent" && drag.sourceParentId === item.id) return;
          if (drag.source === "human" && (drag.ids.includes(item.id) || isFolder)) return;
          if (drag.source === "tree") {
            if (
              drag.ids.includes(item.id) ||
              drag.ids.some((id) => state.isDescendant(id, item.id))
            ) {
              return;
            }
          }
          e.preventDefault();
          e.stopPropagation();

          const ctrlHeld = Boolean(e.ctrlKey || e.metaKey);
          let wantsFork = false;
          let wantsCopyHuman = false;
          if (ctrlHeld && drag.source === "agent" && drag.ids.length === 1) {
            const ag = state.agentsById.get(drag.ids[0]);
            wantsFork = Boolean(ag && ag.isLocalT3(state.t3EnvironmentId));
          } else if (ctrlHeld && drag.source === "human") {
            wantsCopyHuman = true;
          }

          e.dataTransfer.dropEffect = wantsFork || wantsCopyHuman ? "copy" : "move";
          const rect = e.currentTarget.getBoundingClientRect();
          const relY = (e.clientY - rect.top) / rect.height;
          const pos: DropPosition =
            drag.source === "note" || drag.source === "agent" || drag.source === "human"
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
        onDragLeave={(e) => {
          if (
            !dragRef.current &&
            dropState?.id === item.id &&
            !e.currentTarget.contains(e.relatedTarget as Node | null)
          ) {
            setDropState(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const drag = dragRef.current;
          const isFork = Boolean(e.ctrlKey || e.metaKey);
          if (!drag) {
            const uris = extractDroppedResourceUris(e.dataTransfer);
            if (uris.length > 0) {
              for (const uri of uris) {
                noteActions.addNote(state, item.id, uri, "");
              }
            } else if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              noteActions.setStatusBanner(
                state,
                {
                  kind: "info",
                  message:
                    "Browser drops hide local file paths — use Browse… in Details or drag from VS Code.",
                },
                5000
              );
            }
            setDropState(null);
            return;
          }
          if (drag && dropState && dropState.id === item.id) {
            if (drag.source === "agent") {
              for (const agId of drag.ids) {
                if (isFork) {
                  const ag = state.agentsById.get(agId);
                  if (ag && ag.isLocalT3(state.t3EnvironmentId)) {
                    void forkAgentToItem(state, ag.id, item.id);
                  } else {
                    noteActions.setStatusBanner(
                      state,
                      { kind: "error", message: "Only local T3 threads can be forked." },
                      4000
                    );
                  }
                } else {
                  noteActions.moveAgent(state, agId, item.id);
                }
              }
            } else if (drag.source === "human") {
              if (!isFolder) {
                noteActions.assignSelfToItem(
                  state,
                  item.id,
                  isFork ? undefined : drag.ids[0]
                );
              }
            } else if (drag.source === "note") {
              for (const nid of drag.ids) {
                noteActions.reparentNote(state, nid, item.id);
              }
            } else if (drag.source === "buffer-note") {
              for (const nid of drag.ids) {
                noteActions.moveBufferNoteToTree(state, nid, item.id, dropState.position);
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
            if (linking || e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            window.getSelection()?.removeAllRanges();
            paneRef.current?.focus({ preventScroll: true });
            if (e.shiftKey && state.rangeAnchorId) {
              gutterDeselectIdRef.current = null;
              rangeSelectingRef.current = true;
              treeActions.selectRange(state, state.rangeAnchorId, item.id);
            } else if (e.ctrlKey || e.metaKey) {
              gutterDeselectIdRef.current = null;
              treeActions.toggleSelect(state, item.id);
            } else {
              const alreadyOnlySelected =
                state.selectedId === item.id &&
                state.selectedIds.size === 1;
              gutterDeselectIdRef.current = alreadyOnlySelected ? item.id : null;
              rangeSelectingRef.current = true;
              if (!alreadyOnlySelected) {
                treeActions.selectSingle(state, item.id);
              } else if (state.rangeAnchorId !== item.id) {
                treeActions.setRangeAnchor(state, item.id);
              }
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

        {folderBg && (
          <div className="row-bg-layer" aria-hidden="true">
            <div
              className="row-bg-image"
              style={buildRowBgImageStyle(
                folderBg,
                triage.blobs.getUrl(folderBg.blob),
                state.themeResolvedMode
              )}
            />
          </div>
        )}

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
            window.getSelection()?.removeAllRanges();
            if (linking) {
              e.stopPropagation();
              treeActions.applyLinkingDep(state, item.id, e.shiftKey);
              return;
            }
            if (e.shiftKey && state.rangeAnchorId) {
              treeActions.selectRange(state, state.rangeAnchorId, item.id);
            } else if (e.ctrlKey || e.metaKey) {
              treeActions.toggleSelect(state, item.id);
            } else if (
              e.detail <= 1 &&
              !state.reviewMode &&
              state.selectedId === item.id &&
              state.selectedIds.size === 1 &&
              !(e.target as HTMLElement).closest(".row-props-hint")
            ) {
              treeActions.clearSelection(state);
            } else {
              treeActions.selectSingle(state, item.id);
            }
          }}
          onDoubleClick={(e) => {
            if (isEditing || linking) return;
            if (e.shiftKey || e.ctrlKey || e.metaKey) return;
            if (
              (e.target as HTMLElement).closest(
                "button, input, .chevron, .row-assignee-slot, .row-status-controls, .project-status-rollup"
              )
            ) {
              return;
            }
            e.stopPropagation();
            treeActions.selectSingle(state, item.id, { openDetail: true });
          }}
        >
          <div className={isReviewCurrent ? "review-title-line" : "normal-title-line"}>
            <span className={`row-title-cluster ${isEditing ? "is-editing" : ""}`}>
              <span
                className={`chevron ${hasChildren ? "" : "leaf"}`}
                onClick={(e) => {
                  e.stopPropagation();
                  treeActions.toggleCollapsed(state, item.id);
                }}
              >
                {isCollapsed ? "▸" : "▾"}
              </span>

              {isPeriodicFolder && (
                <span
                  className={`periodic-host-badge ${isPeriodicGroup ? "is-group" : ""}`}
                  title={
                    isPeriodicGroup
                      ? `Periodic schedule group (${item.periodSpec || "1w"}) · spawns ${row.periodicTemplateChildCount} template ${row.periodicTemplateChildCount === 1 ? "item" : "items"}${item.nextDue ? ` · next spawn ${formatEuroDate(item.nextDue)}` : ""}`
                      : `Standalone periodic task (${item.periodSpec || "1w"})${item.nextDue ? ` · next spawn ${formatEuroDate(item.nextDue)}` : ""}`
                  }
                >
                  <PeriodicIcon />
                  {item.periodSpec && <span>{item.periodSpec}</span>}
                  {isPeriodicGroup && (
                    <span className="periodic-host-count">· {row.periodicTemplateChildCount}</span>
                  )}
                </span>
              )}

              {isEditing ? (
                <InlineTitleInput
                  key={item.id}
                  initialValue={item.title}
                  placeholder={
                    isPeriodicFolder
                      ? "Periodic host title…"
                      : isFolder
                        ? "Folder title…"
                        : isNote
                          ? "Note or item…"
                          : "Item title…"
                  }
                  onFinish={(val, cancelled) => {
                    treeActions.finishInlineEdit(state, item.id, val, cancelled);
                    paneRef.current?.focus();
                  }}
                />
              ) : (
                <span
                  className={`row-title ${canInlineEditTitle ? "is-editable" : ""}`}
                  onClick={(e) => {
                    if (linking || e.shiftKey || e.ctrlKey || e.metaKey) return;
                    if (e.detail === 1 && canInlineEditTitle) {
                      e.stopPropagation();
                      treeActions.startInlineEdit(state, item.id);
                    }
                  }}
                >
                  {item.title}
                </span>
              )}

              {inPeriodicTemplate && (
                <span
                  className="periodic-template-badge"
                  title="Template item — copied into parent when its Periodic host spawns"
                >
                  Template
                </span>
              )}

              {!isReviewCurrent && item.description.trim() && (
                <span className="note-hint" title={item.description}>
                  ≡
                </span>
              )}
            </span>

            <div className="row-status-controls">
              {!isPeriodicFolder && (
                <StatusMenuButton state={state} item={row.item} effFrozen={effFrozen} />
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

              <span className="temp-toggle-group">
                <button
                  type="button"
                  className={`freeze-toggle ${item.isFrozenSelf ? "active" : ""}`}
                  title={
                    item.isFrozenSelf
                      ? "Frozen / Cold (click to turn off)"
                      : "Freeze / Cold"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    treeActions.toggleFreezeItem(state, item.id);
                  }}
                >
                  <SnowflakeIcon />
                </button>
                <button
                  type="button"
                  className={`hot-toggle ${item.isHotSelf ? "active" : ""}`}
                  title={
                    item.isHotSelf
                      ? "Hot (click to turn off)"
                      : "Mark Hot"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    treeActions.toggleHotItem(state, item.id);
                  }}
                >
                  <SunIcon />
                </button>
              </span>
            </div>

            {/* Project worktree / branch badges (only when bound to a Git Repo) */}
            {projectHasRepo && (
              <div className="project-worktree-badges">
                {projectWorktrees.length > 0 ? (
                  projectWorktrees.map((slot) => {
                    const locked = slot.isLocked;
                    const holderPrivate = Boolean(
                      slot.activeIssueId &&
                        state.hidePrivate &&
                        state.isEffectivelyPrivate(slot.activeIssueId)
                    );
                    const holderTitle = slot.activeIssueId
                      ? holderPrivate
                        ? "Private issue"
                        : state.getTreeNode(slot.activeIssueId)?.title || slot.activeIssueId
                      : slot.externalLockOwner
                        ? `external (${slot.externalLockOwner})`
                        : "";
                    const queueCount = state.getQueuedActionsForSlot(slot.id).length;
                    const syncParts: string[] = [];
                    if (slot.aheadCount > 0) syncParts.push(`↑${slot.aheadCount} ahead`);
                    if (slot.behindCount > 0) syncParts.push(`↓${slot.behindCount} behind`);
                    const syncSuffix =
                      syncParts.length > 0
                        ? ` · ${syncParts.join(", ")}${slot.upstream ? ` (${slot.upstream})` : ""}`
                        : "";
                    const isOpen = openWorktreeBadgeId === slot.id;
                    return (
                      <button
                        key={slot.id}
                        type="button"
                        data-worktree-badge-id={slot.id}
                        data-worktree-project-id={item.id}
                        aria-expanded={isOpen}
                        className={[
                          "project-wt-badge",
                          slot.isPrimary ? "is-primary" : "is-linked",
                          locked ? "is-locked" : "",
                          slot.behindCount > 0 ? "is-behind" : "",
                          queueCount > 0 ? "has-queue" : "",
                          isOpen ? "is-open" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        title={
                          locked
                            ? `Worktree ${slot.label} — locked by "${holderTitle}"${queueCount > 0 ? ` (${queueCount} queued)` : ""}${syncSuffix} · click to manage, right-click for Git Pull/Push`
                            : `Worktree ${slot.label} — unlocked${syncSuffix} · click to manage, right-click for Git Pull/Push`
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = e.currentTarget.getBoundingClientRect();
                          onOpenWorktreePopover?.({
                            projectId: item.id,
                            slotId: slot.id,
                            x: rect.left,
                            y: rect.bottom + 4,
                          });
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onOpenWorktreeContextMenu?.({
                            projectId: item.id,
                            slotId: slot.id,
                            x: e.clientX,
                            y: e.clientY,
                          });
                        }}
                        onMouseDown={(e) => e.stopPropagation()}
                      >
                        {locked && <span className="project-wt-lock-dot" aria-hidden="true" />}
                        <span className="project-wt-glyph" aria-hidden="true">
                          ⎇
                        </span>
                        <span className="project-wt-label">{slot.label}</span>
                        {slot.aheadCount > 0 && (
                          <span className="project-wt-sync-up" aria-label={`${slot.aheadCount} ahead`}>
                            ↑{slot.aheadCount}
                          </span>
                        )}
                        {slot.behindCount > 0 && (
                          <span className="project-wt-sync-down" aria-label={`${slot.behindCount} behind`}>
                            ↓{slot.behindCount}
                          </span>
                        )}
                        {queueCount > 0 && (
                          <span className="project-wt-queue-count">+{queueCount}</span>
                        )}
                      </button>
                    );
                  })
                ) : (
                  (() => {
                    const fallbackBadgeId = primaryWorktreeSlotId(item.id);
                    const isOpen = openWorktreeBadgeId === fallbackBadgeId;
                    return (
                      <button
                        type="button"
                        data-worktree-badge-id={fallbackBadgeId}
                        data-worktree-project-id={item.id}
                        aria-expanded={isOpen}
                        className={[
                          "project-wt-badge",
                          "is-primary",
                          isOpen ? "is-open" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        title="Primary worktree (main) — click to bind repo, refresh, or add worktree"
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = e.currentTarget.getBoundingClientRect();
                          onOpenWorktreePopover?.({
                            projectId: item.id,
                            slotId: null,
                            x: rect.left,
                            y: rect.bottom + 4,
                          });
                        }}
                        onMouseDown={(e) => e.stopPropagation()}
                      >
                        <span className="project-wt-glyph" aria-hidden="true">
                          ⎇
                        </span>
                        <span className="project-wt-label">main</span>
                      </button>
                    );
                  })()
                )}
              </div>
            )}

            {/* Non-primary worktree indicator on an Issue row */}
            {explicitIssueWorktree && (
              <span
                className={[
                  "issue-wt-tag",
                  explicitIssueWorktree.behindCount > 0 ? "is-behind" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={`Targets worktree ${explicitIssueWorktree.label}${
                  explicitIssueWorktree.aheadCount > 0 || explicitIssueWorktree.behindCount > 0
                    ? ` · ${[
                        explicitIssueWorktree.aheadCount > 0
                          ? `↑${explicitIssueWorktree.aheadCount} ahead`
                          : "",
                        explicitIssueWorktree.behindCount > 0
                          ? `↓${explicitIssueWorktree.behindCount} behind`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}`
                    : ""
                }${explicitIssueWorktree.worktreePath ? `\n${explicitIssueWorktree.worktreePath}` : ""}`}
                onClick={(e) => e.stopPropagation()}
              >
                <span>⎇ {explicitIssueWorktree.label}</span>
                {explicitIssueWorktree.aheadCount > 0 && (
                  <span
                    className="project-wt-sync-up"
                    aria-label={`${explicitIssueWorktree.aheadCount} ahead`}
                  >
                    ↑{explicitIssueWorktree.aheadCount}
                  </span>
                )}
                {explicitIssueWorktree.behindCount > 0 && (
                  <span
                    className="project-wt-sync-down"
                    aria-label={`${explicitIssueWorktree.behindCount} behind`}
                  >
                    ↓{explicitIssueWorktree.behindCount}
                  </span>
                )}
              </span>
            )}

            {/* Folder lobby: 0..N agents parked directly on the Folder row */}
            {isFolder && nodeAgents.length > 0 && (
              <div className="project-lobby-agents">
                {nodeAgents.map((ag) => renderAgentChip(ag, true))}
              </div>
            )}

            {/* TaskItem single assignee: T3 Agent or human self */}
            {!isFolder && primaryAgent && renderAgentChip(primaryAgent, false)}

            {!isFolder && !primaryAgent && assigneeIsHuman && (
              <div
                className="row-assignee-slot"
                draggable
                onClick={(e) => e.stopPropagation()}
                onDragStart={(e) => {
                  e.stopPropagation();
                  dragRef.current = {
                    source: "human",
                    ids: [item.id],
                    uri: SELF_ASSIGNEE_URI,
                    title: state.selfName || "Me",
                  };
                  e.dataTransfer.effectAllowed = "copyMove";
                  e.dataTransfer.setData("text/plain", SELF_ASSIGNEE_URI);
                }}
                onDragEnd={(e) => {
                  e.stopPropagation();
                  dragRef.current = null;
                  setDropState(null);
                }}
              >
                <AgentChatPill
                  title={state.selfName || "Me"}
                  tooltip={`${state.selfName || "Me"}\nDrag to move · Ctrl+drag to copy · right-click for options`}
                  displayState="regular"
                  isLocalT3={false}
                  isHuman
                  connected={state.t3Connected}
                  compact
                  onOpen={(e) => e.stopPropagation()}
                  onRename={(opts) => {
                    if (opts.title) noteActions.setSelfName(state, opts.title);
                  }}
                  onUnassign={() => noteActions.unassignItem(state, item.id, false)}
                  unassignLabel="Unassign"
                />
              </div>
            )}

            {/* Collapsed folder/project child status indicators (1 row -> 2 rows -> tomato-style shrink) */}
            {collapsedStatusEntries && collapsedStatusEntries.length > 0 && (
              <ProjectStatusRollup
                state={state}
                entries={collapsedStatusEntries}
                linking={Boolean(linking)}
              />
            )}

            {!isEditing && !linking && (
              <span
                className={`row-props-hint ${state.detailId === item.id ? "active" : ""}`}
                title={showPropsTip ? undefined : "Double-click to edit"}
                aria-label="Double-click to edit properties"
                onClick={(e) => {
                  if (e.shiftKey || e.ctrlKey || e.metaKey) return;
                  if (e.detail === 1 && !state.detailId) {
                    flashPropsTip();
                  } else {
                    clearPropsTip();
                  }
                }}
                onDoubleClick={clearPropsTip}
                onMouseLeave={clearPropsTip}
              >
                <PropertiesIcon />
                {showPropsTip && (
                  <span className="row-props-tooltip" role="tooltip">
                    Double-click to edit
                  </span>
                )}
              </span>
            )}
          </div>

          {isReviewCurrent && item.description.trim() && (
            <div className="review-notes">{item.description}</div>
          )}
        </div>

        <TomatoesCell
          state={state}
          itemId={item.id}
          tomatoes={item.tomatoes}
          disabled={isFolder || inPeriodicTemplate}
        />
        {state.combinePriorityColumn ? (
          <PriorityCell
            state={state}
            row={row}
            linking={Boolean(linking)}
          />
        ) : (
          <>
            <PhaseCell state={state} row={row} linking={Boolean(linking)} />
            <ImportanceCell
              state={state}
              itemId={item.id}
              prism={row.prism}
              disabled={isPeriodicGroup}
            />
          </>
        )}
      </div>
    );
  }
);
