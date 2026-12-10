import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import type { AppViewState, CommentViewState } from "../../AppViewState";
import { commentActions } from "../../actions/comments";
import { isSaveShortcut } from "../../model/shortcuts";
import { MarkdownContent, shouldStartEditOnPreviewClick } from "../MarkdownContent";

function formatCommentTimestamp(iso: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 45) return "just now";
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

function avatarInitial(name: string): string {
  const clean = name.trim();
  return clean ? clean.charAt(0).toUpperCase() : "M";
}

interface CommentCardProps {
  state: AppViewState;
  comment: CommentViewState;
  isEditing: boolean;
  onStartEdit: () => void;
  onEndEdit: () => void;
}

const CommentCard: React.FC<CommentCardProps> = observer(
  ({ state, comment, isEditing, onStartEdit, onEndEdit }) => {
    const [draftBody, setDraftBody] = useState(comment.body);
    const [tab, setTab] = useState<"write" | "preview">("write");
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const wasEditingRef = useRef<boolean>(false);
    const editCommentIdRef = useRef<string>(comment.id);

    useEffect(() => {
      const enteredEdit = isEditing && !wasEditingRef.current;
      const switchedComment = editCommentIdRef.current !== comment.id;
      if (enteredEdit || (isEditing && switchedComment)) {
        setDraftBody(comment.body);
        setTab("write");
      }
      wasEditingRef.current = isEditing;
      editCommentIdRef.current = comment.id;
      // Intentionally omit `comment.body` so remote sync updates never clobber an active edit draft
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isEditing, comment.id]);

    useLayoutEffect(() => {
      if (isEditing && tab === "write" && textareaRef.current) {
        const el = textareaRef.current;
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    }, [isEditing, tab]);

    const authorName = comment.author || state.selfName || "Me";
    const canSave = Boolean(draftBody.trim()) && draftBody !== comment.body;

    const handleSave = () => {
      if (!draftBody.trim()) return;
      commentActions.updateComment(state, comment.id, draftBody);
      onEndEdit();
    };

    const handleCancel = () => {
      setDraftBody(comment.body);
      setTab("write");
      onEndEdit();
    };

    const handleDelete = () => {
      commentActions.deleteComment(state, comment.id);
      if (isEditing) onEndEdit();
    };

    return (
      <article
        className={`detail-md-card detail-comment-card ${isEditing ? "is-editing" : ""}`}
        data-comment-id={comment.id}
        onKeyDown={(e) => {
          if (!isEditing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopPropagation();
            handleCancel();
            return;
          }
          if (((e.ctrlKey || e.metaKey) && e.key === "Enter") || isSaveShortcut(e)) {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopPropagation();
            if (draftBody.trim()) handleSave();
          }
        }}
      >
        <div className="detail-md-card-header">
          <span className="detail-comment-avatar" aria-hidden="true">
            {avatarInitial(authorName)}
          </span>
          <span className="detail-comment-author">{authorName}</span>
          {comment.createdAt && (
            <time
              className="detail-comment-time"
              dateTime={comment.createdAt}
              title={comment.createdAt}
            >
              {formatCommentTimestamp(comment.createdAt)}
            </time>
          )}
          {comment.isEdited && (
            <span className="detail-comment-edited" title={`Edited ${comment.modifiedAt}`}>
              · edited
            </span>
          )}
          <div className="spacer" />
          {isEditing ? (
            <div className="detail-md-tabs" role="tablist" aria-label="Comment editor mode">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "write"}
                className={`detail-md-tab ${tab === "write" ? "active" : ""}`}
                onClick={() => setTab("write")}
              >
                Write
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "preview"}
                className={`detail-md-tab ${tab === "preview" ? "active" : ""}`}
                onClick={() => setTab("preview")}
              >
                Preview
              </button>
            </div>
          ) : (
            <div className="detail-comment-actions">
              <button
                type="button"
                className="detail-md-edit-btn"
                title="Edit comment"
                onClick={onStartEdit}
              >
                Edit
              </button>
              <button
                type="button"
                className="detail-meta-del"
                title="Delete comment"
                onClick={handleDelete}
              >
                ×
              </button>
            </div>
          )}
        </div>

        <div className="detail-md-card-body">
          {isEditing ? (
            <>
              {tab === "write" ? (
                <textarea
                  ref={textareaRef}
                  className="detail-md-textarea detail-comment-textarea"
                  data-comment-editor={comment.id}
                  value={draftBody}
                  placeholder="Edit comment in Markdown…"
                  onChange={(e) => setDraftBody(e.target.value)}
                />
              ) : (
                <div className="detail-md-preview-box">
                  {draftBody.trim() ? (
                    <MarkdownContent text={draftBody} />
                  ) : (
                    <div className="detail-md-placeholder">Nothing to preview.</div>
                  )}
                </div>
              )}
              <div className="detail-comment-editor-footer">
                <span className="detail-comment-hint">Ctrl+Enter to save · Esc to cancel</span>
                <div className="spacer" />
                <button type="button" className="detail-btn" onClick={handleCancel}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="detail-btn primary"
                  disabled={!canSave}
                  onClick={handleSave}
                >
                  Update comment
                </button>
              </div>
            </>
          ) : (
            <div
              role="button"
              tabIndex={0}
              className="detail-md-preview-surface"
              data-comment-preview={comment.id}
              title="Click to edit comment"
              onClick={(e) => {
                if (!shouldStartEditOnPreviewClick(e)) return;
                onStartEdit();
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onStartEdit();
                }
              }}
            >
              <MarkdownContent text={comment.body} />
            </div>
          )}
        </div>
      </article>
    );
  }
);

export interface DetailCommentsSectionProps {
  state: AppViewState;
  itemId: string;
}

export const DetailCommentsSection: React.FC<DetailCommentsSectionProps> = observer(
  ({ state, itemId }) => {
    const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
    const [newBody, setNewBody] = useState("");
    const [composerTab, setComposerTab] = useState<"write" | "preview">("write");

    useEffect(() => {
      setEditingCommentId(null);
      setNewBody("");
      setComposerTab("write");
    }, [itemId]);

    const comments = state.getCommentsForNode(itemId);

    const submitNewComment = () => {
      if (!newBody.trim()) return;
      const created = commentActions.addComment(state, itemId, newBody, state.selfName || "Me");
      if (created) {
        setNewBody("");
        setComposerTab("write");
      }
    };

    return (
      <section className="detail-comments-section" aria-label="Comments">
        {comments.length > 0 && (
          <div className="detail-comments-timeline">
            {comments.map((comment) => (
              <CommentCard
                key={comment.id}
                state={state}
                comment={comment}
                isEditing={editingCommentId === comment.id}
                onStartEdit={() => setEditingCommentId(comment.id)}
                onEndEdit={() =>
                  setEditingCommentId((cur) => (cur === comment.id ? null : cur))
                }
              />
            ))}
          </div>
        )}

        <div
          className="detail-md-card detail-comment-composer"
          data-has-draft={newBody.trim() ? "true" : "false"}
          onKeyDown={(e) => {
            if (((e.ctrlKey || e.metaKey) && e.key === "Enter") || isSaveShortcut(e)) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
              submitNewComment();
              return;
            }
            if (e.key === "Escape" && newBody.trim()) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
              (document.activeElement as HTMLElement | null)?.blur?.();
            }
          }}
        >
          <div className="detail-md-card-header">
            <span className="detail-md-card-title">Add a comment</span>
            <div className="spacer" />
            <div className="detail-md-tabs" role="tablist" aria-label="New comment mode">
              <button
                type="button"
                role="tab"
                aria-selected={composerTab === "write"}
                className={`detail-md-tab ${composerTab === "write" ? "active" : ""}`}
                onClick={() => setComposerTab("write")}
              >
                Write
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={composerTab === "preview"}
                className={`detail-md-tab ${composerTab === "preview" ? "active" : ""}`}
                onClick={() => setComposerTab("preview")}
              >
                Preview
              </button>
            </div>
          </div>

          <div className="detail-md-card-body">
            {composerTab === "write" ? (
              <textarea
                className="detail-md-textarea detail-comment-textarea"
                data-detail-field="new-comment"
                value={newBody}
                placeholder="Leave a comment… (Markdown supported)"
                onChange={(e) => setNewBody(e.target.value)}
              />
            ) : (
              <div className="detail-md-preview-box">
                {newBody.trim() ? (
                  <MarkdownContent text={newBody} />
                ) : (
                  <div className="detail-md-placeholder">Nothing to preview.</div>
                )}
              </div>
            )}

            <div className="detail-comment-editor-footer">
              <span className="detail-comment-hint">Markdown supported · Ctrl+Enter to comment</span>
              <div className="spacer" />
              <button
                type="button"
                className="detail-btn primary"
                disabled={!newBody.trim()}
                onClick={submitNewComment}
              >
                Comment
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }
);
