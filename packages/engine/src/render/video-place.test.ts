// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, it } from 'vitest';
import { placeVideo, videoBox, videoClip, wholePicture } from './video-place';

const whole = { x: 0, y: 0, width: 1, height: 1 };

it('reads an area as the part of the screen it names', () => {
  expect(videoBox({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole })).toEqual({ x: 0.25, y: 0.5, width: 0.5, height: 0.5 });
  expect(videoBox({ area: { x: NaN, y: Infinity, width: -1, height: NaN }, clip: whole })).toEqual({ x: 0, y: 0, width: 0, height: 0 });
});
it('keeps a clip inside the picture', () => {
  expect(videoClip({ area: whole, clip: { x: -0.5, y: 0.25, width: 2, height: 0.5 } })).toEqual({ x: 0, y: 0.25, width: 1, height: 0.5 });
  expect(wholePicture(videoClip({ area: whole, clip: { x: -1, y: -1, width: 3, height: 3 } }))).toBe(true);
  expect(wholePicture({ x: 0, y: 0.25, width: 1, height: 0.5 })).toBe(false);
});
it('places a picture as the compositor did', () => {
  expect(placeVideo(null, 1920, 1080, 1920, 1080)).toEqual({ rect: { x: 0, y: 0, width: 1920, height: 1080 }, clip: null });
  expect(placeVideo({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole }, 1920, 1080, 1920, 1080).rect).toEqual({ x: 480, y: 540, width: 960, height: 540 });
  expect(placeVideo({ area: { x: 0.5, y: 0, width: 0.5, height: 0.5 }, clip: whole }, 1920, 1080, 1000, 1000).rect).toEqual({ x: 500, y: 218, width: 500, height: 281 });
  expect(placeVideo({ area: { x: 0, y: 0, width: 0.5, height: 0.5 }, clip: whole }, 1440, 1080, 1920, 1080).rect).toEqual({ x: 120, y: 0, width: 720, height: 540 });
});
