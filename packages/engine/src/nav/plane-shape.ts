// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * How a graphics plane of a Blu-ray (menus, PG subtitles) is drawn over the picture. A plane has the video's size and
 * colour matrix: a standard-definition one (720x480, 720x576) has the video's non-square pixels and BT.601, so it is
 * stretched over the video's display rectangle; a high-definition one is BT.709 with square pixels.
 */
import type { YcrcbMatrix } from '@seikou/pg/palette';

/** The tallest standard-definition plane (720x576). */
const SD_MAX_HEIGHT = 576;

/** The `OverlayPlane` options for a graphics plane `height` lines tall. */
export function planeShape(height: number): { readonly matrix: YcrcbMatrix; readonly fitVideo: boolean } {
  return height <= SD_MAX_HEIGHT ? { matrix: 'bt601', fitVideo: true } : { matrix: 'bt709', fitVideo: false };
}
