// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { DiscManifest } from '@seikou/nas/nas-api';
import { openVcd } from '@seikou/vcd/open-vcd';
import { VCD_TABLE_PATH, vcdTable } from '@seikou/vcd/table';
import { fixtureDiscFiles } from '../../../tests/helpers/fixture-disc';
import { memorySource } from '../../../tests/helpers/vcd-builders';
import { bufferPlan, playlistFacts } from './buffer-model';
import { discBadges, discFacts, mainPlaylistId, manifestPlaylistIds, playlistOf, wasmVideoCoding } from './library-model';
import { playlistsOf } from './resume-model';

/** A fixture image's manifest as the NAS serves it: the files by size, the cue sheet and the track table inlined. */
async function vcdManifest(name: 'disc-vcd' | 'disc-svcd', table?: Uint8Array): Promise<DiscManifest> {
  const files = fixtureDiscFiles(name);
  const made = table ?? vcdTable(await openVcd(memorySource(files)));
  const inline: Record<string, string> = { [VCD_TABLE_PATH]: Buffer.from(made).toString('base64') };
  for (const [path, bytes] of files) if (/\.cue$/i.test(path)) inline[path.toUpperCase()] = Buffer.from(bytes).toString('base64');
  const listed = [...files].filter(([path]) => /\.(cue|bin)$/i.test(path)).map(([path, bytes]) => ({ path: path.toUpperCase(), size: bytes.length }));
  return { discId: 'v', name: 'Starfall Wanderer', files: [...listed, { path: VCD_TABLE_PATH, size: made.length }], inline };
}

describe('a NAS Video CD in the pre-flight', () => {
  it('has its tracks as playlists from the manifest alone, the longest the main title', async () => {
    const m = await vcdManifest('disc-vcd');
    expect(manifestPlaylistIds(m)).toEqual(['T02', 'T03']);
    expect(mainPlaylistId(m)).toBe('T03');
    expect(playlistOf(m, 'T03')?.marks.length).toBe(3);
    expect(playlistOf(m, 'T01')).toBeNull();
    expect(playlistsOf(m).map((p) => [p.id, Math.round(p.durationUs! / 1e6)])).toEqual([['T02', 4], ['T03', 6]]);
    // MPEG-1, which the app's own decoder plays; nothing is known of its bit rate or range
    expect(wasmVideoCoding(m)).toBe('mpeg2');
    expect(discFacts(m)).toEqual({ peakMbps: null, uhd: false, dynamicRange: null });
  });

  it('has a Super Video CD\'s tracks too, MPEG-2', async () => {
    const m = await vcdManifest('disc-svcd');
    expect(manifestPlaylistIds(m)).toEqual(['T02']);
    expect(wasmVideoCoding(m)).toBe('mpeg2');
  });

  it('has no playlists when its track table cannot be read', async () => {
    const m = await vcdManifest('disc-vcd', new TextEncoder().encode('{"kind":"vcd"'));
    expect(manifestPlaylistIds(m)).toEqual([]);
    expect(mainPlaylistId(m)).toBeNull();
  });

  it('is never offered buffering first: a track\'s bytes are not counted', async () => {
    const m = await vcdManifest('disc-vcd');
    const facts = playlistFacts(playlistOf(m, 'T03')!.playItems, new Map(m.files.map((f) => [f.path, f.size])));
    expect(facts.durationS).toBeCloseTo(6, 1);
    expect(facts.playlistBytes).toBe(0);
    expect(bufferPlan({ ...facts, connectionMbps: 0.1, quotaBytes: 1e12 })).toEqual({ kind: 'play' });
  });

  it('shows its format beside the disc', () => {
    expect(discBadges({ kind: 'cue', format: 'vcd' }, undefined)).toEqual(['Video CD']);
    expect(discBadges({ kind: 'cue', format: 'svcd' }, undefined)).toEqual(['Super VCD']);
  });
});
