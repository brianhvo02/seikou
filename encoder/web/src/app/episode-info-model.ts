// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The Episodes page's chapter names and episode titles: one row per episode of the grouping, keyed in the saved
 * episode info by the playlist chapter it starts at, so regrouping keeps what was chosen. Pure.
 */
import { encodeId } from '@seikou/nas/encode-id';
import { sameTitle, titlePart, type EncodeTitle } from '@seikou/nas/encode-title';
import type { EpisodeInfo, EpisodeTitle } from '../api-types';

/** The names the chapter picker offers besides "No name" and a custom one; the backend's `CHAPTER_NAMES`, repeated because the page never imports the backend. */
export const CHAPTER_NAMES = ['Avant', 'Opening', 'Part A', 'Part B', 'Ending', 'Part C', 'Preview'] as const;

/** What an extra's label may be: 1 to 32 letters, digits, underscores or hyphens, starting with a letter or digit; the backend's `EXTRA_LABEL`, repeated because the page never imports the backend. */
export const EXTRA_LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** The label the page offers for the playlist's first extra. */
export const FIRST_EXTRA_LABEL = 'NCOP1';

/** One episode of the grouping with its title and number. */
export interface EpisodeRow {
  /** 1-based position in the episode list. */
  readonly index: number;
  /** The playlist chapter the episode starts at: its key in `EpisodeInfo.titles`. */
  readonly firstChapter: number;
  /** The title and number, or null when none is chosen. */
  readonly title: EpisodeTitle | null;
  /** True for a suggestion the user has not confirmed (from the saved subtitle record's show); false once saved. */
  readonly prefilled: boolean;
  /** The extra's label as typed (empty while none is typed), or null for an episode that is not an extra. */
  readonly extra: string | null;
}

/** What the NAS lists for the disc, as a suggestion for rows with no saved choice. */
export interface NasSuggestion {
  readonly title: EncodeTitle;
  readonly episodes: readonly { readonly number: number; readonly name: string | null }[];
}

/**
 * One row per episode of the grouping: the saved choice for its first chapter, else a prefill: the record's show
 * (numbered from 1), else the NAS's (`nas`: with as many rows as the NAS has episodes each row takes the NAS's number
 * and name in order, otherwise the rows are numbered on from the NAS's first). Nothing is suggested beside a saved choice.
 */
export function episodeRows(
  episodes: readonly { readonly index: number; readonly first: number }[],
  info: EpisodeInfo | null,
  recordShow: { readonly id: number } | null,
  nas: NasSuggestion | null = null,
): EpisodeRow[] {
  const saved = info?.titles ?? {};
  const extras = info?.extras ?? {};
  const anySaved = episodes.some((e) => saved[String(e.first)] !== undefined);
  return episodes.map((e, i): EpisodeRow => {
    const extra = extras[String(e.first)] ?? null;
    const choice = saved[String(e.first)];
    if (choice !== undefined) return { index: e.index, firstChapter: e.first, title: choice, prefilled: false, extra };
    if (!anySaved && recordShow !== null) {
      return { index: e.index, firstChapter: e.first, title: { title: { source: 'anilist', anilistId: recordShow.id }, episode: i + 1, name: null }, prefilled: true, extra };
    }
    if (!anySaved && nas !== null && nas.episodes.length > 0) {
      const exact = nas.episodes.length === episodes.length ? nas.episodes[i] : undefined;
      const title: EpisodeTitle = { title: nas.title, episode: exact?.number ?? nas.episodes[0]!.number + i, name: exact?.name ?? null };
      return { index: e.index, firstChapter: e.first, title, prefilled: true, extra };
    }
    return { index: e.index, firstChapter: e.first, title: null, prefilled: false, extra };
  });
}

/** The AniList entry of a title, or null for a title of another source. */
export function aniListIdOf(t: EpisodeTitle | null): number | null {
  return t !== null && t.title.source === 'anilist' ? t.title.anilistId : null;
}

/** An AniList entry's id as the title it names; a title passes as it is. */
const titleOf = (entry: number | EncodeTitle): EncodeTitle => (typeof entry === 'number' ? { source: 'anilist', anilistId: entry } : entry);

/**
 * Renumbers from `row` on: that row gets `entry` (an AniList id, or any title, with `showName` for one the NAS may not
 * know) and `first`, each later row of the same run the next number, until a row whose title was set by hand to
 * another one. The run is the rows of the title the row had, of the title it gets, and rows with none; every row it
 * sets keeps that title and show name.
 */
export function renumberFrom(rows: readonly EpisodeRow[], row: number, entry: number | EncodeTitle, first: number, showName: string | null = null): EpisodeRow[] {
  const start = rows[row];
  if (start === undefined) return [...rows];
  const title = titleOf(entry);
  const runParts = new Set([titlePart(title), ...(start.title === null ? [] : [titlePart(start.title.title)])]);
  const out = [...rows];
  let number = first;
  for (let i = row; i < rows.length; i++) {
    const r = rows[i]!;
    if (i > row && r.title !== null && !runParts.has(titlePart(r.title.title))) break;
    const same = r.title !== null && sameTitle(r.title.title, title) && r.title.episode === number;
    out[i] = {
      ...r,
      title: { title, episode: number, name: same ? r.title!.name : null, ...(title.source === 'anilist' || showName === null ? {} : { showName }) },
      prefilled: false,
    };
    number += 1;
  }
  return out;
}

/** The number a row given `entry` starts at: one after the row before when that row has the same title, else 1. */
export function firstNumberFor(rows: readonly EpisodeRow[], row: number, entry: number | EncodeTitle): number {
  const before = rows[row - 1]?.title ?? null;
  return before !== null && sameTitle(before.title, titleOf(entry)) ? before.episode + 1 : 1;
}

/** The rows of entry `entryId` with their titles from AniList's (`titles`, keyed by episode number); null where it has none. */
export function withTitles(rows: readonly EpisodeRow[], entryId: number, titles: Readonly<Record<number, string>>): EpisodeRow[] {
  return rows.map((r) => (r.title === null || aniListIdOf(r.title) !== entryId ? r : { ...r, title: { ...r.title, name: titles[r.title.episode] ?? null } }));
}

/** Whether a row is an extra that will be saved as one: marked, with a label the rule takes. A marked row with no such label is not saved as an extra, so it still needs a title. */
export const savedExtra = (r: EpisodeRow): boolean => r.extra !== null && EXTRA_LABEL.test(r.extra);

/** The episode indices saved as extras: the NAS's Encodes library keeps episodes, so a NAS encode cannot hold these. */
export function extraEpisodes(rows: readonly EpisodeRow[]): number[] {
  return rows.filter(savedExtra).map((r) => r.index);
}

/** Whether every episode is saved as an extra: Mark checked files episodes, and extras are not filed, so it needs one that is not. */
export function onlyExtras(rows: readonly EpisodeRow[]): boolean {
  return rows.length > 0 && rows.every(savedExtra);
}

/** Why Mark checked can't run while every episode is an extra; the backend's `/check` answers the same. */
export const ONLY_EXTRAS_LINE = "Mark checked needs at least one episode; extras aren't filed.";

/** What a NAS encode lacks: the episode indices with no title and number. An extra with a label needs none. */
export function missingTitles(rows: readonly EpisodeRow[]): number[] {
  return rows.filter((r) => r.title === null && !savedExtra(r)).map((r) => r.index);
}

/** The episode indices whose entry is only a suggestion: the backend reads saved choices only, so a NAS encode lacks these too. Extras with a label are left out. */
export function suggestedTitles(rows: readonly EpisodeRow[]): number[] {
  return rows.filter((r) => r.title !== null && r.prefilled && !savedExtra(r)).map((r) => r.index);
}

/** The saved episodes that share one title and number (one encode id), in groups of indices; the NAS keeps one file per id. Extras with a label are left out. */
export function sharedTitles(rows: readonly EpisodeRow[]): number[][] {
  const byPair = new Map<string, number[]>();
  for (const r of rows) {
    if (r.title === null || r.prefilled || savedExtra(r)) continue;
    const pair = encodeId(r.title.title, r.title.episode);
    byPair.set(pair, [...(byPair.get(pair) ?? []), r.index]);
  }
  return [...byPair.values()].filter((g) => g.length > 1);
}

/** Episodes named in words: "Episode 2", "Episodes 1 and 2", "Episodes 1, 3 and 4". */
export function episodesPhrase(indices: readonly number[]): string {
  if (indices.length === 1) return `Episode ${indices[0]}`;
  return `Episodes ${indices.slice(0, -1).join(', ')} and ${indices[indices.length - 1]}`;
}

/** A chapter name as the file keeps it: trimmed, or null for none (empty, or the encoder's own `Chapter <n>`). */
function cleanName(name: string): string | null {
  const t = name.trim();
  return t === '' || /^Chapter \d+$/.test(t) ? null : t;
}

/**
 * The info to save: the chapter names trimmed (empty ones left out) and each row's title keyed by its first chapter.
 * `kept` holds earlier choices; those of chapters that start no row now are kept, so a regrouping loses nothing.
 * `groups`, when given, is the episode list the page holds. `extras`, when given, is sent whole (chapters that start no row now included), less the labels `EXTRA_LABEL` refuses.
 */
export function toInfo(
  rows: readonly EpisodeRow[],
  chapterNames: Readonly<Record<string, string>>,
  kept: Readonly<Record<string, EpisodeTitle>> = {},
  extras?: Readonly<Record<string, string>>,
  groups?: string,
): Omit<EpisodeInfo, 'savedAt'> {
  const names: Record<string, string> = {};
  for (const [key, name] of Object.entries(chapterNames)) {
    const clean = cleanName(name);
    if (clean !== null) names[key] = clean;
  }
  const starts = new Set(rows.map((r) => String(r.firstChapter)));
  const titles: Record<string, EpisodeTitle> = {};
  for (const [key, choice] of Object.entries(kept)) if (!starts.has(key)) titles[key] = choice;
  for (const r of rows) if (r.title !== null) titles[String(r.firstChapter)] = r.title;
  const grouped = groups === undefined ? {} : { groups };
  if (extras === undefined) return { chapterNames: names, titles, ...grouped };
  return { chapterNames: names, titles, extras: Object.fromEntries(Object.entries(extras).filter(([, label]) => EXTRA_LABEL.test(label))), ...grouped };
}
