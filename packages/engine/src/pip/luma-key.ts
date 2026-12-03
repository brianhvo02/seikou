/*
 * The luma key of a picture-in-picture window.
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/**
 * Makes transparent every pixel of `rgba` whose luma sample is no higher than `upperLimit`, and returns how many
 * there were. `luma` is the picture's Y plane as decoded (rows of `stride` bytes, the picture's `width` first in
 * each), so the key sees the values below black that the conversion to RGB would clip.
 */
export function applyLumaKey(rgba: Uint8ClampedArray, luma: Uint8Array, stride: number, width: number, height: number, upperLimit: number): number {
  let keyed = 0;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const out = y * width * 4 + 3;
    for (let x = 0; x < width; x++) {
      if (luma[row + x]! <= upperLimit) {
        rgba[out + x * 4] = 0;
        keyed++;
      }
    }
  }
  return keyed;
}

/** Pixel formats of a decoded frame whose first plane is 8-bit luma. */
const LUMA_FIRST = new Set(['I420', 'I420A', 'I422', 'I444', 'NV12']);

/** Whether a decoded frame of this pixel format has a luma plane `readLuma` can read. */
export function lumaReadable(format: string | null): boolean {
  return format !== null && LUMA_FIRST.has(format);
}

/**
 * The Y plane of a decoded frame, with its row stride, or null when the frame's pixels can't be read as 8-bit planes
 * (a frame the browser keeps on the GPU without a readable format): its window is then drawn without the key.
 */
export async function readLuma(frame: VideoFrame): Promise<{ readonly luma: Uint8Array; readonly stride: number; readonly width: number; readonly height: number } | null> {
  if (!lumaReadable(frame.format)) return null;
  const v = frame.visibleRect;
  const rect = v ? { x: v.x, y: v.y, width: v.width, height: v.height } : { x: 0, y: 0, width: frame.codedWidth, height: frame.codedHeight };
  const { width, height } = rect;
  try {
    const buffer = new Uint8Array(frame.allocationSize({ rect }));
    const layout = await frame.copyTo(buffer, { rect });
    const y = layout[0];
    if (!y) return null;
    return { luma: buffer.subarray(y.offset, y.offset + y.stride * height), stride: y.stride, width, height };
  } catch {
    return null;
  }
}
