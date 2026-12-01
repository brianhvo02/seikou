// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { CODING_DVD_LPCM, CODING_DVD_SUBPICTURE } from '@seikou/dvd/model';
import { streamCodingName } from './coding-name';
import { CODING_OPUS } from '../decode/opus-decoder';

describe('streamCodingName', () => {
  it('names the coding types outside the Blu-ray byte range', () => {
    expect(streamCodingName(CODING_DVD_LPCM)).toBe('LPCM');
    expect(streamCodingName(CODING_DVD_SUBPICTURE)).toBe('DVD subpictures');
    expect(streamCodingName(CODING_OPUS)).toBe('Opus');
  });

  it("keeps Blu-ray's names", () => {
    expect(streamCodingName(0x81)).toBe('Dolby Digital (AC-3)');
    expect(streamCodingName(0x80)).toBe('LPCM');
  });
});
