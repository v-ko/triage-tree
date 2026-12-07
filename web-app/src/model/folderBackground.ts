import type { FolderBackground } from "./Folder";
import type { ThemeMode } from "./UserSettings";

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_ROW_BANNER_ASPECT = 27; // ~972px x 36px typical tree row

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
): { auto_tone: "light" | "dark"; auto_dim: number; auto_dim_dark: number } {
  const pixelCount = Math.min(width * height, Math.floor(rgba.length / 4));
  if (pixelCount <= 0 || width <= 0 || height <= 0) {
    return { auto_tone: "dark", auto_dim: 0.34, auto_dim_dark: 0.5 };
  }

  let wSum = 0;
  let lSumLight = 0;
  let lSqSumLight = 0;
  let lSumDark = 0;
  let lSqSumDark = 0;
  const leftCutoff = Math.ceil(width * 0.6);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const alpha = (rgba[idx + 3] ?? 255) / 255;
    const rawR = rgba[idx] ?? 0;
    const rawG = rgba[idx + 1] ?? 0;
    const rawB = rgba[idx + 2] ?? 0;
    // Composite transparent pixels over the light (#ffffff) and dark (#13161c) row canvases
    const rL = (rawR * alpha + 255 * (1 - alpha)) / 255;
    const gL = (rawG * alpha + 255 * (1 - alpha)) / 255;
    const bL = (rawB * alpha + 255 * (1 - alpha)) / 255;
    const lumL = 0.2126 * rL + 0.7152 * gL + 0.0722 * bL;

    const rD = (rawR * alpha + 19 * (1 - alpha)) / 255;
    const gD = (rawG * alpha + 22 * (1 - alpha)) / 255;
    const bD = (rawB * alpha + 28 * (1 - alpha)) / 255;
    const lumD = 0.2126 * rD + 0.7152 * gD + 0.0722 * bD;

    const col = i % width;
    const weight = col < leftCutoff ? 1.5 : 1.0;

    wSum += weight;
    lSumLight += weight * lumL;
    lSqSumLight += weight * lumL * lumL;
    lSumDark += weight * lumD;
    lSqSumDark += weight * lumD * lumD;
  }

  const meanLight = lSumLight / wSum;
  const stdLight = Math.sqrt(Math.max(0, lSqSumLight / wSum - meanLight * meanLight));
  const meanDark = lSumDark / wSum;
  const stdDark = Math.sqrt(Math.max(0, lSqSumDark / wSum - meanDark * meanDark));

  // Images are blended into the theme background via transparency (opacity = 1 - dim).
  // In light mode, darker & busier strips need stronger fade so dark text stays crisp.
  // In dark mode, brighter & busier strips need stronger fade so light text stays crisp.
  const darkness = 1 - meanLight;
  const busyLight = Math.min(1, stdLight / 0.28);
  const rawDim = 0.22 + 0.44 * darkness + 0.14 * busyLight;
  const auto_dim = Math.round(Math.max(0.2, Math.min(0.78, rawDim)) * 100) / 100;

  const busyDark = Math.min(1, stdDark / 0.28);
  const rawDimDark = 0.26 + 0.44 * meanDark + 0.14 * busyDark;
  const auto_dim_dark = Math.round(Math.max(0.24, Math.min(0.8, rawDimDark)) * 100) / 100;

  return { auto_tone: "light", auto_dim, auto_dim_dark };
}

export function resolveEffectiveDim(
  bg: FolderBackground,
  themeMode: ThemeMode = "light"
): number {
  if (typeof bg.dim === "number" && Number.isFinite(bg.dim)) {
    return Math.max(0, Math.min(1, bg.dim));
  }
  if (themeMode === "dark") {
    if (typeof bg.auto_dim_dark === "number" && Number.isFinite(bg.auto_dim_dark)) {
      return Math.max(0, Math.min(1, bg.auto_dim_dark));
    }
    if (typeof bg.auto_dim === "number" && Number.isFinite(bg.auto_dim)) {
      // Backwards-compatible dark derivation for banners saved before auto_dim_dark existed
      return Math.round(Math.max(0.28, Math.min(0.78, 0.96 - bg.auto_dim)) * 100) / 100;
    }
    return 0.54;
  }
  if (typeof bg.auto_dim === "number" && Number.isFinite(bg.auto_dim)) {
    return Math.max(0, Math.min(1, bg.auto_dim));
  }
  return 0.5;
}

export function resolveEffectiveOpacity(
  bg: FolderBackground,
  themeMode: ThemeMode = "light"
): number {
  return (
    Math.round(Math.max(0, Math.min(1, 1 - resolveEffectiveDim(bg, themeMode))) * 1000) /
    1000
  );
}

export function buildRowBgImageStyle(
  bg: FolderBackground,
  imageUrl: string,
  themeMode: ThemeMode = "light"
): {
  backgroundImage: string;
  backgroundPosition: string;
  opacity: number;
  transform?: string;
  transformOrigin: string;
} {
  const escaped = imageUrl.replace(/["\\]/g, "\\$&");
  return {
    backgroundImage: `url("${escaped}")`,
    backgroundPosition: `${bg.pos_x}% ${bg.pos_y}%`,
    opacity: resolveEffectiveOpacity(bg, themeMode),
    ...(bg.zoom > 1 ? { transform: `scale(${bg.zoom})` } : {}),
    transformOrigin: `${bg.pos_x}% ${bg.pos_y}%`,
  };
}
