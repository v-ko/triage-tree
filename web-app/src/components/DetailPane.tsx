import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import { AgentViewState, AppViewState, TreeNodeViewState } from "../AppViewState";
import { type DetailDraft, type EditableItemKind, treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import { copyItemRefsToClipboard } from "../procedures/clipboard";
import { openLocalDoc, pickAndAttachLocalDoc } from "../procedures/docs";
import {
  openInT3,
  openT3Chat,
  openThread,
  renameT3Agent,
  setT3ThreadTargetState,
} from "../procedures/t3";
import { triage } from "../facade";
import {
  BUFFER_ROOT_ID,
  computeEffectiveImportance,
  computePeriodicSchedule,
  formatImportance,
  formatLeewaySpecHuman,
  importanceToLogSliderPos,
  logSliderPosToImportance,
  normalizeLeewaySpec,
  parsePeriodSpec,
  type PeriodSpec,
  stepImportanceKeyboard,
  todayIso,
  type IssueStatus,
} from "../model/TaskItem";
import {
  areFolderBackgroundsEqual,
  type FolderBackground,
} from "../model/Folder";
import { buildRowBgImageStyle } from "../model/folderBackground";
import { extractDroppedResourceUris, parseFileUri, splitNoteTitleAndBody } from "../model/Note";
import { isSaveShortcut } from "../model/shortcuts";
import {
  measureTreeRowAspect,
  prepareBannerImageForUpload,
} from "../services/backgroundImagePrep";
import { AgentChatPill } from "./AgentChatPill";
import { AgentDispatchButton } from "./AgentDispatchButton";
import { DurationControl } from "./DurationControl";
import { CheckMarkIcon, CopyIcon, SnowflakeIcon, SunIcon } from "./Icons";
import { LinkContextMenu, type LinkContextMenuState } from "./LinkContextMenu";
import { PeriodicControl } from "./PeriodicControl";
import { ProjectBackgroundModal } from "./ProjectBackgroundModal";

function getWorkspaceRepoCandidates(
  state: AppViewState,
  workspaceId: string | null
): { name: string; path: string }[] {
  if (!workspaceId) return [];
  const proj = state.t3Catalog.projects.find((p) => p.id === workspaceId);
  if (!proj) return [];
  const out: { name: string; path: string }[] = [];
  const seen = new Set<string>();
  const isScratchProject =
    proj.title.trim().toLowerCase() === "no project" ||
    proj.workspace_root.includes("/scratch");
  if (proj.workspace_root && !isScratchProject && !seen.has(proj.workspace_root)) {
    seen.add(proj.workspace_root);
    out.push({ name: proj.title, path: proj.workspace_root });
  }
  for (const tf of proj.tracked_folders ?? []) {
    if (tf.path && !seen.has(tf.path)) {
      seen.add(tf.path);
      out.push({ name: tf.name, path: tf.path });
    }
  }
  return out;
}

function draftFromItem(item: TreeNodeViewState, state: AppViewState): DetailDraft {
  const isFolder = item.nodeKind === "folder";
  const isPeriodic = isFolder && item.isPeriodicSelf;
  const isProject = isFolder && item.isProject && !isPeriodic;
  const isNote = item.nodeKind === "note";
  const noteUrl = isNote ? item.url : "";
  const title = isNote && noteUrl ? splitNoteTitleAndBody(item.text).title : item.title;
  return {
    title,
    description: item.description,
    url: noteUrl,
    kind: isPeriodic ? "periodic" : isProject ? "project" : item.nodeKind,
    status: item.status,
    done: item.isDone,
    importance: item.importance,
    frozen: item.isFrozenSelf,
    hot: item.isHotSelf,
    leewayUntil: item.leewayUntil,
    period: item.periodSpec,
    periodDays: item.periodDays,
    periodAnchor: item.periodAnchor,
    periodLeeway: item.periodLeeway,
    t3ProjectId: item.t3ProjectId,
    repoPath: isProject ? (state.getProjectWorkspace(item.id)?.repoPath ?? "") : "",
    background: item.background ? { ...item.background } : null,
    isPrivate: item.isPrivateSelf,
    metadata: { ...item.metadata },
  };
}

function isMetaEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function isDraftEqual(a: DetailDraft, b: DetailDraft): boolean {
  return (
    a.title === b.title &&
    a.description === b.description &&
    a.url === b.url &&
    a.kind === b.kind &&
    a.status === b.status &&
    a.done === b.done &&
    a.importance === b.importance &&
    a.frozen === b.frozen &&
    a.hot === b.hot &&
    a.leewayUntil === b.leewayUntil &&
    a.period === b.period &&
    a.periodDays === b.periodDays &&
    a.periodAnchor === b.periodAnchor &&
    a.periodLeeway === b.periodLeeway &&
    a.t3ProjectId === b.t3ProjectId &&
    a.repoPath === b.repoPath &&
    areFolderBackgroundsEqual(a.background, b.background) &&
    a.isPrivate === b.isPrivate &&
    isMetaEqual(a.metadata, b.metadata)
  );
}

export const DetailPane: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const [draft, setDraft] = useState<DetailDraft | null>(null);
  const [metaKey, setMetaKey] = useState("");
  const [metaVal, setMetaVal] = useState("");
  const [attachUri, setAttachUri] = useState("");
  const [attachTitle, setAttachTitle] = useState("");
  const [pickingFile, setPickingFile] = useState(false);
  const [linksDropActive, setLinksDropActive] = useState(false);
  const [linkCtxMenu, setLinkCtxMenu] = useState<LinkContextMenuState | null>(null);
  const [blockerQuery, setBlockerQuery] = useState("");
  const [wtBusy, setWtBusy] = useState(false);
  const [showNewWt, setShowNewWt] = useState(false);
  const [newWtBranch, setNewWtBranch] = useState("");
  const [wtError, setWtError] = useState<string | null>(null);
  const [bgUploading, setBgUploading] = useState(false);
  const [bgError, setBgError] = useState<string | null>(null);
  const [bgDropActive, setBgDropActive] = useState(false);
  const [bgModal, setBgModal] = useState<{
    key: number;
    initial: FolderBackground;
    rowAspect: number;
  } | null>(null);
  const [copiedRef, setCopiedRef] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const bgFileInputRef = useRef<HTMLInputElement | null>(null);
  const bgModalOpenRef = useRef<boolean>(false);
  const bgUploadSeqRef = useRef<number>(0);
  const draftKindRef = useRef<EditableItemKind | null>(null);
  const bgUploadHandlerRef = useRef<(file: Blob) => Promise<void>>(async () => {});

  const paneRef = useRef<HTMLElement | null>(null);
  const draftItemIdRef = useRef<string | null>(null);
  const prevBaselineRef = useRef<DetailDraft | null>(null);
  const saveRef = useRef<() => void>(() => {});
  const closeRef = useRef<() => void>(() => {});
  const isDirtyRef = useRef<boolean>(false);
  const ownsImpPreviewRef = useRef<boolean>(false);
  const ownsPrismHighlightRef = useRef<string | null>(null);
  const pointerDraggingImpRef = useRef<boolean>(false);
  const impDragCleanupRef = useRef<(() => void) | null>(null);

  const clearImpPreview = () => {
    pointerDraggingImpRef.current = false;
    if (impDragCleanupRef.current) {
      impDragCleanupRef.current();
      impDragCleanupRef.current = null;
    }
    if (ownsImpPreviewRef.current) {
      ownsImpPreviewRef.current = false;
      treeActions.setImportancePreview(state, null);
    }
    if (ownsPrismHighlightRef.current !== null) {
      const ownedId = ownsPrismHighlightRef.current;
      ownsPrismHighlightRef.current = null;
      if (state.activePrismItemId === ownedId) {
        treeActions.setActivePrismItem(state, null);
      }
    }
  };

  useEffect(() => {
    return () => {
      pointerDraggingImpRef.current = false;
      if (impDragCleanupRef.current) {
        impDragCleanupRef.current();
        impDragCleanupRef.current = null;
      }
      if (ownsImpPreviewRef.current) {
        ownsImpPreviewRef.current = false;
        treeActions.setImportancePreview(state, null);
      }
      if (ownsPrismHighlightRef.current !== null) {
        const ownedId = ownsPrismHighlightRef.current;
        ownsPrismHighlightRef.current = null;
        if (state.activePrismItemId === ownedId) {
          treeActions.setActivePrismItem(state, null);
        }
      }
    };
  }, [state]);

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
      clearImpPreview();
      draftItemIdRef.current = nextId;
      setDraft(null);
      setMetaKey("");
      setMetaVal("");
      setBlockerQuery("");
      setAttachUri("");
      setAttachTitle("");
      setLinksDropActive(false);
      setLinkCtxMenu(null);
      setWtBusy(false);
      setShowNewWt(false);
      setNewWtBranch("");
      setWtError(null);
      bgUploadSeqRef.current += 1;
      setBgUploading(false);
      setBgError(null);
      setBgDropActive(false);
      setBgModal(null);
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

  const isDirty = Boolean(
    baseline &&
      activeDraft &&
      (!isDraftEqual(activeDraft, baseline) || Boolean(metaKey.trim()))
  );

  const handleSave = () => {
    clearImpPreview();
    bgUploadSeqRef.current += 1;
    setBgUploading(false);
    setBgModal(null);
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
    clearImpPreview();
    bgUploadSeqRef.current += 1;
    setBgUploading(false);
    setBgModal(null);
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
    clearImpPreview();
    treeActions.deleteItem(state, item.id);
  };

  const handleClose = () => {
    bgUploadSeqRef.current += 1;
    setBgUploading(false);
    setBgModal(null);
    setDraft(null);
    setMetaKey("");
    setMetaVal("");
    treeActions.closeDetail(state);
  };

  saveRef.current = handleSave;
  closeRef.current = handleClose;
  isDirtyRef.current = isDirty;
  bgModalOpenRef.current = Boolean(bgModal);
  draftKindRef.current = activeDraft?.kind ?? null;

  // Allow pasting an image from clipboard while editing a Project in DetailPane
  const isProjectDraftOpen = Boolean(item && activeDraft?.kind === "project");
  useEffect(() => {
    if (!isProjectDraftOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      if (bgModalOpenRef.current) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const clipItem of Array.from(items)) {
        if (clipItem.kind === "file" && clipItem.type.startsWith("image/")) {
          const file = clipItem.getAsFile();
          if (file) {
            e.preventDefault();
            e.stopPropagation();
            void bgUploadHandlerRef.current(file);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [isProjectDraftOpen]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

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
          (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target?.isContentEditable));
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
  const isStoredIssue = item.nodeKind === "issue";
  const enclosingPeriodicHost = state.getEnclosingPeriodicHost(item.id);
  const inPeriodicTemplate = enclosingPeriodicHost !== null;

  const handleUploadProjectBackground = async (file: Blob) => {
    if (bgUploading) return;
    const targetItemId = item.id;
    const seq = ++bgUploadSeqRef.current;
    const rowAspect = measureTreeRowAspect(item.id);
    setBgUploading(true);
    setBgError(null);
    try {
      const prepared = await prepareBannerImageForUpload(file, rowAspect);
      const uploaded = await triage.blobs.uploadImage(prepared.uploadBlob);
      if (
        bgUploadSeqRef.current !== seq ||
        draftItemIdRef.current !== targetItemId ||
        draftKindRef.current !== "project"
      ) {
        return;
      }
      const nextBg: FolderBackground = {
        blob: uploaded.blob_path,
        pos_x: 50,
        pos_y: 50,
        zoom: 1,
        dim: null,
        tone: "auto",
        auto_dim: prepared.auto_dim,
        auto_dim_dark: prepared.auto_dim_dark,
        auto_tone: prepared.auto_tone,
      };
      setBgModal({ key: seq, initial: nextBg, rowAspect });
    } catch (err) {
      if (bgUploadSeqRef.current === seq && draftItemIdRef.current === targetItemId) {
        setBgError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (bgUploadSeqRef.current === seq && draftItemIdRef.current === targetItemId) {
        setBgUploading(false);
      }
    }
  };
  bgUploadHandlerRef.current = handleUploadProjectBackground;

  const extraMeta = Object.entries(activeDraft.metadata);

  const isVisibleDep = (id: string) => !(state.hidePrivate && state.isEffectivelyPrivate(id));
  const blockerIds = state.getDependsOnIds(item.id).filter(isVisibleDep);
  const allItems = Array.from(state.treeNodesById.values()).filter((cand) => isVisibleDep(cand.id));

  const blockerCandidates = blockerQuery.trim()
    ? allItems
        .filter(
          (cand) =>
            cand.id !== item.id &&
            !blockerIds.includes(cand.id) &&
            !triage.storage.store.wouldCreateDepCycle(item.id, cand.id) &&
            cand.title.toLowerCase().includes(blockerQuery.trim().toLowerCase())
        )
        .slice(0, 6)
    : [];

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
      setPickingFile(false);
    }
  };

  const attachedNotes = state.attachmentNotesByParentId.get(item.id) || [];
  const nodeAgents = state.getAgentsForNode(item.id);
  const primaryAgent = isStoredIssue ? (nodeAgents[0] ?? null) : null;
  const enclosingProjectId = isStoredIssue ? state.getEnclosingProjectId(item.id) : null;
  const enclosingProjectWorktrees = enclosingProjectId
    ? state.getWorktreeSlotsForProject(enclosingProjectId)
    : [];
  const enclosingProjectWs = enclosingProjectId
    ? state.getProjectWorkspace(enclosingProjectId)
    : null;
  const explicitIssueWt = isStoredIssue ? state.getExplicitWorktreeSlotForIssue(item.id) : null;
  const effectiveDefaultT3Id = state.getEffectiveDefaultT3ProjectId();
  const effectiveDefaultT3Proj = effectiveDefaultT3Id
    ? (state.t3Catalog.projects.find((p) => p.id === effectiveDefaultT3Id) ?? null)
    : null;
  const effectiveT3Id = activeDraft.t3ProjectId || effectiveDefaultT3Id;
  const repoCandidates = getWorkspaceRepoCandidates(state, effectiveT3Id);
  const savedT3Missing = Boolean(
    activeDraft.t3ProjectId &&
      !state.t3Catalog.projects.some((p) => p.id === activeDraft.t3ProjectId)
  );
  const savedRepoMissing = Boolean(
    activeDraft.repoPath && !repoCandidates.some((c) => c.path === activeDraft.repoPath)
  );

  const handleBindIssueWorktree = async (slotId: string) => {
    if (!isStoredIssue || wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      await triage.worktrees.bindIssueWorktree(item.id, slotId || null);
    } catch (err) {
      setWtError(err instanceof Error ? err.message : String(err));
    } finally {
      setWtBusy(false);
    }
  };

  const handleCreateIssueWorktree = async () => {
    if (!enclosingProjectId || !newWtBranch.trim() || wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      await triage.worktrees.createWorktree(enclosingProjectId, {
        branch: newWtBranch.trim(),
        bindIssueId: item.id,
      });
      setNewWtBranch("");
      setShowNewWt(false);
    } catch (err) {
      setWtError(err instanceof Error ? err.message : String(err));
    } finally {
      setWtBusy(false);
    }
  };

  const renderAgentRow = (ag: AgentViewState, showDispatch: boolean) => {
    const isLocalT3 = ag.isLocalT3(state.t3EnvironmentId);
    const webUrl = ag.webUrl(state.t3EnvironmentId);
    return (
      <div key={ag.id} style={{ marginTop: 4 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <AgentChatPill
            title={ag.name}
            tooltip={ag.uri}
            displayState={ag.displayState}
            isLocalT3={isLocalT3}
            isArchived={ag.archived}
            isOpenedInT3={isLocalT3 && state.isThreadOpenedInT3(ag.id)}
            contextUsedTokens={ag.contextUsedTokens}
            contextMaxTokens={ag.contextMaxTokens}
            snoozedUntil={ag.snoozedUntil}
            connected={state.t3Connected}
            fillWidth
            onOpen={(e) => {
              e.stopPropagation();
              void openThread(state, ag.t3Ref, webUrl);
            }}
            altOpenLabel={
              state.threadOpenTarget === "t3"
                ? "Open in Chat window"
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
            unassignLabel={isStoredFolder ? "Move to Buffer" : "Unassign"}
          />
          {showDispatch &&
            !ag.archived &&
            !ag.pendingDispatch &&
            isLocalT3 &&
            item.nodeKind === "issue" && (
              <AgentDispatchButton
                state={state}
                item={item}
                agentId={ag.id}
                pendingDispatch={false}
              />
            )}
        </div>
        {showDispatch &&
          !ag.archived &&
          ag.pendingDispatch &&
          isLocalT3 &&
          item.nodeKind === "issue" && (
            <div style={{ marginTop: 6 }}>
              <AgentDispatchButton
                state={state}
                item={item}
                agentId={ag.id}
                pendingDispatch={true}
              />
            </div>
          )}
      </div>
    );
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

        {/* Folder Lobby Agents (0..N) */}
        {isStoredFolder && (
          <div>
            <span className="detail-label">Lobby Agents ({nodeAgents.length})</span>
            {nodeAgents.length > 0 ? (
              nodeAgents.map((ag) => renderAgentRow(ag, false))
            ) : (
              <div style={{ fontSize: 12, color: "var(--text-faded)", marginTop: 4 }}>
                No agents parked in this folder lobby. Drag agents here or archive an issue inside
                this folder to park its agent here.
              </div>
            )}
          </div>
        )}

        {/* Issue / Note Assignee */}
        {!isStoredFolder && (
          <div>
            <span className="detail-label">Assignee</span>
            {primaryAgent ? (
              renderAgentRow(primaryAgent, true)
            ) : item.isAssigneeSelf ? (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                <AgentChatPill
                  title={state.selfName || "Me"}
                  tooltip={`${state.selfName || "Me"} — right-click for options`}
                  displayState="regular"
                  isLocalT3={false}
                  isHuman
                  connected={state.t3Connected}
                  fillWidth
                  onOpen={(e) => e.stopPropagation()}
                  onRename={(opts) => {
                    if (opts.title) noteActions.setSelfName(state, opts.title);
                  }}
                  onUnassign={() => noteActions.unassignItem(state, item.id, false)}
                  unassignLabel="Unassign"
                />
              </div>
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                <span style={{ fontSize: 12, color: "var(--text-faded)" }}>
                  {item.isArchivedSelf && item.lastAssigneeName
                    ? `Previously: ${item.lastAssigneeName}`
                    : "Unassigned"}
                </span>
                <button
                  type="button"
                  className="detail-chip"
                  onClick={() => noteActions.assignSelfToItem(state, item.id)}
                >
                  Assign to {state.selfName}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Issue Worktree selector (local state, only when enclosing Project has a Git Repo) */}
        {isStoredIssue && enclosingProjectId && Boolean(enclosingProjectWs?.repoPath) && (
          <div>
            <span className="detail-label">Worktree</span>
            <div className="detail-wt-row">
              <select
                className="gcal-repeat-select"
                value={explicitIssueWt?.id ?? ""}
                disabled={wtBusy}
                onChange={(e) => void handleBindIssueWorktree(e.target.value)}
              >
                <option value="">
                  Primary (
                  {enclosingProjectWorktrees.find((s) => s.isPrimary)?.label ?? "main"})
                </option>
                {enclosingProjectWorktrees
                  .filter((s) => !s.isPrimary)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      ⎇ {s.label}
                      {s.activeIssueId && s.activeIssueId !== item.id ? " (locked)" : ""}
                    </option>
                  ))}
              </select>
              {enclosingProjectWs?.repoPath && (
                <button
                  type="button"
                  className="detail-chip"
                  disabled={wtBusy}
                  onClick={() => setShowNewWt((prev) => !prev)}
                >
                  {showNewWt ? "Cancel" : "+ New…"}
                </button>
              )}
            </div>
            {showNewWt && (
              <div className="detail-meta-add" style={{ marginTop: 6 }}>
                <input
                  type="text"
                  value={newWtBranch}
                  placeholder="new branch (e.g. feat/my-fix)"
                  disabled={wtBusy}
                  onChange={(e) => setNewWtBranch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleCreateIssueWorktree();
                    }
                  }}
                />
                <button
                  type="button"
                  className="detail-chip"
                  disabled={wtBusy || !newWtBranch.trim()}
                  onClick={() => void handleCreateIssueWorktree()}
                >
                  {wtBusy ? "Creating…" : "Create & Bind"}
                </button>
              </div>
            )}
            {wtError && <div className="item-ctx-error">{wtError}</div>}
          </div>
        )}

        {(() => {
          const prism = state.getNodePrism(item.id);
          const importanceToPos = (val: number | null): number =>
            val !== null ? Math.round(1 + importanceToLogSliderPos(val) * 999) : 0;
          const sliderPos = importanceToPos(activeDraft.importance);
          const baselinePos = importanceToPos(baseline ? baseline.importance : item.importance);
          const draftEffective = computeEffectiveImportance(
            activeDraft.importance,
            prism.parentMultiplier,
            prism.hasRatedAncestor
          );
          const posToImportance = (rawPos: number, snapCenter: boolean): number | null => {
            if (rawPos <= 0) return null;
            if (baseline && rawPos === baselinePos) return baseline.importance;
            return logSliderPosToImportance((rawPos - 1) / 999, {
              snapCenterRadius: snapCenter ? 0.04 : 0,
            });
          };
          const commitSliderValue = (val: number | null) => {
            ownsImpPreviewRef.current = true;
            treeActions.setImportancePreview(state, {
              itemId: item.id,
              importance: val,
            });
            updateDraft((cur) => ({
              ...cur,
              importance: val,
              kind: cur.kind === "note" && val !== null ? "issue" : cur.kind,
            }));
          };
          return (
            <div className="detail-importance-row">
              <span className="detail-label">Importance</span>
              <div className="detail-importance-slider-wrap">
                <input
                  type="range"
                  className="detail-importance-slider"
                  min={0}
                  max={1000}
                  step={1}
                  value={sliderPos}
                  onPointerDown={() => {
                    pointerDraggingImpRef.current = true;
                    ownsImpPreviewRef.current = true;
                    treeActions.setImportancePreview(state, {
                      itemId: item.id,
                      importance: activeDraft.importance,
                    });
                    if (prism.hasRatedAncestor) {
                      ownsPrismHighlightRef.current = item.id;
                      treeActions.setActivePrismItem(state, item.id);
                    }
                    if (impDragCleanupRef.current) impDragCleanupRef.current();
                    const finish = () => clearImpPreview();
                    window.addEventListener("pointerup", finish);
                    window.addEventListener("pointercancel", finish);
                    impDragCleanupRef.current = () => {
                      window.removeEventListener("pointerup", finish);
                      window.removeEventListener("pointercancel", finish);
                    };
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === "ArrowRight" ||
                      e.key === "ArrowUp" ||
                      e.key === "ArrowLeft" ||
                      e.key === "ArrowDown" ||
                      e.key === "Home" ||
                      e.key === "End"
                    ) {
                      e.preventDefault();
                      const nextVal =
                        e.key === "Home"
                          ? null
                          : e.key === "End"
                            ? 10.0
                            : stepImportanceKeyboard(
                                activeDraft.importance,
                                e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : -1
                              );
                      commitSliderValue(nextVal);
                    }
                  }}
                  onChange={(e) => {
                    const val = posToImportance(
                      Number(e.target.value),
                      pointerDraggingImpRef.current
                    );
                    commitSliderValue(val);
                  }}
                  onBlur={() => clearImpPreview()}
                />
                <span className="detail-imp-center-tick" aria-hidden="true" />
              </div>
              <span className="detail-importance-val">
                {prism.hasRatedAncestor ? (
                  activeDraft.importance !== null ? (
                    <>
                      ×{formatImportance(activeDraft.importance)}
                      <span className="detail-imp-eff"> → {formatImportance(draftEffective)}</span>
                    </>
                  ) : (
                    <span className="detail-imp-eff">
                      inh {formatImportance(prism.parentMultiplier)}
                    </span>
                  )
                ) : activeDraft.importance !== null ? (
                  formatImportance(activeDraft.importance)
                ) : (
                  "—"
                )}
              </span>
            </div>
          );
        })()}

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
                if (isDirty) {
                  treeActions.saveDetailDraft(state, item.id, activeDraft);
                  setDraft(null);
                }
                treeActions.spawnCurrentPeriodicOccurrence(state, item.id);
              }}
              onSpawnNext={() => {
                if (isDirty) {
                  treeActions.saveDetailDraft(state, item.id, activeDraft);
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

        {!draftIsPeriodic && inPeriodicTemplate && !draftIsFolder && (() => {
          const ownSpec = normalizeLeewaySpec(activeDraft.metadata["periodic-leeway"], true);
          const tplMode: "inherit" | "cycle" | "none" | "custom" = !ownSpec
            ? "inherit"
            : ownSpec === "cycle"
              ? "cycle"
              : ownSpec === "none"
                ? "none"
                : "custom";
          const parsedTpl =
            tplMode === "custom"
              ? ownSpec === "0d"
                ? { count: 0, unit: "d" as PeriodSpec["unit"] }
                : (parsePeriodSpec(ownSpec) ?? { count: 3, unit: "d" as PeriodSpec["unit"] })
              : { count: 3, unit: "d" as PeriodSpec["unit"] };
          const setTplLeeway = (val: string) => {
            const norm = normalizeLeewaySpec(val, true);
            updateDraft((cur) => {
              const nextMeta = { ...cur.metadata };
              if (norm) nextMeta["periodic-leeway"] = norm;
              else delete nextMeta["periodic-leeway"];
              return {
                ...cur,
                metadata: nextMeta,
              };
            });
          };
          const commitTplCustom = (nextCount: number, nextUnit: PeriodSpec["unit"]) => {
            const safeCount = Math.max(
              0,
              Math.min(999, Math.round(Number.isFinite(nextCount) ? nextCount : 0))
            );
            setTplLeeway(safeCount === 0 ? "0d" : `${safeCount}${nextUnit}`);
          };
          const hostLabel = formatLeewaySpecHuman(enclosingPeriodicHost?.periodLeeway);
          return (
            <div>
              <span className="detail-label">Leeway (per spawn)</span>
              <div className="gcal-repeat-card">
                <div className="gcal-every-row">
                  <select
                    className="gcal-unit-select"
                    aria-label="Template item leeway mode"
                    value={tplMode}
                    onChange={(e) => {
                      const mode = e.target.value as "inherit" | "cycle" | "none" | "custom";
                      if (mode === "inherit") setTplLeeway("");
                      else if (mode === "cycle") setTplLeeway("cycle");
                      else if (mode === "none") setTplLeeway("none");
                      else commitTplCustom(parsedTpl.count, parsedTpl.unit);
                    }}
                  >
                    <option value="inherit">Inherit host ({hostLabel})</option>
                    <option value="cycle">Full cycle</option>
                    <option value="custom">Custom</option>
                    <option value="none">None</option>
                  </select>
                  {tplMode === "custom" && (
                    <>
                      <input
                        type="number"
                        className="gcal-count-input"
                        aria-label="Template item leeway count"
                        min={0}
                        max={999}
                        value={parsedTpl.count}
                        onChange={(e) =>
                          commitTplCustom(Number(e.target.value), parsedTpl.unit)
                        }
                      />
                      <select
                        className="gcal-unit-select"
                        aria-label="Template item leeway unit"
                        value={parsedTpl.unit}
                        onChange={(e) =>
                          commitTplCustom(
                            parsedTpl.count === 0 && e.target.value !== "d" ? 1 : parsedTpl.count,
                            e.target.value as PeriodSpec["unit"]
                          )
                        }
                      >
                        <option value="d">{parsedTpl.count === 1 ? "day" : "days"}</option>
                        <option value="w">{parsedTpl.count === 1 ? "week" : "weeks"}</option>
                        <option value="m">{parsedTpl.count === 1 ? "month" : "months"}</option>
                        <option value="y">{parsedTpl.count === 1 ? "year" : "years"}</option>
                      </select>
                    </>
                  )}
                </div>
              </div>
            </div>
          );
        })()}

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

        {/* Dependencies */}
        <div className="detail-deps-card">
          <div className="detail-deps-section">
            <div className="detail-deps-head">
              <span className="detail-deps-title blocker">
                Depends on ({blockerIds.length})
              </span>
              <button
                type="button"
                className={`detail-chip ${
                  state.linkingDep?.itemId === item.id && state.linkingDep.mode === "depends-on"
                    ? "active-red"
                    : ""
                }`}
                onClick={() => {
                  if (
                    state.linkingDep?.itemId === item.id &&
                    state.linkingDep.mode === "depends-on"
                  ) {
                    treeActions.cancelLinkingDep(state);
                  } else {
                    treeActions.startLinkingDep(state, item.id, "depends-on");
                  }
                }}
              >
                Pick in tree
              </button>
            </div>
            {blockerIds.length > 0 && (
              <div className="dep-chip-list">
                {blockerIds.map((depId) => {
                  const dep = state.getTreeNode(depId);
                  if (!dep) return null;
                  return (
                    <div
                      key={depId}
                      className={`dep-chip blocker ${dep.isDone ? "done" : ""}`}
                      onMouseEnter={() => treeActions.setHoveredDepId(state, depId)}
                      onMouseLeave={() => treeActions.setHoveredDepId(state, null)}
                    >
                      <button
                        type="button"
                        className="dep-chip-jump"
                        title="Jump to item"
                        onClick={() => treeActions.jumpToItem(state, depId)}
                      >
                        <span className="dep-chip-arrow">←</span>
                        <span className="dep-chip-title">{dep.title}</span>
                        {dep.parentId === BUFFER_ROOT_ID && (
                          <span className="dep-chip-tag">buffer</span>
                        )}
                        {dep.isDone && <span className="dep-chip-tag">done</span>}
                      </button>
                      <button
                        type="button"
                        className="dep-chip-del"
                        title="Remove dependency"
                        onClick={() => treeActions.removeDependency(state, item.id, depId)}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="dep-search-wrap">
              <input
                type="text"
                className="dep-search-input"
                value={blockerQuery}
                placeholder="Search item or folder this depends on…"
                onChange={(e) => setBlockerQuery(e.target.value)}
              />
              {blockerCandidates.length > 0 && (
                <div className="dep-search-results">
                  {blockerCandidates.map((cand) => (
                    <button
                      key={cand.id}
                      type="button"
                      className="dep-search-option"
                      onClick={() => {
                        treeActions.addDependency(state, item.id, cand.id);
                        setBlockerQuery("");
                      }}
                    >
                      <span>{cand.title}</span>
                      {cand.parentId === BUFFER_ROOT_ID && (
                        <span className="dep-chip-tag">buffer</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <div>
          <span className="detail-label">Metadata</span>
          <div className="detail-meta-list">
            {extraMeta.map(([k, v]) => (
              <div key={k} className="detail-meta-row">
                <span className="detail-meta-key">{k}</span>
                <span className="detail-meta-val">{v}</span>
                <button
                  type="button"
                  className="detail-meta-del"
                  onClick={() =>
                    updateDraft((cur) => {
                      const nextMeta = { ...cur.metadata };
                      delete nextMeta[k];
                      return { ...cur, metadata: nextMeta };
                    })
                  }
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <div className="detail-meta-add">
            <input
              type="text"
              value={metaKey}
              placeholder="key (e.g. repo)"
              onChange={(e) => setMetaKey(e.target.value)}
            />
            <input
              type="text"
              value={metaVal}
              placeholder="value"
              onChange={(e) => setMetaVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addMeta();
                }
              }}
            />
            <button className="detail-chip" type="button" onClick={addMeta}>
              + Add
            </button>
          </div>
        </div>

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
                      title={isLocalFile ? "Delete reference (keep file on disk)" : "Delete reference"}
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
              {(
                [
                  ["", "Draft"],
                  ["ready", "Ready"],
                  ["in-progress", "In Progress"],
                  ["review-needed", "Review needed"],
                  ["qa-needed", "QA needed"],
                  ["done", "Done"],
                  ["rejected", "Rejected"],
                ] as [IssueStatus, string][]
              ).map(([val, label]) => (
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
                      ...(val === "rejected" ? { period: "", periodDays: "", periodAnchor: "", periodLeeway: "" } : {}),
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
            {(
              [
                ["note", "Note"],
                ["issue", "Issue"],
                ["folder", "Folder"],
                ["project", "Project"],
                ["periodic", "Periodic"],
              ] as [EditableItemKind, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`ctx-chip ${activeDraft.kind === k ? "chosen" : ""}`}
                onClick={() => {
                  if (k !== "project") {
                    bgUploadSeqRef.current += 1;
                    setBgUploading(false);
                    setBgModal(null);
                  }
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
                  }));
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {draftIsProject && (
            <>
              <div className="detail-t3-project-row">
                <span className="detail-t3-project-label">T3 Workspace</span>
                <select
                  className="gcal-repeat-select"
                  data-detail-field="t3-workspace"
                  value={activeDraft.t3ProjectId}
                  onChange={(e) => {
                    const val = e.target.value;
                    const nextEffWsId = val || effectiveDefaultT3Id;
                    const nextCandidates = getWorkspaceRepoCandidates(state, nextEffWsId);
                    const catalogHasWs = Boolean(
                      nextEffWsId && state.t3Catalog.projects.some((p) => p.id === nextEffWsId)
                    );
                    updateDraft((cur) => ({
                      ...cur,
                      t3ProjectId: val,
                      ...(catalogHasWs &&
                      cur.repoPath &&
                      !nextCandidates.some((c) => c.path === cur.repoPath)
                        ? { repoPath: "" }
                        : {}),
                    }));
                  }}
                >
                  <option value="">
                    {effectiveDefaultT3Proj
                      ? `Default (${effectiveDefaultT3Proj.title})`
                      : "Default (T3 default)"}
                  </option>
                  {savedT3Missing && (
                    <option value={activeDraft.t3ProjectId}>
                      Saved ({activeDraft.t3ProjectId})
                    </option>
                  )}
                  {state.t3Catalog.projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </div>
              <div className="detail-t3-project-row">
                <span className="detail-t3-project-label">Git Repo</span>
                <select
                  className="gcal-repeat-select"
                  data-detail-field="git-repo"
                  value={activeDraft.repoPath}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateDraft((cur) => ({ ...cur, repoPath: val }));
                  }}
                >
                  <option value="">None</option>
                  {savedRepoMissing && (
                    <option value={activeDraft.repoPath}>{activeDraft.repoPath}</option>
                  )}
                  {repoCandidates.map((c) => (
                    <option key={c.path} value={c.path}>
                      {c.name} — {c.path}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
          {draftIsProject && (
            <div
              className={`detail-bg-section ${bgDropActive ? "drop-active" : ""}`}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes("Files")) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "copy";
                  if (!bgDropActive) setBgDropActive(true);
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setBgDropActive(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setBgDropActive(false);
                const files = Array.from(e.dataTransfer.files || []);
                const imageFile = files.find((f) => f.type.startsWith("image/")) ?? files[0];
                if (imageFile) {
                  void handleUploadProjectBackground(imageFile);
                }
              }}
            >
              <div className="detail-bg-head">
                <span className="detail-t3-project-label">Row Background</span>
                <div className="detail-bg-actions">
                  <input
                    ref={bgFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) void handleUploadProjectBackground(file);
                    }}
                  />
                  <button
                    type="button"
                    className="detail-chip"
                    disabled={bgUploading}
                    onClick={() => bgFileInputRef.current?.click()}
                  >
                    {bgUploading
                      ? "Uploading…"
                      : activeDraft.background
                        ? "Replace…"
                        : "Browse…"}
                  </button>
                  {activeDraft.background && (
                    <>
                      <button
                        type="button"
                        className="detail-chip"
                        disabled={bgUploading}
                        onClick={() => {
                          const key = ++bgUploadSeqRef.current;
                          setBgModal({
                            key,
                            initial: { ...activeDraft.background! },
                            rowAspect: measureTreeRowAspect(item.id),
                          });
                        }}
                      >
                        Adjust…
                      </button>
                      <button
                        type="button"
                        className="detail-chip"
                        disabled={bgUploading}
                        onClick={() =>
                          updateDraft((cur) => ({ ...cur, background: null }))
                        }
                      >
                        Remove
                      </button>
                    </>
                  )}
                </div>
              </div>
              {activeDraft.background ? (
                <div
                  className="detail-bg-thumb row is-folder is-project has-bg"
                  title="Click to adjust crop or opacity"
                  onClick={() => {
                    const key = ++bgUploadSeqRef.current;
                    setBgModal({
                      key,
                      initial: { ...activeDraft.background! },
                      rowAspect: measureTreeRowAspect(item.id),
                    });
                  }}
                >
                  <div className="row-bg-layer" aria-hidden="true">
                    <div
                      className="row-bg-image"
                      style={buildRowBgImageStyle(
                        activeDraft.background,
                        triage.blobs.getUrl(activeDraft.background.blob),
                        state.themeResolvedMode
                      )}
                    />
                  </div>
                  <div className="row-main" style={{ paddingLeft: 10, cursor: "pointer" }}>
                    <div className="normal-title-line">
                      <span className="row-title-cluster">
                        <span className="chevron">▾</span>
                        <span className="row-title">
                          {activeDraft.title.trim() || "Project"}
                        </span>
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="detail-bg-empty-hint">
                  Drop an image here, press Ctrl+V to paste, or click Browse…
                </div>
              )}
              {bgError && <div className="item-ctx-error">{bgError}</div>}
            </div>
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
      <LinkContextMenu state={state} menu={linkCtxMenu} onClose={() => setLinkCtxMenu(null)} />
      {bgModal && (
        <ProjectBackgroundModal
          key={bgModal.key}
          projectTitle={activeDraft.title.trim() || item.title}
          imageUrl={triage.blobs.getUrl(bgModal.initial.blob)}
          initial={bgModal.initial}
          rowAspect={bgModal.rowAspect}
          themeMode={state.themeResolvedMode}
          onApply={(nextBg) => {
            updateDraft((cur) => ({ ...cur, background: nextBg }));
            setBgModal(null);
          }}
          onCancel={() => setBgModal(null)}
        />
      )}
    </aside>
  );
});
