// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { fixtureDiscFiles } from '../../../tests/helpers/fixture-disc';
import { ACCESS_INTERVAL, type SacdArea } from './area';
import { SECTOR, isSacdImage } from './image';
import { openSacd, sacdPlaylists } from './model';
import { DSD_FRAME_BYTES, SoundReader, frameTimes, type SacdFrame } from './sound';

const IMAGE = 'disc-sacd.iso';
const bytes = fixtureDiscFiles('disc-sacd').get(IMAGE)!;
const source: ByteSource = {
  exists: (p) => p === IMAGE,
  size: () => bytes.length,
  list: () => [IMAGE],
  read: async (_p, offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)),
};
const sector = (n: number): Uint8Array => bytes.subarray(n * SECTOR, (n + 1) * SECTOR);

function frames(area: SacdArea): SacdFrame[] {
  const reader = new SoundReader(area.frameFormat === 0, area.channels);
  const out: SacdFrame[] = [];
  for (let s = area.soundStart; s <= area.soundEnd; s++) out.push(...reader.push(sector(s)));
  out.push(...reader.flush());
  return out;
}

describe('the synthetic Super Audio CD (fixtures/synthetic/disc-sacd)', async () => {
  const disc = await openSacd(source, IMAGE);
  const [stereo, multi] = disc.areas;

  it('is an image with a plain DSD stereo area and a DST 5.1 area that line up', async () => {
    expect(await isSacdImage(async (o, l) => bytes.subarray(o, o + l), bytes.length)).toBe(true);
    expect(disc.warnings).toEqual([]);
    expect(disc.master.catalogueNumber).toBeNull();
    expect(disc.areas.map((a) => [a.kind, a.frameFormat, a.channels, a.sampleRateCode, a.frames])).toEqual([
      ['stereo', 2, 2, 4, 261],
      ['multichannel', 0, 6, 4, 261],
    ]);
    expect(disc.aligned).toBe(true);
    expect(stereo.accessList).toBeNull();
    expect(multi.accessList).not.toBeNull();
  });

  it('has the album title and three titled tracks at frames 16, 106 and 201', () => {
    expect(disc.albumTitle).toBe('Starfall Wanderer');
    for (const area of disc.areas) {
      expect(area.tracks.map((t) => [t.startFrame, t.frames, t.title])).toEqual([
        [16, 90, 'Lantern Road I'],
        [106, 90, 'Lantern Road II'],
        [201, 60, 'Lantern Road III'],
      ]);
    }
  });

  it('yields 261 frames in each area, numbered from 0, of the right size', () => {
    const plain = frames(stereo);
    expect(plain.map((f) => f.frame)).toEqual(Array.from({ length: 261 }, (_, i) => i));
    expect(plain.every((f) => f.data.length === DSD_FRAME_BYTES(2))).toBe(true);
    const dst = frames(multi);
    expect(dst.map((f) => f.frame)).toEqual(Array.from({ length: 261 }, (_, i) => i));
    expect(dst.every((f) => f.data.length === 1 + DSD_FRAME_BYTES(6) && f.data[0] === 0)).toBe(true);
  });

  it('starts each track in the sector its track list names', () => {
    for (const area of disc.areas) {
      for (const track of area.tracks) expect(frameTimes(sector(track.startSector), area.frameFormat === 0)).toContain(track.startFrame);
    }
  });

  it('points each access list entry at the sector where its frame starts', () => {
    const list = multi.accessList!;
    expect(list.length).toBe(Math.ceil(261 / ACCESS_INTERVAL));
    list.forEach((s, i) => {
      expect(s).toBeGreaterThanOrEqual(multi.soundStart);
      expect(frameTimes(sector(s), true)).toContain(i * ACCESS_INTERVAL);
    });
  });

  it('is one playlist from track 1 to the end of track 3, with a mark at each track', () => {
    const { playlists, summaries } = sacdPlaylists(disc);
    expect(summaries.map((s) => [s.id, s.name, s.chapterNames, s.audioNames])).toEqual([
      ['A01', 'Starfall Wanderer', ['Lantern Road I', 'Lantern Road II', 'Lantern Road III'], ['Stereo', '5.1 surround']],
    ]);
    expect(summaries[0].durationUs).toBe(Math.round(((201 + 60 - 16) / 75) * 1e6));
    const marks = playlists.get('A01')!.marks.map((m) => m.time);
    expect(marks).toEqual([0, 1.2, (201 - 16) / 75].map((s) => Math.round(s * 45_000)));
  });
});
