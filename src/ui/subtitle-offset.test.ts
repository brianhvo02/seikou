// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { parseSubtitleOffset } from './subtitle-offset';

describe('parseSubtitleOffset', () => {
  it('reads seconds, with a sign, a comma or a unit', () => {
    expect(parseSubtitleOffset('1.25')).toBe(1250);
    expect(parseSubtitleOffset('+0.3 s')).toBe(300);
    expect(parseSubtitleOffset('−1.2 s')).toBe(-1200);
    expect(parseSubtitleOffset('-0,4')).toBe(-400);
    expect(parseSubtitleOffset('.5')).toBe(500);
    expect(parseSubtitleOffset('0')).toBe(0);
    expect(parseSubtitleOffset('-0')).toBe(0);
  });

  it('reads milliseconds with ms', () => {
    expect(parseSubtitleOffset('350ms')).toBe(350);
    expect(parseSubtitleOffset('- 80 MS')).toBe(-80);
  });

  it('refuses what is neither', () => {
    for (const text of ['', 'soon', '1.2.3', '1:20', '1e3', '0.1234']) expect(parseSubtitleOffset(text)).toBeNull();
  });
});
