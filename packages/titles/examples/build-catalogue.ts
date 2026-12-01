// SPDX-License-Identifier: LGPL-3.0-or-later
// Build the library from a match and its metadata: no network, no disk, the same answer every time.
import { buildCatalogue, type DiscEvidence, type DiscMatch, type Entry } from '@seikou/titles';

export default async function example(): Promise<void> {
  const show: Entry = {
    source: 'anilist', id: 'anilist:990001', kind: 'series', format: 'TV', names: { english: 'Starfall Wanderer', romaji: null, native: null, synonyms: [] },
    animation: true, year: 2021, episodes: 3, runtimeMin: 24, seasons: [], relations: [], poster: null, banner: null,
  };
  const pl = (id: string, minutes: number, clips: string[]): DiscEvidence['playlists'][number] => ({ id, durationS: minutes * 60, chapters: 6, clips });
  const evidence: DiscEvidence = {
    discId: 'disc-a', path: 'Starfall Wanderer/Disc 1', fingerprint: null, discTitles: [], segments: ['Starfall Wanderer', 'Disc 1'], catalogueNumbers: [],
    playlists: [pl('00001', 24, ['00001']), pl('00002', 24, ['00002']), pl('00003', 24, ['00003']), pl('00004', 72, ['00001', '00002', '00003'])], dynamicRange: null, languages: null,
  };
  const matches: DiscMatch[] = [
    { discId: 'disc-a', status: 'filed', entryId: show.id, season: 1, disc: 1, bonus: false, via: ['folder'] },
    { discId: 'disc-b', status: 'unsorted', reason: 'no-title', suggestions: [] },
  ];

  const catalogue = buildCatalogue({
    matches,
    entries: new Map([[show.id, show]]),
    evidence: [evidence, { ...evidence, discId: 'disc-b', path: 'Mystery/Disc', segments: ['Mystery', 'Disc'], playlists: [] }],
    owner: { choices: new Map(), ownTitles: [], displayNames: new Map(), gate: null, seasonLinks: new Map(), seriesLinks: new Map(), seriesJoins: new Map(), keepAsFiled: new Set(), editions: { moves: new Map(), names: new Map(), merged: new Map(), preferred: new Map() } },
    discdb: { lookup: () => null },
    addedAt: new Map(), firstSeen: () => 0,
    downloadRoots: new Set(),
    music: new Map(),
    folderCovers: new Map(), tmdbSeasons: null, splitLinks: new Set(), joinLinks: new Set(),
  });

  const title = catalogue.titles[0]!;
  const detail = catalogue.detail(title.id);
  console.log(title.names.english, detail?.seasons.map((s) => s.episodes?.length + ' episodes'), 'unsorted:', catalogue.unsorted.length);
  if (catalogue.titles.length !== 1 || detail?.seasons[0]?.episodes?.length !== 3 || catalogue.unsorted.length !== 1) throw new Error('the library is wrong');
  if (catalogue.detail('nobody') !== null) throw new Error('an unknown title has a detail');
  // one set of discs: one edition, so no edition switch, and each disc row says which episodes it holds
  const season = detail?.seasons[0];
  console.log('editions:', season?.editions.length, 'disc 1 holds', season?.discs[0]?.episodes);
  if (season?.editions.length !== 0 || season.discs[0]?.episodes?.last !== 3 || catalogue.editionOf('disc-a') === null || catalogue.editionOf('disc-b') !== null) {
    throw new Error('the editions are wrong');
  }
}
