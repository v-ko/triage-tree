import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FolderBackground, FolderBackgroundTone } from "../model/Folder";
import {
  buildRowBgImageStyle,
  buildRowBgScrimStyle,
  computeCropRect,
  cropOriginToPosition,
  DEFAULT_ROW_BANNER_ASPECT,
  resolveEffectiveDim,
  resolveEffectiveTone,
} from "../model/folderBackground";
import { sampleBandToneAndDim } from "../services/backgroundImagePrep";

export interface ProjectBackgroundModalProps {
  projectTitle: string;
  imageUrl: string;
  initial: FolderBackground;
  rowAspect?: number;
  onApply: (next: FolderBackground) => void;
  onCancel: () => void;
}

export const ProjectBackgroundModal: React.FC<ProjectBackgroundModalProps> = ({
  projectTitle,
  imageUrl,
  initial,
  rowAspect = DEFAULT_ROW_BANNER_ASPECT,
  onApply,
  onCancel,
}) => {
  const [bg, setBg] = useState<FolderBackground>(() => ({ ...initial }));
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startCropX: number;
    startCropY: number;
    cropW: number;
    cropH: number;
  } | null>(null);

  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    stageRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
        return;
      }
      if (e.key === "Tab" && modalRef.current) {
        const focusables = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !modalRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !modalRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, [onCancel]);

  const imgAspect = imgSize ? imgSize.w / imgSize.h : 16 / 9;
  const crop = computeCropRect(imgAspect, rowAspect, bg.pos_x, bg.pos_y, bg.zoom);

  const resampleWith = (nextPosX: number, nextPosY: number, nextZoom: number) => {
    const img = imgRef.current;
    if (!img || !img.complete || img.naturalWidth <= 0) return {};
    return sampleBandToneAndDim(img, rowAspect, nextPosX, nextPosY, nextZoom);
  };

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    setImgSize({ w: img.naturalWidth, h: img.naturalHeight });
    setLoadErr(null);
    const sampled = sampleBandToneAndDim(img, rowAspect, bg.pos_x, bg.pos_y, bg.zoom);
    setBg((cur) => ({ ...cur, ...sampled }));
  };

  const applyFraming = (nextPosX: number, nextPosY: number, nextZoom: number) => {
    const clampedZoom = Math.max(1, Math.min(3, Math.round(nextZoom * 100) / 100));
    const sampled = resampleWith(nextPosX, nextPosY, clampedZoom);
    setBg((cur) => ({
      ...cur,
      pos_x: nextPosX,
      pos_y: nextPosY,
      zoom: clampedZoom,
      ...sampled,
    }));
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;
    const insideBand =
      relX >= crop.x &&
      relX <= crop.x + crop.width &&
      relY >= crop.y &&
      relY <= crop.y + crop.height;

    let startCropX = crop.x;
    let startCropY = crop.y;
    if (!insideBand) {
      startCropX = Math.max(0, Math.min(1 - crop.width, relX - crop.width / 2));
      startCropY = Math.max(0, Math.min(1 - crop.height, relY - crop.height / 2));
      const pos = cropOriginToPosition(startCropX, startCropY, crop.width, crop.height);
      applyFraming(pos.pos_x, pos.pos_y, bg.zoom);
    }

    dragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCropX,
      startCropY,
      cropW: crop.width,
      cropH: crop.height,
    };
    setDragging(true);
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nextX = Math.max(
      0,
      Math.min(1 - d.cropW, d.startCropX + (e.clientX - d.startClientX) / rect.width)
    );
    const nextY = Math.max(
      0,
      Math.min(1 - d.cropH, d.startCropY + (e.clientY - d.startClientY) / rect.height)
    );
    const pos = cropOriginToPosition(nextX, nextY, d.cropW, d.cropH);
    applyFraming(pos.pos_x, pos.pos_y, bg.zoom);
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      dragRef.current = null;
      setDragging(false);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.12 : -0.12;
    applyFraming(bg.pos_x, bg.pos_y, bg.zoom + delta);
  };

  const handleStageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 2;
    let dx = 0;
    let dy = 0;
    if (e.key === "ArrowLeft") dx = -step;
    else if (e.key === "ArrowRight") dx = step;
    else if (e.key === "ArrowUp") dy = -step;
    else if (e.key === "ArrowDown") dy = step;
    else return;
    e.preventDefault();
    e.stopPropagation();
    const nextX = Math.max(0, Math.min(100, Math.round((bg.pos_x + dx) * 10) / 10));
    const nextY = Math.max(0, Math.min(100, Math.round((bg.pos_y + dy) * 10) / 10));
    applyFraming(nextX, nextY, bg.zoom);
  };

  const effTone = resolveEffectiveTone(bg);
  const effDim = resolveEffectiveDim(bg);
  const dimPercent = Math.round(effDim * 100);
  const isAutoDim = bg.dim === null;
  const autoToneLabel = bg.auto_tone === "light" ? "Light" : "Dark";

  return createPortal(
    <div
      className="settings-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Project row background framing"
      onClick={onCancel}
    >
      <div
        ref={modalRef}
        className="settings-modal bg-framing-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-modal-header">
          <span className="settings-modal-title">Project Row Background</span>
          <button
            type="button"
            className="panel-close-btn"
            title="Close (Esc)"
            onClick={onCancel}
          >
            ×
          </button>
        </div>

        <div className="bg-framing-body">
          {/* Interactive crop band over full image */}
          <div className="bg-crop-frame-shell" onWheel={handleWheel}>
            <div
              ref={stageRef}
              tabIndex={0}
              role="application"
              aria-label="Crop framing area. Drag or use arrow keys to adjust position."
              className={`bg-crop-stage ${dragging ? "is-dragging" : ""}`}
              onKeyDown={handleStageKeyDown}
              onPointerDown={handleStagePointerDown}
              onPointerMove={handleStagePointerMove}
              onPointerUp={handleStagePointerUp}
              onPointerCancel={handleStagePointerUp}
            >
              <img
                ref={imgRef}
                className="bg-crop-source-img"
                src={imageUrl}
                alt="Project background source"
                crossOrigin="anonymous"
                draggable={false}
                onLoad={handleImageLoad}
                onError={() => setLoadErr("Failed to load image.")}
              />
              {!loadErr && (
                <div
                  className="bg-crop-band"
                  style={{
                    left: `${crop.x * 100}%`,
                    top: `${crop.y * 100}%`,
                    width: `${crop.width * 100}%`,
                    height: `${crop.height * 100}%`,
                  }}
                >
                  <span className="bg-crop-band-hint">Drag to frame · scroll to zoom</span>
                </div>
              )}
            </div>
            {loadErr && <div className="item-ctx-error">{loadErr}</div>}
          </div>

          {/* Live full-row WYSIWYG preview using exact TreeRow classes */}
          <div>
            <span className="detail-label">Row Preview</span>
            <div className="bg-live-row-preview-wrap">
              <div className={`row depth-0 is-folder is-project has-bg bg-tone-${effTone}`}>
                <div className="row-bg-layer" aria-hidden="true">
                  <div
                    className="row-bg-image"
                    style={buildRowBgImageStyle(bg, imageUrl)}
                  />
                  <div className="row-bg-scrim" style={buildRowBgScrimStyle(bg)} />
                </div>
                <div className="row-select-col" style={{ color: effTone === "dark" ? "rgba(248,250,252,0.55)" : "#94a3b8" }}>
                  1
                </div>
                <div className="row-main" style={{ paddingLeft: 12, cursor: "default" }}>
                  <div className="normal-title-line">
                    <span className="row-title-cluster">
                      <span className="chevron">▾</span>
                      <span className="row-title">{projectTitle || "Project"}</span>
                    </span>
                    <div className="project-worktree-badges">
                      <span className="project-wt-badge is-primary">
                        <span className="project-wt-glyph">⎇</span>
                        <span className="project-wt-label">main</span>
                      </span>
                    </div>
                  </div>
                </div>
                <div className="row-tomatoes-col disabled" />
                <div className="row-priority-col has-value tier-mid">
                  <div className="priority-scalar-view">
                    <div className="priority-scalar-fill" style={{ width: "68%" }} />
                    <span className="priority-scalar-label">6.8</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Framing, Dimming & Tone controls */}
          <div className="bg-framing-controls">
            <div className="bg-control-row">
              <span className="bg-control-label">Zoom</span>
              <input
                type="range"
                className="detail-importance-slider"
                min={1}
                max={3}
                step={0.05}
                value={bg.zoom}
                onChange={(e) => applyFraming(bg.pos_x, bg.pos_y, Number(e.target.value))}
              />
              <span className="bg-control-val">{bg.zoom.toFixed(2)}×</span>
              <button
                type="button"
                className="detail-chip"
                disabled={bg.pos_x === 50 && bg.pos_y === 50 && bg.zoom === 1}
                onClick={() => applyFraming(50, 50, 1)}
              >
                Reset
              </button>
            </div>

            <div className="bg-control-row">
              <span className="bg-control-label">Dimming</span>
              <input
                type="range"
                className="detail-importance-slider"
                min={0}
                max={85}
                step={1}
                value={dimPercent}
                onChange={(e) => {
                  const val = Math.round(Number(e.target.value)) / 100;
                  setBg((cur) => ({ ...cur, dim: val }));
                }}
              />
              <span className="bg-control-val">
                {isAutoDim ? `Auto (${dimPercent}%)` : `${dimPercent}%`}
              </span>
              <button
                type="button"
                className={`detail-chip ${isAutoDim ? "active-blue" : ""}`}
                disabled={isAutoDim}
                title="Use automatic dimming computed from the cropped strip"
                onClick={() => setBg((cur) => ({ ...cur, dim: null }))}
              >
                Auto
              </button>
            </div>

            <div className="bg-control-row">
              <span className="bg-control-label">Scrim & Text</span>
              <div className="ctx-chips">
                {(
                  [
                    ["auto", `Auto (${autoToneLabel})`],
                    ["dark", "Dark scrim · Light text"],
                    ["light", "Light scrim · Dark text"],
                  ] as [FolderBackgroundTone, string][]
                ).map(([toneVal, label]) => (
                  <button
                    key={toneVal}
                    type="button"
                    className={`ctx-chip ${bg.tone === toneVal ? "chosen" : ""}`}
                    onClick={() => setBg((cur) => ({ ...cur, tone: toneVal }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="settings-modal-footer">
          <button type="button" className="detail-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="detail-btn primary"
            disabled={Boolean(loadErr)}
            onClick={() => onApply(bg)}
          >
            Apply
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
