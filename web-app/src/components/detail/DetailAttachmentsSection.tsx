import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import type { AppViewState, TreeNodeViewState } from "../../AppViewState";
import { noteActions } from "../../actions/notes";
import { extractDroppedResourceUris, parseFileUri } from "../../model/Note";
import { openLocalDoc, pickAndAttachLocalDoc } from "../../procedures/docs";
import { LinkContextMenu, type LinkContextMenuState } from "../LinkContextMenu";

export interface DetailAttachmentsSectionProps {
  state: AppViewState;
  item: TreeNodeViewState;
}

export const DetailAttachmentsSection: React.FC<DetailAttachmentsSectionProps> = observer(
  ({ state, item }) => {
    const [attachUri, setAttachUri] = useState("");
    const [attachTitle, setAttachTitle] = useState("");
    const [pickingFile, setPickingFile] = useState(false);
    const [linksDropActive, setLinksDropActive] = useState(false);
    const [linkCtxMenu, setLinkCtxMenu] = useState<LinkContextMenuState | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const attachedNotes = state.attachmentNotesByParentId.get(item.id) || [];

    const addAttachment = () => {
      const uri = attachUri.trim();
      if (!uri) return;
      const isFile = parseFileUri(uri) !== null;
      noteActions.addNote(state, item.id, uri, isFile ? "" : attachTitle.trim());
      setAttachUri("");
      setAttachTitle("");
    };

    const browseAttachment = async () => {
      if (pickingFile) return;
      setPickingFile(true);
      try {
        await pickAndAttachLocalDoc(state, item.id);
      } finally {
        if (mountedRef.current) setPickingFile(false);
      }
    };

    return (
      <>
        <div
          className={`detail-links-section ${linksDropActive ? "drop-active" : ""}`}
          onDragOver={(e) => {
            if (
              e.dataTransfer.types.includes("text/uri-list") ||
              e.dataTransfer.types.includes("text/plain") ||
              e.dataTransfer.types.includes("Files")
            ) {
              e.preventDefault();
              e.dataTransfer.dropEffect = "link";
              if (!linksDropActive) setLinksDropActive(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setLinksDropActive(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setLinksDropActive(false);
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
                    "Browser drops hide local file paths — use Browse… or drag from VS Code.",
                },
                5000
              );
            }
          }}
        >
          <span className="detail-label">Links ({attachedNotes.length})</span>
          {attachedNotes.length > 0 && (
            <div className="detail-meta-list">
              {attachedNotes.map((n) => {
                const isLocalFile = Boolean(n.filePath);
                const label = isLocalFile
                  ? n.fileBasename || n.filePath || n.url
                  : n.text || n.fileBasename || n.url;
                const tooltip = n.filePath ? `${label}\n${n.filePath}` : n.url || n.text;
                const isWebUrl = !isLocalFile && /^https?:\/\//i.test(n.url);
                return (
                  <div
                    key={n.id}
                    className="detail-meta-row"
                    onContextMenu={
                      !n.t3Ref
                        ? (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setLinkCtxMenu({ note: n, x: e.clientX, y: e.clientY });
                          }
                        : undefined
                    }
                  >
                    {n.localFileKind === "review" && (
                      <span className="note-doc-badge is-gr" title="Guided Review">
                        GR
                      </span>
                    )}
                    {isLocalFile ? (
                      <button
                        type="button"
                        className="detail-attach-link"
                        title={`${tooltip}\nClick to open in VS Code (Guided Review) · right-click for options`}
                        onClick={() => void openLocalDoc(state, n.url, "gr")}
                      >
                        {label}
                      </button>
                    ) : isWebUrl ? (
                      <button
                        type="button"
                        className="detail-attach-link"
                        title={`${tooltip}\nClick to open in browser · right-click for options`}
                        onClick={() => window.open(n.url, "_blank", "noopener,noreferrer")}
                      >
                        {label}
                      </button>
                    ) : (
                      <span className="detail-meta-val" title={tooltip}>
                        {label}
                      </span>
                    )}
                    <button
                      type="button"
                      className="detail-meta-del"
                      title={
                        isLocalFile ? "Delete reference (keep file on disk)" : "Delete reference"
                      }
                      onClick={() => noteActions.deleteNote(state, n.id)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="detail-meta-add">
            <input
              type="text"
              value={attachUri}
              placeholder="https://…, file://…, or /path/to/doc.md"
              onChange={(e) => setAttachUri(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addAttachment();
                }
              }}
            />
            {parseFileUri(attachUri) === null && (
              <input
                type="text"
                value={attachTitle}
                placeholder="title (optional)"
                onChange={(e) => setAttachTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addAttachment();
                  }
                }}
              />
            )}
            <button className="detail-chip" type="button" onClick={addAttachment}>
              + Link
            </button>
            <button
              className="detail-chip"
              type="button"
              disabled={pickingFile}
              title="Pick a local plan or Guided Review document"
              onClick={() => void browseAttachment()}
            >
              {pickingFile ? "Picking…" : "Browse…"}
            </button>
          </div>
        </div>
        <LinkContextMenu state={state} menu={linkCtxMenu} onClose={() => setLinkCtxMenu(null)} />
      </>
    );
  }
);
