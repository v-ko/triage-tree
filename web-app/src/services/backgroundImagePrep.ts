import {
  computeAutoToneAndDim,
  computeCropRect,
  DEFAULT_ROW_BANNER_ASPECT,
} from "../model/folderBackground";

const MAX_BANNER_WIDTH = 1920;
const MAX_BANNER_HEIGHT = 1920;
const DIRECT_UPLOAD_MAX_BYTES = 1_500_000;
const MAX_PASSTHROUGH_GIF_BYTES = 10 * 1024 * 1024;
const SAMPLE_W = 96;
const SAMPLE_H = 16;

export interface LoadedImage {
  img: HTMLImageElement;
  width: number;
  height: number;
  dispose: () => void;
}

export function loadImageElement(source: Blob | string): Promise<LoadedImage> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let objectUrl: string | null = null;
    const dispose = () => {
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
    };
    if (typeof source === "string") {
      img.crossOrigin = "anonymous";
    } else {
      objectUrl = URL.createObjectURL(source);
    }
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width <= 0 || height <= 0) {
        dispose();
        reject(new Error("Image has empty dimensions."));
        return;
      }
      resolve({ img, width, height, dispose });
    };
    img.onerror = () => {
      dispose();
      reject(new Error("Could not decode image."));
    };
    img.src = objectUrl ?? (source as string);
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Sample the visible cropped horizontal strip of `img` to estimate adaptive
 * scrim opacity and light/dark text tone.
 */
export function sampleBandToneAndDim(
  img: HTMLImageElement,
  containerAspect: number = DEFAULT_ROW_BANNER_ASPECT,
  posX: number = 50,
  posY: number = 50,
  zoom: number = 1
): { auto_tone: "light" | "dark"; auto_dim: number; auto_dim_dark: number } {
  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (natW <= 0 || natH <= 0) {
    return { auto_tone: "dark", auto_dim: 0.34, auto_dim_dark: 0.5 };
  }

  const crop = computeCropRect(natW / natH, containerAspect, posX, posY, zoom);
  const sx = crop.x * natW;
  const sy = crop.y * natH;
  const sw = Math.max(1, crop.width * natW);
  const sh = Math.max(1, crop.height * natH);

  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_W;
  canvas.height = SAMPLE_H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    return { auto_tone: "dark", auto_dim: 0.34, auto_dim_dark: 0.5 };
  }
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, SAMPLE_W, SAMPLE_H);
  try {
    const data = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    return computeAutoToneAndDim(data, SAMPLE_W, SAMPLE_H);
  } catch {
    return { auto_tone: "dark", auto_dim: 0.34, auto_dim_dark: 0.5 };
  }
}

export interface PreparedBannerImage {
  uploadBlob: Blob;
  auto_tone: "light" | "dark";
  auto_dim: number;
  auto_dim_dark: number;
}

/**
 * Downscale oversized images client-side (max 1920px, WebP with JPEG fallback)
 * and compute initial auto tone + dim for the default centered crop band.
 */
export async function prepareBannerImageForUpload(
  file: Blob,
  rowAspect: number = DEFAULT_ROW_BANNER_ASPECT
): Promise<PreparedBannerImage> {
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error("Please choose an image file (PNG, JPEG, WebP, or GIF).");
  }

  const loaded = await loadImageElement(file);
  try {
    const { auto_tone, auto_dim, auto_dim_dark } = sampleBandToneAndDim(
      loaded.img,
      rowAspect,
      50,
      50,
      1
    );

    // Keep animated GIFs intact when reasonably sized
    if (file.type === "image/gif" && file.size <= MAX_PASSTHROUGH_GIF_BYTES) {
      return { uploadBlob: file, auto_tone, auto_dim, auto_dim_dark };
    }

    const fitsBounds = loaded.width <= MAX_BANNER_WIDTH && loaded.height <= MAX_BANNER_HEIGHT;
    const isDirectType =
      file.type === "image/webp" || file.type === "image/jpeg" || file.type === "image/png";
    if (fitsBounds && isDirectType && file.size <= DIRECT_UPLOAD_MAX_BYTES) {
      return { uploadBlob: file, auto_tone, auto_dim, auto_dim_dark };
    }

    const scale = Math.min(1, MAX_BANNER_WIDTH / loaded.width, MAX_BANNER_HEIGHT / loaded.height);
    const outW = Math.max(1, Math.round(loaded.width * scale));
    const outH = Math.max(1, Math.round(loaded.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return { uploadBlob: file, auto_tone, auto_dim, auto_dim_dark };
    }
    ctx.drawImage(loaded.img, 0, 0, outW, outH);

    let encoded = await canvasToBlob(canvas, "image/webp", 0.86);
    if (!encoded || encoded.type !== "image/webp") {
      encoded = await canvasToBlob(canvas, "image/jpeg", 0.86);
    }
    const uploadBlob =
      encoded && (encoded.size < file.size || !fitsBounds || !isDirectType) ? encoded : file;

    return { uploadBlob, auto_tone, auto_dim, auto_dim_dark };
  } finally {
    loaded.dispose();
  }
}

export async function fetchImageAsPngBlob(imageUrl: string): Promise<Blob> {
  const res = await fetch(imageUrl);
  if (!res.ok) {
    throw new Error(`Failed to load cover image (${res.status}).`);
  }
  const blob = await res.blob();
  if (blob.type === "image/png") {
    return blob;
  }
  const loaded = await loadImageElement(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = loaded.width;
    canvas.height = loaded.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not convert cover image to PNG.");
    }
    ctx.drawImage(loaded.img, 0, 0, loaded.width, loaded.height);
    const png = await canvasToBlob(canvas, "image/png", 1);
    if (!png) {
      throw new Error("Could not encode cover image as PNG.");
    }
    return png;
  } finally {
    loaded.dispose();
  }
}

export function measureTreeRowAspect(itemId?: string): number {
  if (itemId) {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(itemId)
        : itemId.replace(/["\\]/g, "\\$&");
    const rowEl = document.querySelector(`#treePane .row[data-id="${escaped}"]`);
    if (rowEl instanceof HTMLElement) {
      const rect = rowEl.getBoundingClientRect();
      const gutterEl = rowEl.querySelector(".row-select-col");
      const gutterWidth =
        gutterEl instanceof HTMLElement ? gutterEl.getBoundingClientRect().width : 46;
      const bannerWidth = rect.width - gutterWidth;
      const targetHeight = Math.max(36, rect.height);
      if (bannerWidth > 160) {
        return Math.max(6, Math.min(40, bannerWidth / targetHeight));
      }
    }
  }
  const pane = document.querySelector(".tree-pane");
  if (pane instanceof HTMLElement && pane.clientWidth - 46 > 160) {
    return Math.max(6, Math.min(40, (pane.clientWidth - 46) / 36));
  }
  return DEFAULT_ROW_BANNER_ASPECT;
}
