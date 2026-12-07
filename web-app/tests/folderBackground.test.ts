import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAutoToneAndDim,
  computeCropRect,
  cropOriginToPosition,
  resolveEffectiveDim,
} from "../src/model/folderBackground.ts";

function fillRgba(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => [number, number, number]
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelAt(x, y);
      const idx = (y * width + x) * 4;
      out[idx] = r;
      out[idx + 1] = g;
      out[idx + 2] = b;
      out[idx + 3] = 255;
    }
  }
  return out;
}

test("crop rectangle stays within image bounds and round-trips pan origin", () => {
  // 16:9 photo framed inside a wide 20:1 project row banner at 1x and 2x zoom
  const c1 = computeCropRect(16 / 9, 20, 50, 0, 1);
  assert.equal(c1.width, 1);
  assert.equal(c1.y, 0);
  assert.ok(c1.height > 0.08 && c1.height < 0.1);

  const c2 = computeCropRect(16 / 9, 20, 75, 100, 2);
  assert.equal(c2.width, 0.5);
  assert.ok(Math.abs(c2.x + c2.width - 0.875) < 1e-6);
  assert.ok(Math.abs(c2.y + c2.height - 1) < 1e-6);

  const back = cropOriginToPosition(c2.x, c2.y, c2.width, c2.height);
  assert.equal(back.pos_x, 75);
  assert.equal(back.pos_y, 100);
});

test("auto transparency gives darker and busier strips stronger fade toward theme background", () => {
  const calmDark = computeAutoToneAndDim(
    fillRgba(20, 8, () => [20, 24, 34]),
    20,
    8
  );
  const calmLight = computeAutoToneAndDim(
    fillRgba(20, 8, () => [235, 240, 246]),
    20,
    8
  );
  const busyMid = computeAutoToneAndDim(
    fillRgba(20, 8, (x, y) => ((x + y) % 2 === 0 ? [220, 220, 220] : [35, 35, 35])),
    20,
    8
  );
  const calmMid = computeAutoToneAndDim(
    fillRgba(20, 8, () => [128, 128, 128]),
    20,
    8
  );

  // Dark strips need more transparency (higher auto_dim -> lower opacity) than light strips in light mode
  assert.ok(calmDark.auto_dim > calmLight.auto_dim + 0.25);
  // In dark mode, the opposite holds: bright strips need stronger fade than dark strips
  assert.ok(calmLight.auto_dim_dark > calmDark.auto_dim_dark + 0.25);
  // Busy high-contrast mid-tone strips need more transparency than uniform mid-tone strips
  assert.ok(busyMid.auto_dim > calmMid.auto_dim + 0.08);
  assert.ok(busyMid.auto_dim_dark > calmMid.auto_dim_dark + 0.08);

  // Legacy saved backgrounds without auto_dim_dark still invert cleanly in dark mode
  const legacyBright = {
    blob: "aa/0123456789abcdef.png",
    pos_x: 50,
    pos_y: 50,
    zoom: 1,
    dim: null,
    tone: "auto" as const,
    auto_dim: calmLight.auto_dim,
  };
  assert.ok(resolveEffectiveDim(legacyBright, "dark") > resolveEffectiveDim(legacyBright, "light") + 0.25);
});
