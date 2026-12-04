// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DiscManifest } from '@seikou/nas/nas-api';
import { playlistFacts } from './buffer-model';
import { discBadges, discFacts, mainPlaylistId, manifestPlaylistIds, playlistOf, wasmVideoCoding } from './library-model';
import { playlistsOf, resumeOffer } from './resume-model';
import { playlistChoices } from './subtitle-model';

const DISC = join(import.meta.dirname, '../../../fixtures/synthetic/disc-hddvd');

/** The fixture HD DVD's manifest as the NAS serves it: every file listed, the playlist and the time maps inlined. */
function hddvdManifest(playlist?: string): DiscManifest {
  const files = ['ADV_OBJ', 'HVDVD_TS'].flatMap((dir) => readdirSync(join(DISC, dir)).sort().map((n) => ({ path: `${dir}/${n}`, bytes: readFileSync(join(DISC, dir, n)) })));
  const inline: Record<string, string> = {};
  for (const f of files) if (/\.(XPL|MAP)$/.test(f.path)) inline[f.path] = f.bytes.toString('base64');
  if (playlist !== undefined) inline['ADV_OBJ/VPLST000.XPL'] = Buffer.from(playlist).toString('base64');
  return { discId: 'hd', name: 'Starfall Wanderer HD DVD', files: files.map((f) => ({ path: f.path, size: f.bytes.length })), inline };
}

describe('a NAS HD DVD in the pre-flight', () => {
  it('has its titles as playlists, the longest the main title', () => {
    const m = hddvdManifest();
    expect(manifestPlaylistIds(m)).toEqual(['T01', 'T02']);
    expect(mainPlaylistId(m)).toBe('T01');
    expect(playlistOf(m, 'T01')?.marks.length).toBe(3);
    expect(playlistOf(m, 'T02')?.playItems.map((p) => p.clipId)).toEqual(['EXTRA']);
    expect(playlistOf(m, 'FP')).toBeNull();
    // the main title is H.264, which the browser decodes; nothing is known of its bit rate or range
    expect(wasmVideoCoding(m)).toBeNull();
    expect(discFacts(m)).toEqual({ peakMbps: null, uhd: false, dynamicRange: null });
  });

  it('has no playlists when its playlist cannot be read, and none of a Blu-ray’s', () => {
    const m = hddvdManifest('<Playlist');
    expect(manifestPlaylistIds(m)).toEqual([]);
    expect(mainPlaylistId(m)).toBeNull();
    expect(playlistOf(m, 'T01')).toBeNull();
  });

  it('gives resume its playlists with their lengths, and resumes a place on a title', () => {
    const playlists = playlistsOf(hddvdManifest());
    expect(playlists.map((p) => p.id)).toEqual(['T01', 'T02']);
    expect(playlists[0]!.durationUs! / 1e6).toBeCloseTo(8.008, 2);
    const place = {
      discKey: 'f.0', discId: 'hd', playlistId: 'T01', timeUs: 5_000_000, durationUs: 8_008_000, finished: false, updatedAt: 1, deviceName: 'x',
      mode: 'none', title: 1, psrs: new Array(128).fill(0), gprs: null,
      settings: { psr1: 2, psr2: 0, psr3: 1, textFiles: [], textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false },
    } as never;
    expect(resumeOffer({ discKey: 'f.0', places: { T01: place } } as never, null, playlists).kind).toBe('ask');
  });

  it('offers a kept title to the subtitle upload form, with its chapters', () => {
    expect(playlistChoices(hddvdManifest(), 'T01').map((c) => [c.id, c.chapters.length])).toEqual([['T01', 3]]);
  });

  it('counts a title’s bytes from its clips’ stream files', () => {
    const m = hddvdManifest();
    const sizes = new Map(m.files.map((f) => [f.path, f.size]));
    const facts = playlistFacts(playlistOf(m, 'T01')!.playItems, sizes);
    expect(facts.playlistBytes).toBe(sizes.get('HVDVD_TS/FEATURE_1.EVO')! + sizes.get('HVDVD_TS/FEATURE_2.EVO')!);
    expect(facts.durationS).toBeCloseTo(8.008, 2);
  });

  it('shows an HD DVD label beside the disc’s other badges', () => {
    expect(discBadges({ kind: 'iso', format: 'hddvd' }, undefined)).toEqual(['ISO', 'HD DVD']);
    expect(discBadges({ kind: 'folder', format: 'hddvd' }, undefined)).toEqual(['HD DVD']);
  });
});
