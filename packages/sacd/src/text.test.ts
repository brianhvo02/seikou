// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildText } from '../../../tests/helpers/sacd-builders';
import { SacdParseError } from './error';
import { albumTitle } from './text';

describe('albumTitle', () => {
  it('reads the text at the offset in byte 16', () => {
    const bytes = buildText({ albumTitle: 'Lantern Road', discTitle: 'Lantern Road, Disc Two' });
    expect(bytes[16] * 256 + bytes[17]).toBeGreaterThan(0);
    expect(albumTitle(bytes, 1)).toBe('Lantern Road');
  });

  it('falls back to the disc title when byte 16 has no offset', () => {
    expect(albumTitle(buildText({ discTitle: 'Starfall Wanderer' }), 1)).toBe('Starfall Wanderer');
  });

  it('is null when neither offset is set', () => {
    expect(albumTitle(buildText({}), 1)).toBeNull();
  });

  it('is null for a character set the format has not established', () => {
    expect(albumTitle(buildText({ albumTitle: 'Lantern Road' }), 2)).toBeNull();
  });

  it('reads only the first sector of several', () => {
    const two = new Uint8Array(4096);
    two.set(buildText({ albumTitle: 'Lantern Road' }));
    expect(albumTitle(two, 1)).toBe('Lantern Road');
  });

  it('throws for a wrong signature or a text that never ends', () => {
    expect(() => albumTitle(buildText({ albumTitle: 'x', signature: 'SACDXXXX' }), 1)).toThrow(SacdParseError);
    const bytes = buildText({ albumTitle: 'Lantern Road' });
    bytes.fill(0x41, 64);
    expect(() => albumTitle(bytes, 1)).toThrow(SacdParseError);
    expect(() => albumTitle(bytes.subarray(0, 20), 1)).toThrow(SacdParseError);
  });
});
