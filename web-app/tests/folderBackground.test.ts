import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAutoToneAndDim,
  computeCropRect,
  cropOriginToPosition,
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

test("auto tone and dimming adapt to dark, light, and high-contrast strips", () => {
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

  assert.equal(calmDark.auto_tone, "dark");
  assert.equal(calmLight.auto_tone, "light");
  // Busy mid-tone strip requires stronger automatic dimming than calm dark/light strips
  assert.ok(busyMid.auto_dim > calmDark.auto_dim + 0.15);
  assert.ok(busyMid.auto_dim > calmLight.auto_dim + 0.15);
});
