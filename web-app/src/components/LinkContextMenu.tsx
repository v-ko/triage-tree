import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AppViewState, NoteViewState } from "../AppViewState";
import { copyTextToClipboard } from "../procedures/clipboard";
import { deleteLocalDocFile, openLocalDoc } from "../procedures/docs";
import { noteActions } from "../actions/notes";
import {
  CopyIcon,
  DocNoteIcon,
  ExternalLinkIcon,
  LinkNoteIcon,
  RejectIcon,
  ReviewDocIcon,
} from "./Icons";

export interface LinkContextMenuState {
  note: NoteViewState;
  x: number;
  y: number;
}

interface LinkContextMenuProps {
  state: AppViewState;
  menu: LinkContextMenuState | null;
  onClose: () => void;
}

export const LinkContextMenu: React.FC<LinkContextMenuProps> = ({ state, menu, onClose }) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [confirmNote, setConfirmNote] = useState<NoteViewState | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const note = menu?.note ?? null;
  const filePath = note?.filePath ?? null;
  const localFileKind = note?.localFileKind ?? null;
  const isMarkdownDoc = localFileKind === "review" || localFileKind === "doc";
  const isWebUrl = Boolean(note && !filePath && /^https?:\/\//i.test(note.url));

  useLayoutEffect(() => {
    if (!menu) {
      setPos(null);
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estW = 264;
    const estH = filePath ? (isMarkdownDoc ? 230 : 194) : isWebUrl ? 140 : 106;
    let left = menu.x;
    let top = menu.y;
    if (left + estW > vw - 10) left = Math.max(10, vw - estW - 10);
    if (top + estH > vh - 10) top = Math.max(10, vh - estH - 10);
    setPos({ top, left });
  }, [menu, filePath, isMarkdownDoc, isWebUrl]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onScroll = () => onClose();
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menu, onClose]);

  useEffect(() => {
    if (!confirmNote) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) {
        e.preventDefault();
        e.stopPropagation();
        setConfirmNote(null);
        setDeleteError(null);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [confirmNote, deleting]);

  const handleCopy = async (value: string, label: string) => {
    onClose();
    const ok = await copyTextToClipboard(value);
    noteActions.setStatusBanner(
      state,
      ok
        ? { kind: "info", message: `Copied ${label}` }
        : { kind: "error", message: `Could not copy ${label} to clipboard.` },
      ok ? 2200 : 4000
    );
  };

  const handleConfirmDeleteFile = async () => {
    if (!confirmNote || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteLocalDocFile(state, confirmNote.id);
      setConfirmNote(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const menuPortal =
    menu && note && pos
      ? createPortal(
          <div
            ref={menuRef}
            className="item-ctx-menu link-ctx-menu"
            role="menu"
            style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {filePath ? (
              <>
                <button
                  type="button"
                  className="item-ctx-primary"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    void openLocalDoc(state, note.url, isMarkdownDoc ? "gr" : "vscode");
                  }}
                >
                  <span className="item-ctx-icon">
                    {localFileKind === "review" ? <ReviewDocIcon /> : <DocNoteIcon />}
                  </span>
                  <span className="item-ctx-text">
                    <span className="item-ctx-title">
                      {isMarkdownDoc ? "Open in Guided Review" : "Open in VS Code"}
                    </span>
                  </span>
                </button>

                {isMarkdownDoc && (
                  <button
                    type="button"
                    className="item-ctx-primary"
                    role="menuitem"
                    onClick={() => {
                      onClose();
                      void openLocalDoc(state, note.url, "vscode");
                    }}
                  >
                    <span className="item-ctx-icon human">
                      <ExternalLinkIcon />
                    </span>
                    <span className="item-ctx-text">
                      <span className="item-ctx-title">Open raw file in VS Code</span>
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  className="item-ctx-primary"
                  role="menuitem"
                  onClick={() => void handleCopy(filePath, "file path")}
                >
                  <span className="item-ctx-icon copy">
                    <CopyIcon />
                  </span>
                  <span className="item-ctx-text">
                    <span className="item-ctx-title">Copy path</span>
                  </span>
                </button>

                <div className="item-ctx-sep" />

                <button
                  type="button"
                  className="item-ctx-primary"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    noteActions.deleteNote(state, note.id);
                  }}
                >
                  <span className="item-ctx-icon human">
                    <RejectIcon />
                  </span>
                  <span className="item-ctx-text">
                    <span className="item-ctx-title">Delete reference</span>
                    <span className="item-ctx-sub">Keep file on disk</span>
                  </span>
                </button>

                <button
                  type="button"
                  className="item-ctx-primary danger"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    setDeleteError(null);
                    setConfirmNote(note);
                  }}
                >
                  <span className="item-ctx-icon danger">
                    <RejectIcon />
                  </span>
                  <span className="item-ctx-text">
                    <span className="item-ctx-title">Delete file permanently…</span>
                    <span className="item-ctx-sub">Remove from disk and issue</span>
                  </span>
                </button>
              </>
            ) : (
              <>
                {isWebUrl && (
                  <button
                    type="button"
                    className="item-ctx-primary"
                    role="menuitem"
                    onClick={() => {
                      onClose();
                      window.open(note.url, "_blank", "noopener,noreferrer");
                    }}
                  >
                    <span className="item-ctx-icon">
                      <ExternalLinkIcon />
                    </span>
                    <span className="item-ctx-text">
                      <span className="item-ctx-title">Open in browser</span>
                    </span>
                  </button>
                )}

                {note.url && (
                  <button
                    type="button"
                    className="item-ctx-primary"
                    role="menuitem"
                    onClick={() => void handleCopy(note.url, isWebUrl ? "URL" : "URI")}
                  >
                    <span className="item-ctx-icon copy">
                      {isWebUrl ? <LinkNoteIcon /> : <CopyIcon />}
                    </span>
                    <span className="item-ctx-text">
                      <span className="item-ctx-title">{isWebUrl ? "Copy URL" : "Copy URI"}</span>
                    </span>
                  </button>
                )}

                <div className="item-ctx-sep" />

                <button
                  type="button"
                  className="item-ctx-primary"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    noteActions.deleteNote(state, note.id);
                  }}
                >
                  <span className="item-ctx-icon human">
                    <RejectIcon />
                  </span>
                  <span className="item-ctx-text">
                    <span className="item-ctx-title">Delete reference</span>
                  </span>
                </button>
              </>
            )}
          </div>,
          document.body
        )
      : null;

  const isFileMissingErr = Boolean(deleteError && /^file not found:/i.test(deleteError));

  const confirmPortal = confirmNote
    ? createPortal(
        <div
          className="archive-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="deleteFileConfirmTitle"
          onClick={() => {
            if (!deleting) {
              setConfirmNote(null);
              setDeleteError(null);
            }
          }}
        >
          <div className="confirm-delete-modal" onClick={(e) => e.stopPropagation()}>
            <div className="confirm-delete-title" id="deleteFileConfirmTitle">
              Delete file permanently?
            </div>
            <div className="confirm-delete-body">
              This permanently removes{" "}
              <strong>{confirmNote.fileBasename || confirmNote.title}</strong> from disk and
              deletes its link from this item. This cannot be undone.
            </div>
            {confirmNote.filePath && (
              <div className="confirm-delete-path" title={confirmNote.filePath}>
                {confirmNote.filePath}
              </div>
            )}
            {deleteError && <div className="item-ctx-error">{deleteError}</div>}
            <div className="confirm-delete-footer">
              <button
                type="button"
                className="detail-btn"
                disabled={deleting}
                onClick={() => {
                  setConfirmNote(null);
                  setDeleteError(null);
                }}
              >
                Cancel
              </button>
              <div className="spacer" />
              {isFileMissingErr && (
                <button
                  type="button"
                  className="detail-btn"
                  disabled={deleting}
                  onClick={() => {
                    noteActions.deleteNote(state, confirmNote.id);
                    setConfirmNote(null);
                    setDeleteError(null);
                  }}
                >
                  Remove reference only
                </button>
              )}
              <button
                type="button"
                className="detail-btn danger-solid"
                disabled={deleting}
                onClick={() => void handleConfirmDeleteFile()}
              >
                {deleting ? "Deleting…" : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )
    : null;

  return (
    <>
      {menuPortal}
      {confirmPortal}
    </>
  );
};
