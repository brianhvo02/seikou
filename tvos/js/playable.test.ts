// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { playableOnTv } from './playable';

describe('what the television plays', () => {
  it('is a Blu-ray, which a disc with no format is', () => {
    expect(playableOnTv({})).toBe(true);
    expect(playableOnTv({ format: 'bdmv' })).toBe(true);
  });

  it('is no other format', () => {
    for (const format of ['dvd', 'hddvd', 'vcd', 'svcd', 'sacd'] as const) expect(playableOnTv({ format })).toBe(false);
  });
});
