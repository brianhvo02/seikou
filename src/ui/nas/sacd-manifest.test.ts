// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDisc } from '@seikou/engine/disc/open-disc';
import { RemoteSource } from '@seikou/engine/disc/remote-source';
import type { DiscManifest } from '@seikou/nas/nas-api';
import { SACD_TABLES_PATH, packTables } from '@seikou/sacd/tables-pack';
import { discBadges, mainPlaylist, mainPlaylistId, manifestPlaylistIds } from './library-model';

const IMAGE = readFileSync(join(import.meta.dirname, '../../../fixtures/synthetic/disc-sacd/disc-sacd.iso'));
const SECTOR = 2048;

/** The fixture image's manifest as the NAS serves it: the image by size, the tables pack inlined. */
async function sacdManifest(): Promise<DiscManifest> {
  const pack = await packTables(async (offset, length) => IMAGE.subarray(offset, offset + length), IMAGE.length);
  return {
    discId: 's',
    name: 'Quiet Tides.iso',
    files: [{ path: 'QUIET TIDES.ISO', size: IMAGE.length }, { path: SACD_TABLES_PATH, size: pack.length }],
    inline: { [SACD_TABLES_PATH]: Buffer.from(pack).toString('base64') },
  };
}

describe('a NAS Super Audio CD image', () => {
  it('opens from its manifest as an album, its tables from the pack and its sound by range from the image', async () => {
    const reads: { path: string; offset: number; length: number }[] = [];
    const transport = {
      async read(path: string, offset: number, length: number): Promise<Uint8Array> {
        reads.push({ path, offset, length });
        return IMAGE.subarray(offset, offset + length);
      },
      setToken(): void {},
    };
    const source = new RemoteSource(await sacdManifest(), transport, { chunkBytes: SECTOR, inFlight: 1, readAheadBytes: SECTOR });
    const disc = await openDisc(source);
    expect(disc.format).toBe('sacd');
    expect(disc.sacd?.areas.map((a) => a.kind)).toEqual(['stereo', 'multichannel']);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => r.path === 'QUIET TIDES.ISO')).toBe(true);
    // nothing of the master table or the area tables is read from the image: the pack holds them
    const tables = [[510, 520], [544, 552], [1778, 1788]];
    for (const r of reads) for (const [from, to] of tables) expect(r.offset + r.length <= from! * SECTOR || r.offset >= to! * SECTOR, `read at ${r.offset}`).toBe(true);
  });

  it('is never offered buffering first: the pre-flight has no playlist to count bytes for, so Play opens at once', async () => {
    // the pre-flight's facts come from the main playlist (`mainPlaylist`); with none, it asks no buffering, and Play is
    // enabled with levels known (`manifest !== null && original === null`)
    const m = await sacdManifest();
    expect(manifestPlaylistIds(m)).toEqual([]);
    expect(mainPlaylistId(m)).toBeNull();
    expect(mainPlaylist(m)).toBeNull();
  });

  it('shows its format beside the disc', () => {
    expect(discBadges({ kind: 'iso', format: 'sacd' }, undefined)).toEqual(['ISO', 'SACD']);
  });
});
