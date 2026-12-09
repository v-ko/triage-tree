import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, NoteViewState } from "../AppViewState";
import { noteActions, type T3TargetState } from "../actions/notes";
import { openLocalDoc } from "../procedures/docs";
import {
  openInT3,
  openT3Chat,
  openThread,
  renameT3Agent,
  setT3ThreadTargetState,
} from "../procedures/t3";
import { isLocalT3Ref, t3ThreadWebUrl } from "../model/Note";
import type { DragPayload } from "./TreePane";
import { DocNoteIcon, ExternalLinkIcon, LinkNoteIcon, ReviewDocIcon } from "./Icons";
import { AgentChatPill } from "./AgentChatPill";
import type { LinkContextMenuState } from "./LinkContextMenu";

interface ResourceNoteRowProps {
  state: AppViewState;
  note: NoteViewState;
  depth: number;
  dragRef: React.MutableRefObject<DragPayload | null>;
  onOpenLinkContextMenu?: (menu: LinkContextMenuState) => void;
}

export const ResourceNoteRow: React.FC<ResourceNoteRowProps> = observer(
  ({ state, note, depth, dragRef, onOpenLinkContextMenu }) => {
    const [busy, setBusy] = useState(false);
    const t3Ref = note.t3Ref;
    const filePath = note.filePath;
    const localFileKind = note.localFileKind;
    const isLocalT3 = isLocalT3Ref(t3Ref, state.t3EnvironmentId);
    const live = t3Ref && isLocalT3 ? state.agentsById.get(t3Ref.threadId) ?? null : null;
    const displayTitle =
      filePath && !t3Ref
        ? note.fileBasename || filePath
        : (live?.rawName && live.rawName !== "New thread" ? live.rawName : "") ||
          note.text ||
          live?.name ||
          (t3Ref
            ? `T3 ${t3Ref.threadId.slice(0, 8)}`
            : note.fileBasename || note.url || "Note");
    const webUrl = note.url ? t3ThreadWebUrl(note.url, state.t3EnvironmentId) : null;
    const displayState = live?.displayState ?? "regular";

    const runTargetState = async (
      target: T3TargetState,
      opts?: { snoozedUntil?: string }
    ) => {
      if (!t3Ref || !isLocalT3 || busy) return;
      setBusy(true);
      try {
        await setT3ThreadTargetState(state, t3Ref.threadId, target, opts);
      } catch {
        // Live WS state remains authoritative if the command fails
      } finally {
        setBusy(false);
      }
    };

    const handleOpen = (e: React.MouseEvent) => {
      e.stopPropagation();
      if (t3Ref) {
        void openThread(state, t3Ref, webUrl);
        return;
      }
      if (filePath) {
        void openLocalDoc(state, note.url, "gr");
        return;
      }
      if (/^https?:\/\//i.test(note.url)) {
        window.open(note.url, "_blank", "noopener,noreferrer");
      }
    };

    const noteIcon =
      localFileKind === "review" ? (
        <ReviewDocIcon />
      ) : localFileKind === "doc" ? (
        <DocNoteIcon />
      ) : (
        <LinkNoteIcon />
      );

    const rowTooltip = filePath
      ? `${displayTitle}\n${filePath}\nClick to open in VS Code (Guided Review) · right-click for options`
      : note.url
        ? `${displayTitle}\n${note.url}\nRight-click for options`
        : displayTitle;

    return (
      <div
        data-note-id={note.id}
        className={[
          "note-row",
          t3Ref ? "is-t3" : "",
          localFileKind === "review" ? "is-gr-doc" : "",
          localFileKind === "doc" ? "is-md-doc" : "",
          displayState === "settled" ? "is-settled" : "",
          displayState === "done" ? "is-unread" : "",
          displayState === "running" ? "is-running" : "",
          displayState === "waiting" ? "is-waiting" : "",
          live?.archived ? "is-archived" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        onContextMenu={
          !t3Ref && onOpenLinkContextMenu
            ? (e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenLinkContextMenu({ note, x: e.clientX, y: e.clientY });
              }
            : undefined
        }
      >
        <div className="note-row-gutter" aria-hidden="true" />

        <div
          className="note-row-main"
          style={{ paddingLeft: `${12 + depth * 30}px` }}
          draggable
          onDragStart={(e) => {
            dragRef.current = { source: "note", ids: [note.id] };
            e.dataTransfer.effectAllowed = t3Ref ? "copyMove" : "move";
            e.dataTransfer.setData("text/plain", note.id);
          }}
          onDragEnd={() => {
            dragRef.current = null;
          }}
        >
          {t3Ref ? (
            <AgentChatPill
              title={displayTitle}
              tooltip={
                isLocalT3
                  ? `${displayTitle}\nClick to open in ${state.threadOpenTarget === "t3" ? "T3 Code" : "Chat window"} · right-click for options · drag onto an issue · Ctrl+drag to fork`
                  : `${displayTitle}\nRemote T3 thread — click to open in T3 Code`
              }
              displayState={displayState}
              isLocalT3={isLocalT3}
              isArchived={Boolean(live?.archived)}
              isOpenedInT3={isLocalT3 && state.isThreadOpenedInT3(t3Ref.threadId)}
              contextUsedTokens={live?.contextUsedTokens ?? null}
              contextMaxTokens={live?.contextMaxTokens ?? null}
              snoozedUntil={live?.snoozedUntil ?? null}
              hasNotes={Boolean(note.notesHint.trim())}
              notesHint={note.notesHint}
              connected={state.t3Connected}
              busy={busy}
              onOpen={handleOpen}
              altOpenLabel={
                state.threadOpenTarget === "t3"
                  ? "Open in Chat window"
                  : "Open in T3 Code"
              }
              onOpenAlt={
                isLocalT3
                  ? () => {
                      if (state.threadOpenTarget === "t3") {
                        void openT3Chat(state, t3Ref.threadId);
                      } else {
                        void openInT3(state, t3Ref, webUrl);
                      }
                    }
                  : undefined
              }
              onSelectState={(target, opts) => void runTargetState(target, opts)}
              onRename={async (opts) => {
                await renameT3Agent(t3Ref.threadId, opts);
              }}
            />
          ) : (
            <>
              <span className="note-row-icon" title={filePath || note.url || "Note"}>
                {noteIcon}
              </span>

              {localFileKind === "review" && (
                <span className="note-doc-badge is-gr" title="Guided Review">
                  GR
                </span>
              )}

              <button
                type="button"
                className="note-row-title-btn"
                title={rowTooltip}
                onClick={handleOpen}
              >
                <span className="note-row-title">{displayTitle}</span>
              </button>

              {note.notesHint.trim() && (
                <span className="note-hint" title={note.notesHint}>
                  ≡
                </span>
              )}
            </>
          )}
        </div>

        {/* Trailing hover controls */}
        <div className="note-row-actions">
          {t3Ref && (
            <button
              type="button"
              className="note-action-btn ext-btn"
              title={`Open thread in ${state.threadOpenTarget === "t3" ? "T3 Code" : "Chat window"}`}
              onClick={(e) => {
                e.stopPropagation();
                void openThread(state, t3Ref, webUrl);
              }}
            >
              <ExternalLinkIcon />
            </button>
          )}

          {filePath && (
            <button
              type="button"
              className="note-action-btn ext-btn"
              title="Open raw file in VS Code"
              onClick={(e) => {
                e.stopPropagation();
                void openLocalDoc(state, note.url, "vscode");
              }}
            >
              <ExternalLinkIcon />
            </button>
          )}

          <button
            type="button"
            className="note-action-btn del-btn"
            title={filePath ? "Delete reference (keep file on disk)" : "Delete reference"}
            onClick={(e) => {
              e.stopPropagation();
              noteActions.deleteNote(state, note.id);
            }}
          >
            ×
          </button>
        </div>
      </div>
    );
  }
);
