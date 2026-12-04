// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { ANAGLYPH_FRAGMENT, anaglyphPixel, createWebGlAnaglyphStage } from './anaglyph';

describe('anaglyph', () => {
  it('takes red from the left view and green and blue from the right', () => {
    expect(anaglyphPixel([10, 20, 30], [40, 50, 60])).toEqual([10, 50, 60]);
    expect(anaglyphPixel([255, 255, 255], [0, 0, 0])).toEqual([255, 0, 0]);
    expect(anaglyphPixel([0, 0, 0], [255, 255, 255])).toEqual([0, 255, 255]); // what only the right eye sees is cyan
  });

  it('the shader reads the left view from the left half of the pair and the right view from the right half', () => {
    expect(ANAGLYPH_FRAGMENT).toMatch(/texture\(pair, vec2\(uv\.x \* 0\.5, uv\.y\)\)\.r/);
    expect(ANAGLYPH_FRAGMENT).toMatch(/texture\(pair, vec2\(uv\.x \* 0\.5 \+ 0\.5, uv\.y\)\)\.gb/);
  });

  it('answers null without WebGL2, and stops asking for a context after three failures', () => {
    let made = 0;
    const stage = createWebGlAnaglyphStage(() => (made++, { getContext: () => null }) as unknown as OffscreenCanvas);
    const frame = { codedWidth: 3840, codedHeight: 1080 } as unknown as VideoFrame;
    for (let i = 0; i < 5; i++) expect(stage.process(frame)).toBeNull();
    expect(made).toBe(3);
  });

  it('answers null for a frame with no size', () => {
    const stage = createWebGlAnaglyphStage(() => ({ getContext: () => null }) as unknown as OffscreenCanvas);
    expect(stage.process({ codedWidth: 0, codedHeight: 0 } as unknown as VideoFrame)).toBeNull();
  });
});
