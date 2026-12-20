// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FansubChosenItem, FansubChosenReason, FansubChosenRun } from '@seikou/nas/nas-api';
import { MAX_PICK_OFFSET_MS } from '@seikou/nas/nas-api';
import { episodeOfFile, seasonEpisode } from '@seikou/fansubs/episode-files';
import { releaseLanguage } from './release-model';
import type { ToshoFile } from './tosho-search-model';

/**
 * The owner's Anime Tosho form, pure: a release's files as rows with the episode each goes to and the tracks ticked,
 * what stops the rows being sent, and how a file's outcome reads.
 */

/** One file of the release: the episode it goes to (null: skipped) and the tracks of it to get. */
export interface ChooseRow {
  readonly file: ToshoFile;
  readonly episode: number | null;
  readonly ticked: ReadonlySet<number>;
}

/**
 * The rows a release opens with. A season's files go to the episode their name gives (a running number mapped onto
 * the season, `before` being the episodes of the seasons ahead of it), the first file of each episode only; with
 * `season` null (a film) the first file is the film. English tracks and those in `languages` (the NAS's fansub
 * languages) are ticked.
 */
export function chooseRows(files: readonly ToshoFile[], season: { readonly count: number; readonly before: number } | null, languages: readonly string[]): ChooseRow[] {
  const wanted = new Set(['en', ...languages.map(releaseLanguage)]);
  const taken = new Set<number>();
  return files.map((file, i) => {
    const named = season === null ? (i === 0 ? 1 : null) : file.episode === null ? episodeOfName(file.name, season) : seasonEpisode(file.episode, season);
    const episode = named !== null && !taken.has(named) ? named : null;
    if (episode !== null) taken.add(episode);
    return { file, episode, ticked: new Set(file.tracks.filter((t) => wanted.has(releaseLanguage(t.language))).map((t) => t.track)) };
  });
}

function episodeOfName(name: string, season: { readonly count: number; readonly before: number }): number | null {
  const n = episodeOfFile(name);
  return n === null ? null : seasonEpisode(n, season);
}

/** The rows that would be sent: given an episode, with a track ticked. */
export const sentRows = (rows: readonly ChooseRow[]): ChooseRow[] => rows.filter((r) => r.episode !== null && r.ticked.size > 0);

/** What stops the rows being sent, in the owner's words, or null when they can go. */
export function chooseProblem(rows: readonly ChooseRow[]): string | null {
  const sent = sentRows(rows);
  if (sent.length === 0) return 'Give a file an episode and tick a track.';
  const seen = new Set<number>();
  for (const r of sent) {
    if (seen.has(r.episode!)) return `Two files are set to episode ${r.episode}. Give each its own, or skip one.`;
    seen.add(r.episode!);
  }
  return null;
}

/** The request's items for the rows that would be sent. */
export function chooseItems(rows: readonly ChooseRow[], seasonId: string): FansubChosenItem[] {
  return sentRows(rows).map((r) => ({ fileId: r.file.id, tracks: [...r.ticked].sort((a, b) => a - b), seasonId, episode: r.episode! }));
}

/** The seconds typed to move a track by as whole milliseconds, within the NAS's bound; 0 for nothing readable. */
export function moveMs(typed: string): number {
  const s = Number(typed);
  if (typed.trim() === '' || !Number.isFinite(s)) return 0;
  return Math.max(-MAX_PICK_OFFSET_MS, Math.min(MAX_PICK_OFFSET_MS, Math.round(s * 1000)));
}

const REASONS: Record<FansubChosenReason, string> = {
  'release-upload': 'This episode has subtitles you uploaded from a release; delete those first.',
  'no-tracks': "Anime Tosho didn't have these tracks.",
  'too-large': "The tracks are too large, or the NAS's fansub space is full.",
  'service-unavailable': "Anime Tosho couldn't be reached; try again later.",
  'no-disc': "The episode's disc couldn't be read.",
  failed: "Couldn't get this file's subtitles.",
};

/** How one file of a run reads: "Waiting", "Getting…", "Added", or why it failed. */
export function chosenLine(item: FansubChosenRun['items'][number]): string {
  if (item.state === 'waiting') return 'Waiting';
  if (item.state === 'working') return 'Getting…';
  if (item.state === 'attached') return 'Added';
  return REASONS[item.reason ?? 'failed'];
}
