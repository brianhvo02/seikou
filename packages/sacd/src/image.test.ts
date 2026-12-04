// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { SacdParseError } from './error';
import { SECTOR, isSacdImage, readSectors, type SacdRead } from './image';

const readerOf =
  (bytes: Uint8Array): SacdRead =>
  async (offset, length) =>
    bytes.subarray(offset, Math.min(bytes.length, offset + length));

/** An image of `sectors` zero sectors with `SACDMTOC` written at the start of `at`. */
function image(sectors: number, at: number): Uint8Array {
  const bytes = new Uint8Array(sectors * SECTOR);
  bytes.set(new TextEncoder().encode('SACDMTOC'), at * SECTOR);
  return bytes;
}

describe('isSacdImage', () => {
  it('is true for a whole number of sectors with the master table at sector 510', async () => {
    const bytes = image(600, 510);
    expect(await isSacdImage(readerOf(bytes), bytes.length)).toBe(true);
  });

  it('is false when the signature is in another sector', async () => {
    const bytes = image(600, 520);
    expect(await isSacdImage(readerOf(bytes), bytes.length)).toBe(false);
  });

  it('is false when the size is not a multiple of 2048', async () => {
    const bytes = image(600, 510);
    expect(await isSacdImage(readerOf(bytes), bytes.length - 1)).toBe(false);
  });

  it('is false, without throwing, for a 100-byte file', async () => {
    const bytes = new Uint8Array(100);
    expect(await isSacdImage(readerOf(bytes), bytes.length)).toBe(false);
  });
});

describe('readSectors', () => {
  it('reads whole sectors by number', async () => {
    const bytes = image(600, 510);
    const got = await readSectors(readerOf(bytes), 510, 2);
    expect(got.length).toBe(2 * SECTOR);
    expect(new TextDecoder().decode(got.subarray(0, 8))).toBe('SACDMTOC');
  });

  it('throws a parse error when the image ends before the sectors do', async () => {
    const bytes = image(600, 510);
    await expect(readSectors(readerOf(bytes), 599, 2)).rejects.toBeInstanceOf(SacdParseError);
  });
});
