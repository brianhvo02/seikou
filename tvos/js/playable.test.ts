// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { pictureless, playableOnTv } from './playable';

describe('what the television plays', () => {
  it('is a Blu-ray, which a disc with no format is', () => {
    expect(playableOnTv({})).toBe(true);
    expect(playableOnTv({ format: 'bdmv' })).toBe(true);
  });

  it('is no other format', () => {
    for (const format of ['dvd', 'hddvd', 'vcd', 'svcd', 'sacd'] as const) expect(playableOnTv({ format })).toBe(false);
  });
});

describe('a level without a picture', () => {
  it('is Original in a coding the television has no decoder for', () => {
    expect(pictureless('mpeg2', 'original')).toBe(true);
    expect(pictureless('vc1', 'original')).toBe(true);
    expect(pictureless('mpeg2', 'h264-1080')).toBe(false);
    expect(pictureless(null, 'original')).toBe(false);
  });
});
