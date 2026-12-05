import type { FolderBackground } from "./Folder";

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_ROW_BANNER_ASPECT = 22; // ~968px x 44px typical tree row

/**
 * Compute the exact normalized [0, 1]^2 crop rectangle visible inside a container
 * when rendering an image with:
 *   background-size: cover;
 *   background-position: posX% posY%;
 *   transform: scale(zoom);
 *   transform-origin: posX% posY%;
 */
export function computeCropRect(
  imgAspect: number,
  containerAspect: number,
  posX: number,
  posY: number,
  zoom: number
): NormalizedRect {
  const safeImgAspect = Number.isFinite(imgAspect) && imgAspect > 0 ? imgAspect : 16 / 9;
  const safeContainerAspect =
    Number.isFinite(containerAspect) && containerAspect > 0
      ? containerAspect
      : DEFAULT_ROW_BANNER_ASPECT;
  const z = Math.max(1, Math.min(3, Number.isFinite(zoom) ? zoom : 1));
  const px = Math.max(0, Math.min(1, (Number.isFinite(posX) ? posX : 50) / 100));
  const py = Math.max(0, Math.min(1, (Number.isFinite(posY) ? posY : 50) / 100));

  let fw: number;
  let fh: number;
  if (safeContainerAspect >= safeImgAspect) {
    // Cover matches width; vertical slice is cropped
    fw = 1 / z;
    fh = safeImgAspect / (safeContainerAspect * z);
  } else {
    // Cover matches height; horizontal slice is cropped
    fh = 1 / z;
    fw = safeContainerAspect / (safeImgAspect * z);
  }
  fw = Math.max(0.01, Math.min(1, fw));
  fh = Math.max(0.01, Math.min(1, fh));

  return {
    x: (1 - fw) * px,
    y: (1 - fh) * py,
    width: fw,
    height: fh,
  };
}

/**
 * Convert a desired top-left crop origin (x, y in [0, 1]) back to posX/posY in [0, 100].
 */
export function cropOriginToPosition(
  x: number,
  y: number,
  cropWidth: number,
  cropHeight: number
): { pos_x: number; pos_y: number } {
  const availX = 1 - cropWidth;
  const availY = 1 - cropHeight;
  const px = availX > 1e-4 ? Math.max(0, Math.min(1, x / availX)) : 0.5;
  const py = availY > 1e-4 ? Math.max(0, Math.min(1, y / availY)) : 0.5;
  return {
    pos_x: Math.round(px * 1000) / 10,
    pos_y: Math.round(py * 1000) / 10,
  };
}

/**
 * Estimate adaptive text tone ("light" text on dark image vs "dark" text on light image)
 * and recommended scrim opacity from RGBA pixel samples of the visible cropped strip.
 * Weights the left 60% slightly higher since the project title lives on the left.
 */
export function computeAutoToneAndDim(
  rgba: ArrayLike<number>,
  width: number,
  height: number
): { auto_tone: "light" | "dark"; auto_dim: number } {
  const pixelCount = Math.min(width * height, Math.floor(rgba.length / 4));
  if (pixelCount <= 0 || width <= 0 || height <= 0) {
    return { auto_tone: "dark", auto_dim: 0.34 };
  }

  let wSum = 0;
  let lSum = 0;
  let lSqSum = 0;
  const leftCutoff = Math.ceil(width * 0.6);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const alpha = (rgba[idx + 3] ?? 255) / 255;
    // Composite transparent pixels over light UI background
    const r = ((rgba[idx] ?? 0) * alpha + 255 * (1 - alpha)) / 255;
    const g = ((rgba[idx + 1] ?? 0) * alpha + 255 * (1 - alpha)) / 255;
    const b = ((rgba[idx + 2] ?? 0) * alpha + 255 * (1 - alpha)) / 255;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const col = i % width;
    const weight = col < leftCutoff ? 1.5 : 1.0;

    wSum += weight;
    lSum += weight * lum;
    lSqSum += weight * lum * lum;
  }

  const mean = lSum / wSum;
  const variance = Math.max(0, lSqSum / wSum - mean * mean);
  const stdDev = Math.sqrt(variance);

  const auto_tone: "light" | "dark" = mean < 0.52 ? "dark" : "light";
  const midGrayProximity = 1 - Math.min(1, Math.abs(mean - 0.5) / 0.45);
  const busyness = Math.min(1, stdDev / 0.28);
  const rawDim = 0.16 + 0.24 * midGrayProximity + 0.16 * busyness;
  const auto_dim = Math.round(Math.max(0.14, Math.min(0.58, rawDim)) * 100) / 100;

  return { auto_tone, auto_dim };
}

export function resolveEffectiveTone(bg: FolderBackground): "light" | "dark" {
  if (bg.tone === "light" || bg.tone === "dark") return bg.tone;
  return bg.auto_tone === "light" ? "light" : "dark";
}

export function resolveEffectiveDim(bg: FolderBackground): number {
  if (typeof bg.dim === "number" && Number.isFinite(bg.dim)) {
    return Math.max(0, Math.min(1, bg.dim));
  }
  if (typeof bg.auto_dim === "number" && Number.isFinite(bg.auto_dim)) {
    return Math.max(0, Math.min(1, bg.auto_dim));
  }
  return 0.34;
}

export function buildRowBgImageStyle(
  bg: FolderBackground,
  imageUrl: string
): {
  backgroundImage: string;
  backgroundPosition: string;
  transform?: string;
  transformOrigin: string;
} {
  const escaped = imageUrl.replace(/["\\]/g, "\\$&");
  return {
    backgroundImage: `url("${escaped}")`,
    backgroundPosition: `${bg.pos_x}% ${bg.pos_y}%`,
    ...(bg.zoom > 1 ? { transform: `scale(${bg.zoom})` } : {}),
    transformOrigin: `${bg.pos_x}% ${bg.pos_y}%`,
  };
}

export function buildRowBgScrimStyle(bg: FolderBackground): { backgroundColor: string } {
  const tone = resolveEffectiveTone(bg);
  const dim = resolveEffectiveDim(bg);
  return {
    backgroundColor:
      tone === "dark" ? `rgba(12, 16, 24, ${dim})` : `rgba(255, 255, 255, ${dim})`,
  };
}
