// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Builders the catalogue and Up next tests share: entries, disc evidence, owner snapshots, a catalogue build, and the
 * made-up "Lantern Road" series whose nine play-all volumes put Vol.5 in two seasons.
 * @internal
 */
import type { OwnerChoice, OwnTitle } from '@seikou/nas/nas-api';
import type { OfferFilters } from '@seikou/nas/offers';
import { buildCatalogue } from './catalogue';
import type { Catalogue, FolderCover } from './catalogue';
import type { DiscDbHit } from './discdb';
import type { DiscEvidence } from './disc-evidence';
import type { DiscMatch } from './match';
import type { MusicRelease } from './music-sources';
import type { OwnerSnapshot } from './owner-store';
import type { TmdbSeasonIndex } from './season-labels';
import type { Entry, EntryNames } from './sources';

/** @internal A test builder. */
export function entry(id: string, names: Partial<EntryNames>, more: Partial<Entry> = {}): Entry {
  const source = id.startsWith('anilist:') ? 'anilist' : 'tmdb';
  return {
    source,
    id,
    kind: id.startsWith('tmdb-movie:') ? 'movie' : 'series',
    format: source === 'anilist' ? 'TV' : null,
    names: { english: null, romaji: null, native: null, synonyms: [], ...names },
    animation: true,
    year: null,
    episodes: null,
    runtimeMin: null,
    seasons: [],
    relations: [],
    poster: null,
    banner: null,
    ...more,
  };
}

/** @internal A test builder. */
export type Playlist = DiscEvidence['playlists'][number];
/** @internal A test builder. */
export const pl = (id: string, minutes: number, clips: readonly string[]): Playlist => ({ id, durationS: minutes * 60, chapters: 6, clips });

/** @internal A test builder. */
export const id = (path: string): string => `id:${path}`;

/** @internal A test builder. */
export function ev(path: string, more: Partial<DiscEvidence> = {}): DiscEvidence {
  return { discId: id(path), path, fingerprint: null, discTitles: [], segments: path.split('/').slice(1), catalogueNumbers: [], playlists: [], dynamicRange: null, languages: null, ...more };
}

/** @internal A test builder. */
export function owner(choices: Record<string, OwnerChoice> = {}, ownTitles: OwnTitle[] = [], displayNames: Record<string, string> = {}): OwnerSnapshot {
  return { choices: new Map(Object.entries(choices)), ownTitles, displayNames: new Map(Object.entries(displayNames)), gate: null, seasonLinks: new Map(), seriesLinks: new Map(), seriesJoins: new Map(), keepAsFiled: new Set(), editions: { moves: new Map(), names: new Map(), merged: new Map(), preferred: new Map() } };
}

/** @internal A test builder. */
export function build(input: {
  matches: DiscMatch[];
  entries?: Entry[];
  evidence: DiscEvidence[];
  owner?: OwnerSnapshot;
  discdb?: Record<string, DiscDbHit>;
  addedAt?: Record<string, number>;
  downloadRoots?: string[];
  music?: Record<string, MusicRelease | null>;
  folderCovers?: Record<string, FolderCover | null>;
  tmdbSeasons?: TmdbSeasonIndex | null;
  splitLinks?: readonly string[];
  joinLinks?: readonly string[];
  firstSeen?: Record<string, number>;
  editionPick?: (titleId: string) => string | null;
  editionFilters?: (titleId: string) => OfferFilters | null;
  editions?: boolean;
}): Catalogue {
  return buildCatalogue({
    matches: input.matches,
    entries: new Map((input.entries ?? []).map((en) => [en.id, en])),
    evidence: input.evidence,
    owner: input.owner ?? owner(),
    discdb: { lookup: (fp) => input.discdb?.[fp] ?? null },
    addedAt: new Map(Object.entries(input.addedAt ?? {})),
    downloadRoots: new Set(input.downloadRoots ?? []),
    music: new Map(Object.entries(input.music ?? {})),
    folderCovers: new Map(Object.entries(input.folderCovers ?? {})),
    tmdbSeasons: input.tmdbSeasons ?? null,
    splitLinks: new Set(input.splitLinks ?? []),
    joinLinks: new Set(input.joinLinks ?? []),
    firstSeen: (discId) => input.firstSeen?.[discId] ?? input.addedAt?.[discId] ?? 0,
    ...(input.editionPick ? { editionPick: input.editionPick } : {}),
    ...(input.editionFilters ? { editionFilters: input.editionFilters } : {}),
    ...(input.editions !== undefined ? { editions: input.editions } : {}),
  });
}

/** @internal The first season of the made-up Lantern Road. */
export const LR_ONE = 'anilist:990710';
/** @internal Its second season. */
export const LR_TWO = 'anilist:990711';
/** @internal Season 1's entry: 12 episodes. */
export const LR1 = entry(LR_ONE, { english: 'Lantern Road' }, { episodes: 12, runtimeMin: 24, relations: [{ type: 'SEQUEL', id: LR_TWO, format: 'TV', startDate: 20210101 }] });
/** @internal Season 2's entry: 14 episodes. */
export const LR2 = entry(LR_TWO, { english: 'Lantern Road Season 2' }, { episodes: 14, runtimeMin: 24, relations: [{ type: 'PREQUEL', id: LR_ONE, format: 'TV', startDate: 20200101 }] });
/** @internal How many 24-minute parts each Lantern Road volume's one play-all holds. */
export const LR_PARTS = [2, 3, 3, 3, 3, 3, 3, 3, 3];
/** @internal A disc whose one playlist is a play-all of `n` 24-minute parts. */
export const playAll = (vol: number, n: number): Playlist[] => [{
  id: '00001', durationS: n * 24 * 60, chapters: n, clips: Array.from({ length: n }, (_, i) => `${vol}0${i}`), items: Array.from({ length: n }, () => 24 * 60),
}];
/** @internal The nine Lantern Road volumes. */
export const lrVols = (): DiscEvidence[] => LR_PARTS.map((n, i) => ev(`media7/Lantern Road/Lantern Road Vol.${i + 1}`, { fingerprint: `FP-LR${i + 1}`, playlists: playAll(i + 1, n) }));
/** @internal Vol.5's listing: its first part in Season 1, its second and third in Season 2. */
export const LR_SPLIT = [
  { titleId: LR_ONE, season: 1, playlistId: null, episodes: { from: 1, to: 1 } },
  { titleId: LR_ONE, season: 2, playlistId: null, episodes: { from: 2, to: 3 } },
];
/** @internal Owner choices filing volumes 1 to 4 in Season 1 and the rest in Season 2, numbered by volume. */
export const lrByVolume = (vols: readonly DiscEvidence[]): Record<string, OwnerChoice> =>
  Object.fromEntries(vols.map((d, i) => [d.discId, { kind: 'title', titleId: LR_ONE, season: i < 4 ? 1 : 2, disc: null, volume: i + 1 } as OwnerChoice]));
/** @internal The owner's snapshot with Vol.5 listed as `listings` says. */
export const lrListed = (vols: readonly DiscEvidence[], choices: Record<string, OwnerChoice>, listings = LR_SPLIT): OwnerSnapshot =>
  ({ ...owner(choices), discListings: new Map([[vols[4]!.discId, listings]]) });
