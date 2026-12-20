import React, { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react-lite";
import type { AppViewState, TreeNodeViewState } from "../../AppViewState";
import type { DetailDraft } from "../../actions/tree";
import { triage } from "../../facade";
import type { FolderBackground } from "../../model/Folder";
import { buildRowBgImageStyle } from "../../model/folderBackground";
import {
  fetchImageAsPngBlob,
  measureTreeRowAspect,
  prepareBannerImageForUpload,
} from "../../services/backgroundImagePrep";
import { ProjectBackgroundModal } from "../ProjectBackgroundModal";
import { getWorkspaceRepoCandidates } from "./detailDraft";

export interface DetailProjectSectionProps {
  state: AppViewState;
  item: TreeNodeViewState;
  draft: DetailDraft;
  resetToken: number;
  updateDraft: (updater: (cur: DetailDraft) => DetailDraft) => void;
  onBgModalOpenChange: (open: boolean) => void;
}

export const DetailProjectSection: React.FC<DetailProjectSectionProps> = observer(
  ({ state, item, draft, resetToken, updateDraft, onBgModalOpenChange }) => {
    const [bgUploading, setBgUploading] = useState(false);
    const [bgCopying, setBgCopying] = useState(false);
    const [bgCopied, setBgCopied] = useState(false);
    const [bgError, setBgError] = useState<string | null>(null);
    const [bgDropActive, setBgDropActive] = useState(false);
    const [bgModal, setBgModal] = useState<{
      key: number;
      initial: FolderBackground;
      rowAspect: number;
    } | null>(null);

    const bgFileInputRef = useRef<HTMLInputElement | null>(null);
    const bgCopiedTimerRef = useRef<number | null>(null);
    const bgModalOpenRef = useRef<boolean>(false);
    const bgUploadSeqRef = useRef<number>(0);
    const mountedRef = useRef<boolean>(true);
    const bgUploadHandlerRef = useRef<(file: Blob) => Promise<void>>(async () => {});
    const onBgModalOpenChangeRef = useRef(onBgModalOpenChange);
    onBgModalOpenChangeRef.current = onBgModalOpenChange;

    bgModalOpenRef.current = Boolean(bgModal);

    useEffect(() => {
      onBgModalOpenChangeRef.current(Boolean(bgModal));
    }, [bgModal]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        bgUploadSeqRef.current += 1;
        if (bgCopiedTimerRef.current !== null) {
          window.clearTimeout(bgCopiedTimerRef.current);
          bgCopiedTimerRef.current = null;
        }
        onBgModalOpenChangeRef.current(false);
      };
    }, []);

    useEffect(() => {
      if (resetToken === 0) return;
      bgUploadSeqRef.current += 1;
      setBgUploading(false);
      setBgCopying(false);
      setBgCopied(false);
      if (bgCopiedTimerRef.current !== null) {
        window.clearTimeout(bgCopiedTimerRef.current);
        bgCopiedTimerRef.current = null;
      }
      setBgModal(null);
    }, [resetToken]);

    useEffect(() => {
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
    }, []);

    const handleUploadProjectBackground = async (file: Blob) => {
      if (bgUploading) return;
      const seq = ++bgUploadSeqRef.current;
      const rowAspect = measureTreeRowAspect(item.id);
      setBgUploading(true);
      setBgError(null);
      try {
        const prepared = await prepareBannerImageForUpload(file, rowAspect);
        const uploaded = await triage.blobs.uploadImage(prepared.uploadBlob);
        if (!mountedRef.current || bgUploadSeqRef.current !== seq) {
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
        if (mountedRef.current && bgUploadSeqRef.current === seq) {
          setBgError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current && bgUploadSeqRef.current === seq) {
          setBgUploading(false);
        }
      }
    };
    bgUploadHandlerRef.current = handleUploadProjectBackground;

    const isProject = draft.kind === "project";
    const effectiveDefaultT3Id = state.getEffectiveDefaultT3ProjectId();
    const effectiveDefaultT3Proj = effectiveDefaultT3Id
      ? (state.t3Catalog.projects.find((p) => p.id === effectiveDefaultT3Id) ?? null)
      : null;
    const effectiveT3Id = draft.t3ProjectId || effectiveDefaultT3Id;
    const repoCandidates = getWorkspaceRepoCandidates(state, effectiveT3Id);
    const savedT3Missing = Boolean(
      draft.t3ProjectId && !state.t3Catalog.projects.some((p) => p.id === draft.t3ProjectId)
    );
    const savedRepoMissing = Boolean(
      draft.repoPath && !repoCandidates.some((c) => c.path === draft.repoPath)
    );

    const openAdjustModal = () => {
      if (!draft.background) return;
      const key = ++bgUploadSeqRef.current;
      setBgModal({
        key,
        initial: { ...draft.background },
        rowAspect: measureTreeRowAspect(item.id),
      });
    };

    const handleCopyBackground = async () => {
      if (!draft.background || bgCopying) return;
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard?.write ||
        typeof ClipboardItem === "undefined"
      ) {
        setBgError("Clipboard image copy is unavailable in this browser context.");
        return;
      }
      setBgCopying(true);
      setBgError(null);
      try {
        const imageUrl = triage.blobs.getUrl(draft.background.blob);
        const pngBlobPromise = fetchImageAsPngBlob(imageUrl);
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": pngBlobPromise }),
          ]);
        } catch {
          const pngBlob = await pngBlobPromise;
          await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
        }
        if (!mountedRef.current) return;
        setBgCopied(true);
        if (bgCopiedTimerRef.current !== null) {
          window.clearTimeout(bgCopiedTimerRef.current);
        }
        bgCopiedTimerRef.current = window.setTimeout(() => {
          bgCopiedTimerRef.current = null;
          if (mountedRef.current) setBgCopied(false);
        }, 1800);
      } catch (err) {
        if (mountedRef.current) {
          setBgError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setBgCopying(false);
        }
      }
    };

    return (
      <>
        {isProject && (
          <>
            <div className="detail-t3-project-row">
              <span className="detail-t3-project-label">T3 Workspace</span>
              <select
                className="gcal-repeat-select"
                data-detail-field="t3-workspace"
                value={draft.t3ProjectId}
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
                  <option value={draft.t3ProjectId}>Saved ({draft.t3ProjectId})</option>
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
                value={draft.repoPath}
                onChange={(e) => {
                  const val = e.target.value;
                  updateDraft((cur) => ({ ...cur, repoPath: val }));
                }}
              >
                <option value="">None</option>
                {savedRepoMissing && <option value={draft.repoPath}>{draft.repoPath}</option>}
                {repoCandidates.map((c) => (
                  <option key={c.path} value={c.path}>
                    {c.name} — {c.path}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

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
            <span className="detail-t3-project-label">Cover</span>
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
                {bgUploading ? "Uploading…" : draft.background ? "Replace…" : "Browse…"}
              </button>
              {draft.background && (
                <>
                  <button
                    type="button"
                    className="detail-chip"
                    disabled={bgUploading}
                    onClick={openAdjustModal}
                  >
                    Adjust…
                  </button>
                  <button
                    type="button"
                    className={`detail-chip ${bgCopied ? "active-green" : ""}`}
                    disabled={bgUploading || bgCopying}
                    title="Copy cover image to clipboard"
                    onClick={() => void handleCopyBackground()}
                  >
                    {bgCopying ? "Copying…" : bgCopied ? "Copied" : "Copy"}
                  </button>
                  <button
                    type="button"
                    className="detail-chip"
                    disabled={bgUploading}
                    onClick={() => updateDraft((cur) => ({ ...cur, background: null }))}
                  >
                    Remove
                  </button>
                </>
              )}
            </div>
          </div>
          {draft.background ? (
            <div
              className={`detail-bg-thumb row is-folder ${isProject ? "is-project" : ""} has-bg`}
              title="Click to adjust crop or opacity"
              onClick={openAdjustModal}
            >
              <div className="row-bg-layer" aria-hidden="true">
                <div
                  className="row-bg-image"
                  style={buildRowBgImageStyle(
                    draft.background,
                    triage.blobs.getUrl(draft.background.blob),
                    state.themeResolvedMode
                  )}
                />
              </div>
              <div className="row-main" style={{ paddingLeft: 10, cursor: "pointer" }}>
                <div className="normal-title-line">
                  <span className="row-title-cluster">
                    <span className="chevron">▾</span>
                    <span className="row-title">
                      {draft.title.trim() || (isProject ? "Project" : "Folder")}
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

        {bgModal && (
          <ProjectBackgroundModal
            key={bgModal.key}
            projectTitle={draft.title.trim() || item.title}
            isProject={isProject}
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
      </>
    );
  }
);
