// SPDX-License-Identifier: LGPL-3.0-or-later
import type { EncodeShow, EpisodeRef, TitleDetail } from '@seikou/nas/nas-api';
import type { PlayingAbout } from './nas/playing-route';

/** What the player shows over the picture, with its controls: the series or disc, and under it the episode or disc. */
export interface PlayerTitle {
  readonly title: string;
  /** The episode playing, a film's own name or the disc's name; null when there is nothing to add. */
  readonly line: string | null;
}

/** "Episode 3: Name", or "Episode 3" for an episode with no name, after `season` ("Season 2, …") when one is given. */
function episodeLine(season: string | null, number: number, name: string | null): string {
  const episode = name === null || name.trim() === '' ? `Episode ${number}` : `Episode ${number}: ${name}`;
  return season === null ? episode : `${season}, ${episode}`;
}

/**
 * The episode of `episodes` (one disc's, on one playlist) playing at `timeS`. A playlist that is the episode has one;
 * on a playlist of several (each with its start) it is the last that has begun, so the time past the last one's end
 * still names it. Null for none, and for several with no starts to tell them apart.
 */
function episodeAt(episodes: readonly EpisodeRef[], timeS: number): EpisodeRef | null {
  if (episodes.length === 1) return episodes[0]!;
  if (episodes.length === 0 || episodes.some((e) => e.startS === undefined)) return null;
  const byStart = [...episodes].sort((a, b) => a.startS! - b.startS!);
  return [...byStart].reverse().find((e) => e.startS! <= timeS) ?? byStart[0]!;
}

/**
 * The title over a disc: what its launch knew of it (`about`: its name, and the catalogue title it was opened from)
 * and, once fetched, that title's seasons (`detail`), in which the playing playlist and time find the episode. A disc
 * opened from a folder or a link has only its name; one whose playlist is no episode (a menu, an extra) shows the disc's
 * name under the series, unless it only repeats it. Null when nothing is known.
 */
export function discTitle(about: PlayingAbout | null, detail: TitleDetail | null, at: { readonly playlistId: string | null; readonly timeS: number }): PlayerTitle | null {
  if (about === null) return null;
  const discName = about.discName.trim();
  if (about.title === null) return discName === '' ? null : { title: discName, line: null };
  const title = about.title.name;
  const fallback: PlayerTitle = { title, line: discName === '' || discName === title ? null : discName };
  if (detail === null || at.playlistId === null || about.discId === undefined) return fallback;
  for (const season of detail.seasons) {
    const here = (season.episodes ?? []).filter((e) => e.discId === about.discId && e.playlistId === at.playlistId);
    const episode = episodeAt(here, at.timeS);
    if (episode !== null) return { title, line: episodeLine(detail.seasons.length > 1 && season.number !== null ? season.label : null, episode.number, episode.name) };
  }
  return fallback;
}

/**
 * The title over an encoded episode: its show's name, and under it the episode (after its season, in a show of several
 * seasons) or, for a film or another single entry, that entry's own name when it differs. Null until the show is known,
 * and for an episode the show doesn't hold.
 */
export function encodeTitle(show: EncodeShow | null, encodeId: string): PlayerTitle | null {
  if (show === null) return null;
  for (const row of show.seasons) {
    const episode = row.episodes.find((e) => e.id === encodeId);
    if (episode === undefined) continue;
    if (row.kind !== 'season') return { title: show.name, line: row.name === show.name ? null : row.name };
    const seasons = show.seasons.filter((s) => s.kind === 'season').length;
    const number = row.label?.season ?? row.number;
    return { title: show.name, line: episodeLine(seasons > 1 && number !== null ? `Season ${number}` : null, episode.episode, episode.title) };
  }
  return null;
}

/** A local disc's name: the folder its files came in (the first part every path shares with the first); null for loose files. */
export function localDiscName(entries: ReadonlyArray<readonly [string, unknown]>): string | null {
  const first = entries[0]?.[0];
  if (first === undefined) return null;
  const slash = first.indexOf('/');
  if (slash <= 0) return null;
  const folder = first.slice(0, slash);
  // a disc's own top folders are not its name
  return /^(BDMV|CERTIFICATE|VIDEO_TS|AUDIO_TS|HVDVD_TS|ADV_OBJ|MPEGAV|MPEG2|VCD|SVCD)$/i.test(folder) ? null : folder;
}
