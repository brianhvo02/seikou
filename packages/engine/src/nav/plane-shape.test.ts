// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { planeShape } from './plane-shape';

describe('planeShape', () => {
  it('a standard-definition plane is BT.601 and stretched over the video', () => {
    expect(planeShape(480)).toEqual({ matrix: 'bt601', fitVideo: true });
    expect(planeShape(576)).toEqual({ matrix: 'bt601', fitVideo: true });
  });

  it('a high-definition plane is BT.709 with square pixels', () => {
    expect(planeShape(720)).toEqual({ matrix: 'bt709', fitVideo: false });
    expect(planeShape(1080)).toEqual({ matrix: 'bt709', fitVideo: false });
  });
});
