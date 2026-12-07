import React from "react";
import { AppViewState, ResolvedSuggestion } from "../AppViewState";
import { tandemActions } from "../actions/tandem";
import { isSaveShortcut } from "../model/shortcuts";
import { TREE_ROOT_ID } from "../model/TaskItem";

export interface SuggestionEditDraft {
  suggestionId: string;
  entityId: string;
  isNote: boolean;
  title: string;
  notes: string;
  frozen: boolean;
}

export function destinationPath(state: AppViewState, parentId: string): string {
  if (parentId === TREE_ROOT_ID) return "Root";
  const chain = state.getAncestorChain(parentId);
  if (chain.length > 0) return chain.join(" › ");
  return state.getTreeNode(parentId)?.title || parentId;
}

function standaloneBadge(r: ResolvedSuggestion): { label: string; cls: string } {
  const ti = r.treeInspection;
  if (ti.created.length > 0 && ti.bufferSourceIds.length === 0 && ti.moved.length === 0) {
    const first = ti.created[0];
    if (ti.created.length === 1) {
      if (first.entityKind === "chat") return { label: "New chat", cls: "tree-insert" };
      if (first.entityKind === "note") return { label: "New note", cls: "tree-insert" };
      return { label: first.isProject ? "New folder" : "New issue", cls: "tree-insert" };
    }
    return { label: `New (${ti.created.length})`, cls: "tree-insert" };
  }
  if (ti.moved.length > 0 || ti.bufferSourceIds.length > 0) {
    return { label: "Move", cls: "move" };
  }
  if (ti.updatedTitles.length > 0) {
    return { label: "Edit", cls: "replace" };
  }
  if (ti.deletedIds.length > 0) {
    return { label: "Delete", cls: "delete" };
  }
  return { label: "Change", cls: "tree-insert" };
}

interface SuggestionEntityEditorProps {
  draft: SuggestionEditDraft;
  onChange: (next: SuggestionEditDraft) => void;
  onCancel: () => void;
  onCommit: () => void;
  rows?: number;
}

export const SuggestionEntityEditor: React.FC<SuggestionEntityEditorProps> = ({
  draft,
  onChange,
  onCancel,
  onCommit,
  rows = 3,
}) => (
  <div
    className="sugg-inline-editor"
    onClick={(e) => e.stopPropagation()}
    onKeyDown={(e) => {
      if (isSaveShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        onCommit();
      }
    }}
  >
    <input
      type="text"
      className="sugg-edit-input"
      value={draft.title}
      placeholder={draft.isNote ? "Note text…" : "Issue title…"}
      autoFocus
      onChange={(e) => onChange({ ...draft, title: e.target.value })}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        } else if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          onCommit();
        }
      }}
    />
    {!draft.isNote && (
      <textarea
        className="sugg-edit-textarea"
        value={draft.notes}
        placeholder="Notes (optional)…"
        rows={rows}
        onChange={(e) => onChange({ ...draft, notes: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            onCommit();
          }
        }}
      />
    )}
    <div className="sugg-edit-bar">
      {!draft.isNote && (
        <label className="sugg-edit-check">
          <input
            type="checkbox"
            checked={draft.frozen}
            onChange={(e) => onChange({ ...draft, frozen: e.target.checked })}
          />
          <span>❄ Frozen</span>
        </label>
      )}
      <div className="spacer" />
      <button type="button" className="tandem-btn secondary compact" onClick={onCancel}>
        Cancel
      </button>
      <button type="button" className="tandem-btn primary compact" onClick={onCommit}>
        Save
      </button>
    </div>
  </div>
);

interface InlineSuggestionBarProps {
  state: AppViewState;
  resolved: ResolvedSuggestion;
  rawSourceText: string;
  editingSugg: SuggestionEditDraft | null;
  setEditingSugg: (next: SuggestionEditDraft | null) => void;
  onCommitEdit: () => void;
}

export const InlineSuggestionBar: React.FC<InlineSuggestionBarProps> = ({
  state,
  resolved,
  rawSourceText,
  editingSugg,
  setEditingSugg,
  onCommitEdit,
}) => {
  const { suggestion, treeInspection, problems } = resolved;
  const first = treeInspection.targets[0];
  const dest = first ? destinationPath(state, first.parentId) : "";
  const createdSingle = treeInspection.created.length === 1 ? treeInspection.created[0] : null;
  const movedSingle =
    !createdSingle &&
    treeInspection.moved.length === 1 &&
    treeInspection.moved[0].entityKind !== "chat"
      ? treeInspection.moved[0]
      : null;
  const isPromote = Boolean(createdSingle || movedSingle?.promoted);
  const editable = createdSingle ?? movedSingle;
  const renamedTitle =
    editable && editable.title.trim() !== rawSourceText.trim() ? editable.title : null;
  const isEditingPromoted = Boolean(
    editable &&
      editingSugg &&
      editingSugg.suggestionId === suggestion.id &&
      editingSugg.entityId === editable.id
  );

  return (
    <div className="buf-inline-sugg">
      <div className="buf-inline-sugg-dest">
        <span className="buf-inline-sugg-tag">{isPromote ? "→ Issue" : "→"}</span>
        <span className="buf-inline-sugg-path" title={dest}>
          {dest}
        </span>
      </div>
      {isEditingPromoted && editingSugg ? (
        <SuggestionEntityEditor
          draft={editingSugg}
          onChange={setEditingSugg}
          onCancel={() => setEditingSugg(null)}
          onCommit={onCommitEdit}
          rows={3}
        />
      ) : (
        <>
          {renamedTitle && (
            <div className="buf-inline-sugg-renamed" title={renamedTitle}>
              {renamedTitle}
            </div>
          )}
          {editable?.notes && <div className="sugg-change-notes">{editable.notes}</div>}
        </>
      )}
      {problems.length > 0 && (
        <ul className="tandem-problems">
          {problems.map((p, idx) => (
            <li key={idx}>{p}</li>
          ))}
        </ul>
      )}
      {!isEditingPromoted && (
        <div className="buf-inline-sugg-actions">
          {editable && (
            <button
              type="button"
              className="tandem-btn secondary compact"
              title="Edit proposed issue before accepting"
              onClick={(e) => {
                e.stopPropagation();
                setEditingSugg({
                  suggestionId: suggestion.id,
                  entityId: editable.id,
                  isNote: editable.entityKind !== "issue",
                  title: editable.title,
                  notes: editable.notes,
                  frozen: editable.isFrozen,
                });
              }}
            >
              Edit
            </button>
          )}
          <button
            type="button"
            className="tandem-btn secondary compact"
            onClick={(e) => {
              e.stopPropagation();
              tandemActions.declineSuggestion(state, suggestion.id);
            }}
          >
            Decline
          </button>
          <button
            type="button"
            className="tandem-btn primary compact"
            disabled={problems.length > 0}
            onClick={(e) => {
              e.stopPropagation();
              tandemActions.acceptSuggestion(state, suggestion.id);
            }}
          >
            Accept
          </button>
        </div>
      )}
    </div>
  );
};

interface StandaloneSuggestionCardProps {
  state: AppViewState;
  resolved: ResolvedSuggestion;
  isActive: boolean;
  isSelected: boolean;
  editingSugg: SuggestionEditDraft | null;
  setEditingSugg: (next: SuggestionEditDraft | null) => void;
  onCommitEdit: () => void;
  onSelect: (sid: string) => void;
}

export const StandaloneSuggestionCard: React.FC<StandaloneSuggestionCardProps> = ({
  state,
  resolved,
  isActive,
  isSelected,
  editingSugg,
  setEditingSugg,
  onCommitEdit,
  onSelect,
}) => {
  const { suggestion, treeInspection, problems } = resolved;
  const { label, cls } = standaloneBadge(resolved);
  const hasProblems = problems.length > 0;
  const firstTarget = treeInspection.targets[0];
  const dest =
    firstTarget && (firstTarget.kind === "insert" || firstTarget.kind === "move")
      ? destinationPath(state, firstTarget.parentId)
      : null;

  return (
    <article
      data-suggestion-id={suggestion.id}
      className={[
        "tandem-card",
        cls,
        isSelected ? "selected" : "",
        isActive ? "active" : "",
        hasProblems ? "has-problems" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onMouseEnter={() => tandemActions.setHoveredSuggestion(state, suggestion.id)}
      onMouseLeave={() => {
        if (state.hoveredSuggestionId === suggestion.id) {
          tandemActions.setHoveredSuggestion(state, null);
        }
      }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        onSelect(suggestion.id);
      }}
    >
      <header className="tandem-card-head">
        <span className={`tandem-badge ${cls}`}>{label}</span>
        {dest && (
          <span className="sugg-dest-path" title={dest}>
            → {dest}
          </span>
        )}
      </header>

      <div className="sugg-change-list">
        {treeInspection.created.map((c) => {
          const isEditingThis =
            editingSugg?.suggestionId === suggestion.id && editingSugg?.entityId === c.id;
          if (isEditingThis && editingSugg) {
            return (
              <SuggestionEntityEditor
                key={c.id}
                draft={editingSugg}
                onChange={setEditingSugg}
                onCancel={() => setEditingSugg(null)}
                onCommit={onCommitEdit}
                rows={4}
              />
            );
          }
          return (
            <div
              key={c.id}
              className="sugg-change-item"
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingSugg({
                  suggestionId: suggestion.id,
                  entityId: c.id,
                  isNote: c.entityKind !== "issue",
                  title: c.title,
                  notes: c.notes,
                  frozen: c.isFrozen,
                });
              }}
            >
              <div className="sugg-change-line create">
                <span className="sugg-change-sym">+</span>
                <span className="sugg-change-text">{c.title}</span>
                {c.isFrozen && (
                  <span className="sugg-mini-chip frozen" title="Frozen">
                    ❄
                  </span>
                )}
              </div>
              {c.notes && <div className="sugg-change-notes">{c.notes}</div>}
            </div>
          );
        })}
        {treeInspection.moved.map((m) => (
          <div key={m.id} className="sugg-change-line move">
            <span className="sugg-change-sym">→</span>
            <span className="sugg-change-text">{m.title}</span>
          </div>
        ))}
        {treeInspection.updatedTitles.map((t, idx) => (
          <div key={`u-${idx}`} className="sugg-change-line update">
            <span className="sugg-change-sym">✎</span>
            <span className="sugg-change-text">{t}</span>
          </div>
        ))}
        {treeInspection.deletedTitles.map((t, idx) => (
          <div key={`d-${idx}`} className="sugg-change-line delete">
            <span className="sugg-change-sym">×</span>
            <span className="sugg-change-text">{t}</span>
          </div>
        ))}
      </div>

      {hasProblems && (
        <ul className="tandem-problems">
          {problems.map((p, idx) => (
            <li key={idx}>{p}</li>
          ))}
        </ul>
      )}

      {editingSugg?.suggestionId !== suggestion.id && (
        <div className="tandem-card-actions">
          {treeInspection.created.length > 0 && (
            <button
              type="button"
              className="tandem-btn secondary compact"
              title="Edit proposed item before accepting"
              onClick={(e) => {
                e.stopPropagation();
                const first = treeInspection.created[0];
                setEditingSugg({
                  suggestionId: suggestion.id,
                  entityId: first.id,
                  isNote: first.entityKind !== "issue",
                  title: first.title,
                  notes: first.notes,
                  frozen: first.isFrozen,
                });
              }}
            >
              Edit
            </button>
          )}
          <button
            type="button"
            className="tandem-btn secondary compact"
            onClick={() => tandemActions.declineSuggestion(state, suggestion.id)}
          >
            Decline
          </button>
          <button
            type="button"
            className="tandem-btn primary compact"
            disabled={hasProblems}
            onClick={() => tandemActions.acceptSuggestion(state, suggestion.id)}
          >
            Accept
          </button>
        </div>
      )}
    </article>
  );
};
