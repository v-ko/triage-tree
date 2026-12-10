import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MarkdownContent, shouldStartEditOnPreviewClick } from "../MarkdownContent";

export interface DetailDescriptionSectionProps {
  itemId: string;
  description: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onChange: (nextDescription: string) => void;
}

export const DetailDescriptionSection: React.FC<DetailDescriptionSectionProps> = ({
  itemId,
  description,
  editing,
  onEditingChange,
  onChange,
}) => {
  const [tab, setTab] = useState<"write" | "preview">("write");
  const cardRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setTab("write");
  }, [itemId]);

  useLayoutEffect(() => {
    if (editing && tab === "write" && textareaRef.current) {
      const el = textareaRef.current;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [editing, tab]);

  const startEditing = () => {
    setTab("write");
    onEditingChange(true);
  };

  const stopEditing = () => {
    setTab("write");
    onEditingChange(false);
  };

  const hasContent = Boolean(description.trim());

  return (
    <div
      ref={cardRef}
      className={`detail-md-card detail-desc-card ${editing ? "is-editing" : ""}`}
      onKeyDown={(e) => {
        if (editing && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.nativeEvent.stopPropagation();
          stopEditing();
        }
      }}
      onBlur={(e) => {
        if (!editing) return;
        const next = e.relatedTarget as Node | null;
        if (next && cardRef.current?.contains(next)) return;
        stopEditing();
      }}
    >
      <div className="detail-md-card-header">
        <span className="detail-md-card-title">Description</span>
        <div className="spacer" />
        {editing ? (
          <div className="detail-md-header-actions">
            <div className="detail-md-tabs" role="tablist" aria-label="Description editor mode">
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
            <button
              type="button"
              className="detail-chip"
              title="Finish editing description (Esc)"
              onClick={stopEditing}
            >
              Done
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="detail-md-edit-btn"
            title="Edit description (Markdown)"
            onClick={startEditing}
          >
            Edit
          </button>
        )}
      </div>

      <div className="detail-md-card-body">
        {editing ? (
          tab === "write" ? (
            <textarea
              id="detailNotes"
              ref={textareaRef}
              className="detail-notes detail-md-textarea"
              value={description}
              placeholder="Add a description in Markdown…"
              onChange={(e) => onChange(e.target.value)}
            />
          ) : (
            <div className="detail-md-preview-box">
              {hasContent ? (
                <MarkdownContent text={description} />
              ) : (
                <div className="detail-md-placeholder">Nothing to preview.</div>
              )}
            </div>
          )
        ) : (
          <div
            id="detailNotes"
            role="button"
            tabIndex={0}
            data-detail-md-preview="description"
            className={`detail-md-preview-surface ${hasContent ? "" : "is-empty"}`}
            title="Click to edit description"
            onClick={(e) => {
              if (!shouldStartEditOnPreviewClick(e)) return;
              startEditing();
            }}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                startEditing();
              }
            }}
          >
            {hasContent ? (
              <MarkdownContent text={description} />
            ) : (
              <span className="detail-md-placeholder">
                No description provided. Click to add…
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
