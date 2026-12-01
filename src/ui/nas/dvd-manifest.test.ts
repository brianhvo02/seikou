import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DiscManifest } from '@seikou/nas/nas-api';
import { playlistFacts } from './buffer-model';
import { discBadges, mainPlaylistId, manifestPlaylistIds, playlistOf, wasmVideoCoding } from './library-model';
import { playlistsOf, resumeOffer } from './resume-model';
import { playlistChoices } from './subtitle-model';

const VIDEO_TS = join(import.meta.dirname, '../../../fixtures/synthetic/disc-dvd/VIDEO_TS');

/** The fixture DVD's manifest as the NAS serves it: every VIDEO_TS file listed, the IFOs and BUPs inlined. */
function dvdManifest(drop: readonly string[] = []): DiscManifest {
  const names = readdirSync(VIDEO_TS).sort();
  const inline: Record<string, string> = {};
  for (const n of names) if (/\.(IFO|BUP)$/.test(n) && !drop.includes(n)) inline[`VIDEO_TS/${n}`] = readFileSync(join(VIDEO_TS, n)).toString('base64');
  return { discId: 'dvd', name: 'Bonus DVD', files: names.map((n) => ({ path: `VIDEO_TS/${n}`, size: readFileSync(join(VIDEO_TS, n)).length })), inline };
}

describe('a NAS DVD in the pre-flight', () => {
  it('has its titles as playlists, the longest the main title, MPEG-2 for the app’s own decoder', () => {
    const m = dvdManifest();
    expect(manifestPlaylistIds(m)).toEqual(['T01', 'T02']);
    expect(mainPlaylistId(m)).toBe('T01');
    expect(playlistOf(m, 'T02')?.marks.length).toBe(1);
    expect(playlistOf(m, 'M-1')).toBeNull();
    expect(wasmVideoCoding(m)).toBe('mpeg2');
  });

  it('reads a damaged IFO from its backup', () => {
    expect(manifestPlaylistIds(dvdManifest(['VTS_01_0.IFO', 'VIDEO_TS.IFO']))).toEqual(['T01', 'T02']);
  });

  it('gives resume its playlists with their lengths, and resumes a place on a title', () => {
    const playlists = playlistsOf(dvdManifest());
    expect(playlists.map((p) => p.id)).toEqual(['T01', 'T02']);
    expect(playlists[0]!.durationUs! / 1e6).toBeCloseTo(7.97, 1);
    const place = {
      discKey: 'f.0', discId: 'dvd', playlistId: 'T01', timeUs: 5_000_000, durationUs: 7_970_000, finished: false, updatedAt: 1, deviceName: 'x',
      mode: 'dvd', title: 1, psrs: new Array(128).fill(0), gprs: null,
      settings: { psr1: 1, psr2: 0, psr3: 1, textFiles: [], textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false },
    } as never;
    expect(resumeOffer({ discKey: 'f.0', places: { T01: place } } as never, null, playlists).kind).toBe('ask');
  });

  it('offers its titles of a minute or more to the subtitle upload form', () => {
    // the fixture's titles are seconds long: only a kept one is offered
    expect(playlistChoices(dvdManifest()).map((c) => c.id)).toEqual([]);
    expect(playlistChoices(dvdManifest(), 'T01').map((c) => [c.id, c.chapters.length])).toEqual([['T01', 3]]);
  });

  it('counts a title’s bytes from its title set’s VOBs', () => {
    const m = dvdManifest();
    const sizes = new Map(m.files.map((f) => [f.path, f.size]));
    const facts = playlistFacts(playlistOf(m, 'T02')!.playItems, sizes);
    expect(facts.playlistBytes).toBe(sizes.get('VIDEO_TS/VTS_02_1.VOB'));
    expect(facts.durationS).toBeCloseTo(2.97, 1);
  });

  it('shows a DVD label beside the disc’s other badges', () => {
    expect(discBadges({ kind: 'iso', format: 'dvd' }, undefined)).toEqual(['ISO', 'DVD']);
    expect(discBadges({ kind: 'folder', format: 'dvd' }, undefined)).toEqual(['DVD']);
    expect(discBadges({ kind: 'folder' }, undefined)).toEqual([]);
  });
});
