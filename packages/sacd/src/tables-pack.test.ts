// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { SACD_SECTOR, buildArea, buildImage, buildMaster, buildText } from '../../../tests/helpers/sacd-builders';
import { SacdParseError } from './error';
import type { SacdRead } from './image';
import { openSacd } from './model';
import { SACD_TABLES_MAX_BYTES, SACD_TABLES_PATH, packTables, packedRead } from './tables-pack';
import type { ByteSource } from '@seikou/bdmv/byte-source';

const area = buildArea({
  kind: 'stereo',
  frameFormat: 2,
  channels: 2,
  frames: 3300,
  soundStart: 552,
  soundEnd: 9000,
  tracks: [
    { startFrame: 150, frames: 1500, startSector: 700, title: 'Lantern Road' },
    { startFrame: 1800, frames: 1500, startSector: 3000, title: 'Starfall Wanderer' },
  ],
});
const bytes = buildImage(9100, new Map([[510, buildMaster({ stereo: { table: 544, copy: 9001, sectors: 8 } })], [511, buildText({ albumTitle: 'Lantern Road' })], [544, area], [9001, area]]));
const read: SacdRead = async (o, l) => bytes.subarray(o, Math.min(bytes.length, o + l));

function source(r: SacdRead): ByteSource {
  return {
    exists: (p) => p === 'disc.iso',
    size: () => bytes.length,
    list: () => ['disc.iso'],
    read: (_p, o, l) => r(o, l),
  };
}

describe('SACD_TABLES_PATH', () => {
  it('names the file a NAS manifest carries', () => {
    expect(SACD_TABLES_PATH).toBe('SACD/TABLES.BIN');
  });
});

describe('packTables and packedRead', () => {
  it('serves sectors 510 to 519 and the area table from the pack, anything else from the fallback', async () => {
    const pack = await packTables(read, bytes.length);
    const seen: number[] = [];
    const served = packedRead(pack, async (o, l) => {
      seen.push(o);
      return read(o, l);
    });
    expect(await served(510 * SACD_SECTOR, 8)).toEqual(await read(510 * SACD_SECTOR, 8));
    expect(await served(544 * SACD_SECTOR, 8 * SACD_SECTOR)).toEqual(await read(544 * SACD_SECTOR, 8 * SACD_SECTOR));
    expect(await served(519 * SACD_SECTOR, SACD_SECTOR)).toEqual(await read(519 * SACD_SECTOR, SACD_SECTOR));
    expect(seen).toEqual([]);
    // across the end of the packed run, outside it, and the copy of the table
    await served(519 * SACD_SECTOR, 2 * SACD_SECTOR);
    await served(600 * SACD_SECTOR, 100);
    await served(9001 * SACD_SECTOR, SACD_SECTOR);
    expect(seen).toEqual([519 * SACD_SECTOR, 600 * SACD_SECTOR, 9001 * SACD_SECTOR]);
  });

  it('opens an image through the pack with a fallback that throws, as it opens the image', async () => {
    const direct = await openSacd(source(read), 'disc.iso');
    const pack = await packTables(read, bytes.length);
    const packed = await openSacd(
      source(async () => {
        throw new Error('read');
      }),
      'disc.iso',
      pack,
    );
    expect(packed).toEqual(direct);
  });

  it('is at most the size of sectors 510 to 519 and two tables of 255 sectors, with their records, which it reaches', async () => {
    expect(SACD_TABLES_MAX_BYTES).toBe(3 * 8 + (10 + 255 + 255) * SACD_SECTOR);
    const big = (kind: 'stereo' | 'multichannel', soundStart: number): Uint8Array =>
      buildArea({ kind, frameFormat: 2, channels: kind === 'stereo' ? 2 : 6, frames: 3300, soundStart, soundEnd: soundStart + 100, sectors: 255, tracks: [{ startFrame: 150, frames: 1500, startSector: soundStart }] });
    const stereo = big('stereo', 1100);
    const multi = big('multichannel', 1300);
    const image = buildImage(1500, new Map([[510, buildMaster({ stereo: { table: 544, copy: 0, sectors: 255 }, multichannel: { table: 800, copy: 0, sectors: 255 } })], [544, stereo], [800, multi]]));
    const pack = await packTables(async (o, l) => image.subarray(o, Math.min(image.length, o + l)), image.length);
    expect(pack.length).toBe(SACD_TABLES_MAX_BYTES);
  });

  it('refuses a pack that is cut short', async () => {
    const pack = await packTables(read, bytes.length);
    expect(() => packedRead(pack.subarray(0, pack.length - 1), read)).toThrow(SacdParseError);
    expect(() => packedRead(new Uint8Array(3), read)).toThrow(SacdParseError);
  });
});
