// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Where a picture goes on the screen: fitted to it, or put where a disc's Java has the primary video. Plain arithmetic,
 * shared by the compositor and by a host that draws the video itself.
 * @internal
 */
import type { Rect } from '@seikou/ass/host-types';
import { PLANE_HEIGHT, PLANE_WIDTH } from '../bdj-provider';
import type { ScreenRect, VideoArea } from '../bdj-types';

export type { Rect };

/**
 * The largest rectangle of the source's aspect ratio that fits inside the destination, centred and rounded to whole
 * pixels. Any non-positive size gives an empty rectangle at the origin.
 */
export function fitRect(srcW: number, srcH: number, dstW: number, dstH: number): Rect {
  if (!(srcW > 0 && srcH > 0 && dstW > 0 && dstH > 0)) return { x: 0, y: 0, width: 0, height: 0 };
  const scale = Math.min(dstW / srcW, dstH / srcH);
  const width = Math.round(srcW * scale);
  const height = Math.round(srcH * scale);
  return { x: Math.floor((dstW - width) / 2), y: Math.floor((dstH - height) / 2), width, height };
}

const finite = (v: number): number => (Number.isFinite(v) ? v : 0);
const unit = (v: number): number => Math.min(1, Math.max(0, finite(v)));

/**
 * The part of the 16:9 screen a video area names: `x` and `y` made finite (else 0), `width` and `height` finite and not
 * negative (else 0).
 * @internal
 */
export function videoBox(area: VideoArea): ScreenRect {
  const { x, y, width, height } = area.area;
  return { x: finite(x), y: finite(y), width: Math.max(0, finite(width)), height: Math.max(0, finite(height)) };
}

/**
 * The part of the picture a video area shows, kept inside the picture: every edge between 0 and 1.
 * @internal
 */
export function videoClip(area: VideoArea): ScreenRect {
  const { clip } = area;
  const x = unit(clip.x);
  const y = unit(clip.y);
  return { x, y, width: unit(clip.x + clip.width) - x, height: unit(clip.y + clip.height) - y };
}

/**
 * Whether a clip, as `videoClip` gives it, is the whole picture.
 * @internal
 */
export function wholePicture(clip: ScreenRect): boolean {
  return clip.x === 0 && clip.y === 0 && clip.width === 1 && clip.height === 1;
}

/**
 * Where a picture of this display size is drawn on a canvas: fitted to it, or, with an area, its clip fitted into the
 * area's part of the 16:9 rectangle (`clip` is then the part of the picture to draw).
 * @internal
 */
export function placeVideo(
  area: VideoArea | null, displayWidth: number, displayHeight: number, canvasWidth: number, canvasHeight: number,
): { readonly rect: Rect; readonly clip: ScreenRect | null } {
  if (!area) return { rect: fitRect(displayWidth, displayHeight, canvasWidth, canvasHeight), clip: null };
  const clip = videoClip(area);
  const box = videoBox(area);
  const screen = fitRect(PLANE_WIDTH, PLANE_HEIGHT, canvasWidth, canvasHeight);
  const r = fitRect(displayWidth * clip.width, displayHeight * clip.height, box.width * screen.width, box.height * screen.height);
  const rect = { x: Math.round(screen.x + box.x * screen.width) + r.x, y: Math.round(screen.y + box.y * screen.height) + r.y, width: r.width, height: r.height };
  return { rect, clip };
}
