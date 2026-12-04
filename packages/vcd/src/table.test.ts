// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { fixtureDiscFiles } from '../../../tests/helpers/fixture-disc';
import { memorySource } from '../../../tests/helpers/vcd-builders';
import { vcdPlaylists } from './model';
import { openVcd } from './open-vcd';
import { VCD_TABLE_PATH, parseVcdTable, vcdTable } from './table';

const text = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

describe('a Video CD\'s track table', async () => {
  const files = fixtureDiscFiles('disc-vcd');
  const full = await openVcd(memorySource(files));
  const table = vcdTable(full);

  it('holds what an open learns of the disc, and nothing that names it', () => {
    const parsed = parseVcdTable(table)!;
    expect(parsed).toEqual({ kind: full.kind, version: full.version, playbackControl: full.playbackControl, info: full.info, tracks: full.tracks, warnings: full.warnings });
    expect(VCD_TABLE_PATH).toBe('VCD/TRACKS.JSON');
  });

  it('opens the image from the cue sheet and the table alone', async () => {
    const source = memorySource(files);
    const disc = await openVcd(source, table);
    expect(source.reads).toBe(1); // the cue sheet
    expect(disc.tracks).toEqual(full.tracks);
    expect(disc.version).toBe('Video CD 1.1');
    expect([...vcdPlaylists(disc).playlists.keys()]).toEqual(['T02', 'T03']);
    const track = disc.tracks[0]!;
    expect((await disc.read(track.number, track.firstSector, 2)).map((s) => s.form)).toEqual([2, 2]);
  });

  it('reads the image itself when the table is not this image\'s', async () => {
    const whole = JSON.parse(new TextDecoder().decode(table)) as { tracks: Record<string, unknown>[] };
    const wrong: [string, unknown][] = [
      ['not JSON', new Uint8Array([1, 2, 3])],
      ['a track the cue sheet has not', { ...whole, tracks: [...whole.tracks, { ...whole.tracks[0], number: 9 }] }],
      ['a track read from another file', { ...whole, tracks: whole.tracks.map((t, i) => (i === 0 ? { ...t, path: 'Other.bin' } : t)) }],
      ['a track longer than its file', { ...whole, tracks: whole.tracks.map((t, i) => (i === 0 ? { ...t, sectors: 9_000_000 } : t)) }],
      ['an entry outside its track', { ...whole, tracks: whole.tracks.map((t, i) => (i === 1 ? { ...t, entries: [{ sector: 0, timeUs: 0 }, { sector: 9_000_000, timeUs: 5 }] } : t)) }],
      ['a field of the wrong kind', { ...whole, tracks: whole.tracks.map((t, i) => (i === 0 ? { ...t, durationUs: 'long' } : t)) }],
      ['no tracks', { ...whole, tracks: [] }],
    ];
    for (const [what, value] of wrong) {
      const source = memorySource(files);
      const disc = await openVcd(source, value instanceof Uint8Array ? value : text(value));
      expect(source.reads, what).toBeGreaterThan(1);
      expect(disc.tracks, what).toEqual(full.tracks);
    }
  });
});
