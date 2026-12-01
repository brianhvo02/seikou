// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ArtCache } from '@seikou/titles/art';
import { OwnerStore } from '@seikou/titles/owner-store';
import type { Entry } from '@seikou/titles/sources';
import type { DiscEvidence } from '../titles/evidence';
import { TitleService } from '../titles/service';
import type { SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { Catalogue } from '@seikou/titles/catalogue';
import { titleUnits } from './units';

// Every name here is made up.

const summary: TitleSummary = {
  id: 'anilist:820', kind: 'series', names: { english: 'Willow Gate', romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2016, seasons: 3, discs: 3, addedAt: 0, own: false,
};
const season = (member: number, seriesId: string, number: number, episodes: number): SeasonDetail => ({
  id: `anilist:${member}#season`, label: `Season ${number}`, number, seasonNumber: number, part: null, joins: null, prequelId: null, seriesId, discs: [], extras: [], editions: [],
  episodes: Array.from({ length: episodes }, (_, i) => ({ number: i + 1, name: null, runtimeMin: null, discId: `d${member}`, playlistId: String(i).padStart(5, '0') })),
});
const catalogueOf = (seasons: SeasonDetail[]): Catalogue => {
  const detail: TitleDetail = { title: summary, banner: null, related: [], extras: [], seriesId: 'anilist:820', splitFrom: null, joinedWith: null, seasons };
  return { titles: [summary], detail: (id: string) => (id === 'anilist:820' || id === 'anilist:822' ? detail : null) } as unknown as Catalogue;
};

describe('titleUnits', () => {
  it('counts absolute episodes along one raw series', () => {
    const units = titleUnits(catalogueOf([season(820, 'anilist:820', 1, 12), season(819, 'anilist:820', 2, 10)]), 'anilist:820');
    expect(units.map((u) => [u.seasonId, u.seriesId, u.season])).toEqual([
      ['anilist:820#season', 'anilist:820', { count: 12, before: 0 }],
      ['anilist:819#season', 'anilist:820', { count: 10, before: 12 }],
    ]);
  });

  it('fansub units count per raw series across a join', () => {
    // Willow Gate (two seasons) joined with Willow Gate Season 2 across a film: the later series counts from its own start
    const cat = catalogueOf([season(820, 'anilist:820', 1, 12), season(819, 'anilist:820', 2, 10), season(822, 'anilist:822', 1, 13), season(823, 'anilist:822', 2, 11)]);
    const expected = [
      ['anilist:820#season', 'anilist:820', { count: 12, before: 0 }],
      ['anilist:819#season', 'anilist:820', { count: 10, before: 12 }],
      ['anilist:822#season', 'anilist:822', { count: 13, before: 0 }],
      ['anilist:823#season', 'anilist:822', { count: 11, before: 13 }],
    ];
    expect(titleUnits(cat, 'anilist:820').map((u) => [u.seasonId, u.seriesId, u.season])).toEqual(expected);
    // B's id answers the joined title
    expect(titleUnits(cat, 'anilist:822').map((u) => [u.seasonId, u.seriesId, u.season])).toEqual(expected);
  });
});

describe('titleUnits and editions', () => {
  // Paper Kite: one AniList season of 12 episodes, kept as a US 2-disc set and a Japanese 6-volume set the owner tagged
  const KITE: Entry = {
    source: 'anilist', id: 'anilist:990', kind: 'series', format: 'TV', names: { english: 'Paper Kite', romaji: null, native: null, synonyms: [] }, animation: true,
    year: 2020, episodes: 12, runtimeMin: 24, seasons: [], poster: null, banner: null, relations: [],
  };
  const eps = (n: number): DiscEvidence['playlists'] =>
    Array.from({ length: n }, (_, i) => ({ id: String(i + 1).padStart(5, '0'), durationS: 24 * 60, chapters: 6, clips: [String(i + 1).padStart(5, '0')] }));
  const disc = (path: string, n: number, fp: string): DiscEvidence => ({
    discId: `id:${path}`, path, fingerprint: fp, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [], playlists: eps(n), dynamicRange: null, languages: null,
  });
  const US = [1, 2].map((n) => disc(`media1/Anime/PaperKiteUS/Disc${n}`, 6, `FU${n}`));
  const JP = [1, 2, 3, 4, 5, 6].map((n) => disc(`media2/Anime/PaperKiteJP/Vol${n}`, 2, `FJ${n}`));

  it('fansub units use the preferred edition, whatever a viewer picked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'units-'));
    try {
      const owner = new OwnerStore(dir);
      for (const [discs, key, region] of [[US, 'a-us-set', 'US'], [JP, 'jp-box', 'JP']] as const) {
        discs.forEach((d, i) => owner.setChoice(d.discId, d.fingerprint, { kind: 'title', titleId: 'anilist:990', season: 1, disc: i + 1, edition: { key, region } }));
      }
      const service = new TitleService({
        library: { evidence: () => [...US, ...JP] }, owner, dataDir: dir, anilist: { search: async () => [], entry: async (id) => (id === KITE.id ? KITE : null) },
        tmdb: null, discdb: { lookup: () => null }, musicbrainz: null, discogs: null, folderCover: async () => null, locateRelease: () => null,
        art: new ArtCache(join(dir, 'art'), vi.fn()), now: () => 1_000, setTimer: () => () => {}, tmdbSeasons: () => null,
      });
      await service.runNow();
      // an AniList title prefers the Japanese release, though the US set is first by key
      const jpDiscs = new Set(JP.map((d) => d.discId));
      const units = (): [string, number, boolean][] =>
        titleUnits(service.catalogue(), 'anilist:990').map((u) => [u.seasonId, u.episodes.length, u.episodes.every((e) => jpDiscs.has(e.discId))]);
      expect(units()).toEqual([['anilist:990#season', 12, true]]);
      // a viewer showing the US set changes nothing for the units
      expect(service.titleDetail('anilist:990', { 'anilist:990': 'a-us-set' })!.seasons[0]!.discs).toHaveLength(2);
      expect(units()).toEqual([['anilist:990#season', 12, true]]);
      // the owner's preferred edition is the one the units follow
      owner.setPreferredEdition('anilist:990', 'a-us-set');
      service.rebuild();
      expect(titleUnits(service.catalogue(), 'anilist:990')[0]!.episodes.every((e) => US.some((d) => d.discId === e.discId))).toBe(true);
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
