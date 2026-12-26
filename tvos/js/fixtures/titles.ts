// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, DiscRef, DiscSlot, EditionSummary, EpisodeRef, SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';

// Made-up titles for tests.

/** A 32-digit art id, different for each `n`. */
export const artId = (n: number): string => n.toString(16).padStart(32, '0');

/** A two-season series, Starfall Wanderer, with what `over` replaces. */
export function titleSummary(over: Partial<TitleSummary> = {}): TitleSummary {
  return {
    id: 'anilist:1',
    kind: 'series',
    names: { english: 'Starfall Wanderer', romaji: 'Hoshifuru Tabibito', native: '星降る旅人', synonyms: [], display: null },
    poster: artId(1),
    year: 2021,
    seasons: 2,
    discs: 6,
    addedAt: 1_700_000_000_000,
    own: false,
    dynamicRange: null,
    languages: { audio: ['jpn'], subtitles: ['eng'] },
    ...over,
  };
}

/** A title named `name` (with `native` as its own name), with id `id` and what `over` replaces. */
export function namedTitle(id: string, name: string, native: string | null = null, over: Partial<TitleSummary> = {}): TitleSummary {
  return titleSummary({ id, names: { english: name, romaji: null, native, synonyms: [], display: null }, ...over });
}

/** The detail of `title` with no seasons or discs, with what `over` replaces. */
export function titleDetail(over: Partial<TitleDetail> = {}): TitleDetail {
  const title = over.title ?? titleSummary();
  return { title, banner: null, seasons: [], related: [], extras: [], seriesId: title.id, splitFrom: null, joinedWith: null, ...over };
}

/** A place 11 minutes from the end of episode 5 of Starfall Wanderer's second season, with what `over` replaces. */
export function continueItem(over: Partial<ContinueItem> = {}): ContinueItem {
  return {
    kind: 'resume',
    discKey: 'f.lantern',
    discId: 'disc-1',
    playlistId: '00001',
    timeUs: 780_000_000,
    durationUs: 1_440_000_000,
    titleId: 'anilist:1',
    titleName: 'Starfall Wanderer',
    poster: artId(1),
    seasonId: 'anilist:1#season',
    seasonNumber: 2,
    seasonPart: null,
    episode: 5,
    kindOfTitle: 'series',
    updatedAt: 1_800_000_000_000,
    deviceName: 'Bedroom TV',
    settings: null,
    ...over,
  };
}

/** A Blu-ray copy with disc id `discId`, with what `over` replaces. */
export function discRef(discId: string, over: Partial<DiscRef> = {}): DiscRef {
  return { discId, root: 'media', folder: `Starfall Wanderer/${discId}`, displayName: null, ...over };
}

/** Disc `number` of a season, one Blu-ray copy named `discId`, with what `over` replaces. */
export function discSlot(number: number, discId: string, over: Partial<DiscSlot> = {}): DiscSlot {
  return { number, label: `Disc ${number}`, copies: [discRef(discId)], rereadReason: null, episodes: null, ...over };
}

/** Episode `number`, the whole of playlist `playlistId` on `discId`, with what `over` replaces. */
export function episodeRef(number: number, discId: string, playlistId: string, over: Partial<EpisodeRef> = {}): EpisodeRef {
  return { number, name: `Signal ${number}`, runtimeMin: 24, discId, playlistId, ...over };
}

/** Season `number` with id `id`, no discs and no known episodes, with what `over` replaces. */
export function seasonDetail(id: string, number: number, over: Partial<SeasonDetail> = {}): SeasonDetail {
  return {
    id, label: `Season ${number}`, number, seasonNumber: number, part: null, joins: null, prequelId: null, seriesId: 'anilist:1',
    discs: [], episodes: null, extras: [], editions: [], ...over,
  };
}

/** An edition with key `key`, with what `over` replaces. */
export function editionSummary(key: string, over: Partial<EditionSummary> = {}): EditionSummary {
  return {
    key, label: key, region: null, publisher: null, catalogueNumbers: [], languages: { audio: ['jpn'], subtitles: ['eng'] },
    discCount: 1, preferred: false, shown: false, ...over,
  };
}

const MADE_UP = ['Starfall Wanderer', 'Lantern Road', 'The Glass Orchard', 'Signal Fires', 'Salt Road'] as const;

/** `n` series with their own ids, names and posters. */
export function manyTitles(n: number): TitleSummary[] {
  return Array.from({ length: n }, (_, i) =>
    namedTitle(`anilist:${100000 + i}`, `${MADE_UP[i % MADE_UP.length]} ${i}`, `星降る旅人 ${i}`, {
      poster: artId(i + 1),
      languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] },
      dynamicRange: i % 7 === 0 ? 'hdr10' : null,
    }),
  );
}
