import React, { useCallback, useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { type DetailDraft, type EditableItemKind, treeActions } from "../actions/tree";
import { copyItemRefsToClipboard } from "../procedures/clipboard";
import {
  computePeriodicSchedule,
  todayIso,
  type IssueStatus,
} from "../model/TaskItem";
import { isSaveShortcut } from "../model/shortcuts";
import { DurationControl } from "./DurationControl";
import { CheckMarkIcon, CopyIcon, SnowflakeIcon, SunIcon } from "./Icons";
import { PeriodicControl } from "./PeriodicControl";
import { draftFromItem, isDraftEqual } from "./detail/detailDraft";
import { DetailAssigneeSection } from "./detail/DetailAssigneeSection";
import { DetailWorktreeSection } from "./detail/DetailWorktreeSection";
import { DetailImportanceSection } from "./detail/DetailImportanceSection";
import { DetailTemplateLeewaySection } from "./detail/DetailTemplateLeewaySection";
import { DetailDependenciesSection } from "./detail/DetailDependenciesSection";
import { DetailMetadataSection } from "./detail/DetailMetadataSection";
import { DetailAttachmentsSection } from "./detail/DetailAttachmentsSection";
import { DetailProjectSection } from "./detail/DetailProjectSection";

const ISSUE_STATUS_OPTIONS: [IssueStatus, string][] = [
  ["", "Draft"],
  ["ready", "Ready"],
  ["in-progress", "In Progress"],
  ["review-needed", "Review needed"],
  ["qa-needed", "QA needed"],
  ["done", "Done"],
  ["rejected", "Rejected"],
];

const ITEM_KIND_OPTIONS: [EditableItemKind, string][] = [
  ["note", "Note"],
  ["issue", "Issue"],
  ["folder", "Folder"],
  ["project", "Project"],
  ["periodic", "Periodic"],
];

export const DetailPane: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const [draft, setDraft] = useState<DetailDraft | null>(null);
  const [metaKey, setMetaKey] = useState("");
  const [metaVal, setMetaVal] = useState("");
  const [copiedRef, setCopiedRef] = useState(false);
  const [projectResetToken, setProjectResetToken] = useState(0);

  const copiedTimerRef = useRef<number | null>(null);
  const bgModalOpenRef = useRef<boolean>(false);
  const paneRef = useRef<HTMLElement | null>(null);
  const draftItemIdRef = useRef<string | null>(null);
  const prevBaselineRef = useRef<DetailDraft | null>(null);
  const saveRef = useRef<() => void>(() => {});
  const closeRef = useRef<() => void>(() => {});
  const isDirtyRef = useRef<boolean>(false);
  const clearImpPreviewRef = useRef<() => void>(() => {});

  const handleBgModalOpenChange = useCallback((open: boolean) => {
    bgModalOpenRef.current = open;
  }, []);

  const item = state.detailItem;
  const baseline = item ? draftFromItem(item, state) : null;

  // Resolve current draft synchronously so switching items or external updates while clean never flicker
  let activeDraft: DetailDraft | null = null;
  if (item && baseline) {
    if (draftItemIdRef.current !== item.id) {
      activeDraft = baseline;
    } else if (draft === null) {
      activeDraft = baseline;
    } else if (prevBaselineRef.current && isDraftEqual(draft, prevBaselineRef.current)) {
      activeDraft = baseline;
    } else {
      activeDraft = draft;
    }
  }

  // Keep refs & reset local inputs when switching items or closing panel
  useEffect(() => {
    const nextId = item?.id ?? null;
    if (draftItemIdRef.current !== nextId) {
      clearImpPreviewRef.current();
      draftItemIdRef.current = nextId;
      setDraft(null);
      setMetaKey("");
      setMetaVal("");
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      setCopiedRef(false);
    } else if (draft !== null && baseline && isDraftEqual(draft, baseline)) {
      setDraft(null);
    }
    prevBaselineRef.current = baseline;
  }, [item?.id, baseline, draft]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const isDirty = Boolean(
    baseline &&
      activeDraft &&
      (!isDraftEqual(activeDraft, baseline) || Boolean(metaKey.trim()))
  );

  const handleSave = () => {
    clearImpPreviewRef.current();
    setProjectResetToken((t) => t + 1);
    if (!item || !activeDraft) return;
    if (isDirty) {
      let nextDraft = activeDraft;
      if (metaKey.trim()) {
        nextDraft = {
          ...activeDraft,
          metadata: {
            ...activeDraft.metadata,
            [metaKey.trim()]: metaVal.trim() || "true",
          },
        };
        setMetaKey("");
        setMetaVal("");
      }
      treeActions.saveDetailDraft(state, item.id, nextDraft);
    }
    setDraft(null);
    treeActions.closeDetail(state);
  };

  const handleCancel = () => {
    clearImpPreviewRef.current();
    setProjectResetToken((t) => t + 1);
    setDraft(null);
    setMetaKey("");
    setMetaVal("");
  };

  const handleDelete = () => {
    if (!item) return;
    const label = item.title.trim() || "this item";
    const childCount = (state.childrenByParentId.get(item.id) || []).filter(
      (c) => !c.isArchivedSelf
    ).length;
    const msg =
      childCount > 0
        ? `Delete "${label}" and its ${childCount} child ${childCount === 1 ? "item" : "items"}?`
        : `Delete "${label}"?`;
    if (!window.confirm(msg)) return;
    clearImpPreviewRef.current();
    treeActions.deleteItem(state, item.id);
  };

  const handleClose = () => {
    clearImpPreviewRef.current();
    setProjectResetToken((t) => t + 1);
    setDraft(null);
    setMetaKey("");
    setMetaVal("");
    treeActions.closeDetail(state);
  };

  saveRef.current = handleSave;
  closeRef.current = handleClose;
  isDirtyRef.current = isDirty;

  // Ctrl+S / Cmd+S to save & close, and Esc to cancel/close (even while editing inputs in DetailPane)
  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        bgModalOpenRef.current ||
        document.querySelector(".settings-modal-backdrop, .archive-modal-backdrop, .modal-backdrop")
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const insidePane = Boolean(paneRef.current && target && paneRef.current.contains(target));
      const tag = target?.tagName;
      const inExternalInput =
        !insidePane &&
        (tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          Boolean(target?.isContentEditable));

      if (isSaveShortcut(e)) {
        if (inExternalInput) return;
        e.preventDefault();
        e.stopPropagation();
        saveRef.current();
        return;
      }
      if (e.key === "Escape") {
        if (state.linkingDep) return;
        if (inExternalInput) return;
        const inPaneInput =
          insidePane &&
          (tag === "INPUT" ||
            tag === "TEXTAREA" ||
            tag === "SELECT" ||
            Boolean(target?.isContentEditable));
        e.preventDefault();
        e.stopPropagation();
        if (state.reviewMode && !isDirtyRef.current && !inPaneInput) {
          treeActions.setReviewMode(state, false);
          return;
        }
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [Boolean(item), state]);

  if (!item || !activeDraft) return null;

  const updateDraft = (updater: (cur: DetailDraft) => DetailDraft) => {
    setDraft((prev) => {
      const base = prev ?? activeDraft;
      return updater(base);
    });
  };

  const draftIsPeriodic = activeDraft.kind === "periodic";
  const draftIsProject = activeDraft.kind === "project";
  const draftIsFolder = activeDraft.kind === "folder" || draftIsProject || draftIsPeriodic;
  const draftIsNote = activeDraft.kind === "note";
  const isStoredFolder = item.nodeKind === "folder";
  const enclosingPeriodicHost = state.getEnclosingPeriodicHost(item.id);
  const inPeriodicTemplate = enclosingPeriodicHost !== null;

  const addMeta = () => {
    const cleanKey = metaKey.trim();
    if (!cleanKey) return;
    updateDraft((cur) => ({
      ...cur,
      metadata: { ...cur.metadata, [cleanKey]: metaVal.trim() || "true" },
    }));
    setMetaKey("");
    setMetaVal("");
  };

  return (
    <aside ref={paneRef} className="detail-pane" aria-label="Item properties">
      <div className="detail-header">
        <span className="detail-header-title">
          {draftIsPeriodic
            ? "Periodic"
            : draftIsProject
              ? "Project"
              : draftIsFolder
                ? "Folder"
                : draftIsNote
                  ? "Note"
                  : "Issue"}
        </span>
        <button
          type="button"
          className={`detail-copy-ref-btn ${copiedRef ? "copied" : ""}`}
          title="Copy reference for agent chat (Ctrl+C)"
          onClick={() => {
            void copyItemRefsToClipboard(state, [item.id]).then((ok) => {
              if (!ok) return;
              setCopiedRef(true);
              if (copiedTimerRef.current !== null) {
                window.clearTimeout(copiedTimerRef.current);
              }
              copiedTimerRef.current = window.setTimeout(() => {
                copiedTimerRef.current = null;
                setCopiedRef(false);
              }, 1800);
            });
          }}
        >
          {copiedRef ? <CheckMarkIcon /> : <CopyIcon />}
          <span>{copiedRef ? "Copied" : item.id}</span>
        </button>
        {isDirty && <span className="detail-unsaved-badge">Unsaved</span>}
        <div className="spacer" />
        <button
          className="panel-close-btn"
          type="button"
          title="Close panel (Esc)"
          onClick={handleClose}
        >
          ×
        </button>
      </div>

      <div className="detail-body">
        {inPeriodicTemplate && (
          <div className="detail-template-banner">
            Template item — copied into parent when its Periodic host spawns.
          </div>
        )}
        <div>
          <label className="detail-label" htmlFor="detailTitle">
            Title
          </label>
          <input
            id="detailTitle"
            className="detail-title-input"
            type="text"
            value={activeDraft.title}
            placeholder={
              draftIsPeriodic
                ? "Periodic host title…"
                : draftIsProject
                  ? "Project title…"
                  : draftIsFolder
                    ? "Folder title…"
                    : draftIsNote && activeDraft.url
                      ? "Optional title…"
                      : "Item title…"
            }
            onChange={(e) => {
              const val = e.target.value;
              updateDraft((cur) => ({ ...cur, title: val }));
            }}
          />
        </div>

        {draftIsNote && (activeDraft.url || (item.nodeKind === "note" && item.url)) && (
          <div>
            <label className="detail-label" htmlFor="detailUrl">
              URL
            </label>
            <input
              id="detailUrl"
              className="detail-title-input"
              type="text"
              value={activeDraft.url}
              placeholder="https://… or URI"
              onChange={(e) => {
                const val = e.target.value;
                updateDraft((cur) => ({ ...cur, url: val }));
              }}
            />
          </div>
        )}

        <div>
          <label className="detail-label" htmlFor="detailNotes">
            Description
          </label>
          <textarea
            id="detailNotes"
            className="detail-notes"
            value={activeDraft.description}
            placeholder="Notes, links, context…"
            onChange={(e) => {
              const val = e.target.value;
              updateDraft((cur) => ({ ...cur, description: val }));
            }}
          />
        </div>

        <DetailAssigneeSection state={state} item={item} />

        <DetailWorktreeSection key={`wt-${item.id}`} state={state} item={item} />

        <DetailImportanceSection
          key={`imp-${item.id}`}
          state={state}
          item={item}
          draftImportance={activeDraft.importance}
          baselineImportance={baseline ? baseline.importance : item.importance}
          clearPreviewRef={clearImpPreviewRef}
          onChangeImportance={(val) =>
            updateDraft((cur) => ({
              ...cur,
              importance: val,
              kind: cur.kind === "note" && val !== null ? "issue" : cur.kind,
            }))
          }
        />

        {draftIsPeriodic && (() => {
          const periodicAnchor =
            activeDraft.periodAnchor || item.createdAt.slice(0, 10) || todayIso();
          const sched = computePeriodicSchedule(
            activeDraft.period || "1w",
            activeDraft.periodDays,
            periodicAnchor,
            todayIso()
          );
          const canSpawnHost = Boolean(isStoredFolder && item.isPeriodicSelf);
          const currentSpawnedNodes =
            canSpawnHost && sched ? state.getPeriodicSpawnedNodes(item.id, sched.current) : [];
          const nextSpawnedNodes =
            canSpawnHost && sched ? state.getPeriodicSpawnedNodes(item.id, sched.next) : [];
          return (
            <PeriodicControl
              key={item.id}
              period={activeDraft.period}
              periodDays={activeDraft.periodDays}
              periodAnchor={activeDraft.periodAnchor}
              periodLeeway={activeDraft.periodLeeway}
              createdAt={item.createdAt}
              canSpawn={canSpawnHost}
              currentSpawnedNodes={currentSpawnedNodes}
              nextSpawnedNodes={nextSpawnedNodes}
              onCommit={(period, periodAnchor, periodDays, periodLeeway) =>
                updateDraft((cur) => ({
                  ...cur,
                  period,
                  periodAnchor,
                  periodDays,
                  periodLeeway,
                }))
              }
              onSpawnCurrent={() => {
                clearImpPreviewRef.current();
                if (isDirty) {
                  let nextDraft = activeDraft;
                  if (metaKey.trim()) {
                    nextDraft = {
                      ...activeDraft,
                      metadata: {
                        ...activeDraft.metadata,
                        [metaKey.trim()]: metaVal.trim() || "true",
                      },
                    };
                    setMetaKey("");
                    setMetaVal("");
                  }
                  treeActions.saveDetailDraft(state, item.id, nextDraft);
                  setDraft(null);
                }
                treeActions.spawnCurrentPeriodicOccurrence(state, item.id);
              }}
              onSpawnNext={() => {
                clearImpPreviewRef.current();
                if (isDirty) {
                  let nextDraft = activeDraft;
                  if (metaKey.trim()) {
                    nextDraft = {
                      ...activeDraft,
                      metadata: {
                        ...activeDraft.metadata,
                        [metaKey.trim()]: metaVal.trim() || "true",
                      },
                    };
                    setMetaKey("");
                    setMetaVal("");
                  }
                  treeActions.saveDetailDraft(state, item.id, nextDraft);
                  setDraft(null);
                }
                treeActions.spawnNextPeriodicOccurrence(state, item.id);
              }}
            />
          );
        })()}

        <div>
          <span className="detail-label">Temperature</span>
          <div className="detail-temp-pair">
            <button
              type="button"
              className={`detail-temp-btn cold ${activeDraft.frozen ? "active" : ""}`}
              onClick={() =>
                updateDraft((cur) => {
                  const nextFrozen = !cur.frozen;
                  return {
                    ...cur,
                    kind: nextFrozen && cur.kind === "note" ? "issue" : cur.kind,
                    frozen: nextFrozen,
                    hot: nextFrozen ? false : cur.hot,
                    ...(nextFrozen ? { status: "", done: false } : {}),
                  };
                })
              }
            >
              <SnowflakeIcon />
              <span>Frozen</span>
            </button>
            <button
              type="button"
              className={`detail-temp-btn hot ${activeDraft.hot ? "active" : ""}`}
              onClick={() =>
                updateDraft((cur) => {
                  const nextHot = !cur.hot;
                  return {
                    ...cur,
                    kind: nextHot && cur.kind === "note" ? "issue" : cur.kind,
                    hot: nextHot,
                    frozen: nextHot ? false : cur.frozen,
                  };
                })
              }
            >
              <SunIcon />
              <span>Hot</span>
            </button>
          </div>
        </div>

        {!draftIsPeriodic && inPeriodicTemplate && !draftIsFolder && (
          <DetailTemplateLeewaySection
            ownLeewaySpec={activeDraft.metadata["periodic-leeway"]}
            hostPeriodLeeway={enclosingPeriodicHost?.periodLeeway}
            onChangeSpec={(norm) =>
              updateDraft((cur) => {
                const nextMeta = { ...cur.metadata };
                if (norm) nextMeta["periodic-leeway"] = norm;
                else delete nextMeta["periodic-leeway"];
                return { ...cur, metadata: nextMeta };
              })
            }
          />
        )}

        {!draftIsPeriodic && !inPeriodicTemplate && (
          <DurationControl
            kind="due"
            label="Leeway"
            enabled={Boolean(activeDraft.leewayUntil)}
            until={activeDraft.leewayUntil}
            allowIndefinite={false}
            onCommit={(enabled, until) =>
              updateDraft((cur) => {
                const nextUntil = enabled ? until.trim() : "";
                return {
                  ...cur,
                  kind: nextUntil && cur.kind === "note" ? "issue" : cur.kind,
                  leewayUntil: nextUntil,
                };
              })
            }
          />
        )}

        <DetailDependenciesSection key={`deps-${item.id}`} state={state} item={item} />

        <DetailMetadataSection
          metadata={activeDraft.metadata}
          metaKey={metaKey}
          metaVal={metaVal}
          onMetaKeyChange={setMetaKey}
          onMetaValChange={setMetaVal}
          onAddMeta={addMeta}
          onRemoveMeta={(k) =>
            updateDraft((cur) => {
              const nextMeta = { ...cur.metadata };
              delete nextMeta[k];
              return { ...cur, metadata: nextMeta };
            })
          }
        />

        <DetailAttachmentsSection key={`att-${item.id}`} state={state} item={item} />

        {draftIsFolder ? (
          <div>
            <span className="detail-label">State</span>
            <div className="ctx-chips" style={{ marginTop: 4 }}>
              <button
                type="button"
                className={`ctx-chip ${!activeDraft.done ? "chosen" : ""}`}
                onClick={() => updateDraft((cur) => ({ ...cur, done: false }))}
              >
                Open
              </button>
              <button
                type="button"
                className={`ctx-chip ${activeDraft.done ? "chosen" : ""}`}
                onClick={() =>
                  updateDraft((cur) => ({
                    ...cur,
                    done: true,
                    frozen: false,
                    leewayUntil: "",
                  }))
                }
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <div>
            <span className="detail-label">Status</span>
            <div className="ctx-chips" style={{ marginTop: 4 }}>
              {ISSUE_STATUS_OPTIONS.map(([val, label]) => (
                <button
                  key={val || "draft"}
                  type="button"
                  className={`ctx-chip ${activeDraft.status === val ? "chosen" : ""}`}
                  onClick={() =>
                    updateDraft((cur) => ({
                      ...cur,
                      kind: val && cur.kind === "note" ? "issue" : cur.kind,
                      status: val,
                      done: val === "done",
                      ...(val ? { frozen: false } : {}),
                      ...(val === "done" || val === "rejected" ? { leewayUntil: "" } : {}),
                      ...(val === "rejected"
                        ? { period: "", periodDays: "", periodAnchor: "", periodLeeway: "" }
                        : {}),
                    }))
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div>
          <span className="detail-label">Kind</span>
          <div className="ctx-chips" style={{ marginTop: 4 }}>
            {ITEM_KIND_OPTIONS.map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`ctx-chip ${activeDraft.kind === k ? "chosen" : ""}`}
                onClick={() =>
                  updateDraft((cur) => ({
                    ...cur,
                    kind: k,
                    ...(k === "periodic"
                      ? {
                          done: false,
                          leewayUntil: "",
                          period: cur.period || "1w",
                          periodAnchor: cur.periodAnchor || todayIso(),
                        }
                      : k === "folder" || k === "project"
                        ? { done: cur.done || cur.status === "done" }
                        : k === "issue"
                          ? { status: cur.status || (cur.done ? "done" : "") }
                          : {}),
                  }))
                }
              >
                {label}
              </button>
            ))}
          </div>
          {draftIsProject && (
            <DetailProjectSection
              key={`proj-${item.id}`}
              state={state}
              item={item}
              draft={activeDraft}
              resetToken={projectResetToken}
              updateDraft={updateDraft}
              onBgModalOpenChange={handleBgModalOpenChange}
            />
          )}
        </div>

        <div className="detail-flags-row">
          <label className="detail-private-toggle">
            <input
              type="checkbox"
              checked={activeDraft.isPrivate}
              onChange={(e) => {
                const checked = e.target.checked;
                updateDraft((cur) => ({ ...cur, isPrivate: checked }));
              }}
            />
            <span>Private</span>
          </label>
          <label className="detail-private-toggle">
            <input
              type="checkbox"
              checked={item.isArchivedSelf}
              onChange={(e) => treeActions.setArchivedState(state, item.id, e.target.checked)}
            />
            <span>Archived</span>
          </label>
        </div>
      </div>

      <div className="detail-footer">
        <button
          className="detail-btn danger"
          type="button"
          title="Delete this item"
          onClick={handleDelete}
        >
          Delete
        </button>
        {!isDirty && (
          <button
            className="detail-btn"
            type="button"
            onClick={() => treeActions.setArchivedState(state, item.id, !item.isArchivedSelf)}
          >
            {item.isArchivedSelf ? "↩ Restore" : "Archive"}
          </button>
        )}
        <div className="spacer" />
        {isDirty ? (
          <>
            <button
              className="detail-btn"
              type="button"
              title="Cancel unsaved changes"
              onClick={handleCancel}
            >
              Cancel
            </button>
            <button
              className="detail-btn primary"
              type="button"
              title="Save changes (Ctrl+S)"
              onClick={handleSave}
            >
              Save (Ctrl+S)
            </button>
          </>
        ) : (
          <button
            className="detail-btn primary"
            type="button"
            disabled
            title="No unsaved changes"
          >
            Save
          </button>
        )}
      </div>
    </aside>
  );
});
