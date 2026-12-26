// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, DiscSlot, EpisodeRef, PlaylistProgress, TitleDetail } from '@seikou/nas/nas-api';
import { episodePart, episodePlace } from './resume-model';

/** What a title's main button plays. */

/** The main button: what it opens and the words on it. */
export type MainAction =
  | { readonly kind: 'resume'; readonly seasonId: string; readonly episode: number; readonly label: string }
  | { readonly kind: 'play'; readonly seasonId: string; readonly episode: number; readonly label: string }
  | { readonly kind: 'disc'; readonly seasonId: string; readonly disc: number; readonly label: string }
  | { readonly kind: 'film'; readonly label: 'Play' | 'Resume' };

/** Watched to the end: its playlist's place is finished or, for one part of a play-all, is past that part. */
export function watched(e: EpisodeRef, progress: Record<string, Record<string, PlaylistProgress>> | null): boolean {
  const place = episodePlace(progress, e.discId, e.playlistId);
  if (!place) return false;
  const part = episodePart(e);
  return place.finished || (part !== undefined && place.timeUs >= part.endS * 1e6);
}

/** The words on a button that plays a disc: its number, or the label it is listed under when it has none. */
export function playDiscLabel(disc: Pick<DiscSlot, 'number' | 'label'>): string {
  return disc.number === null ? `Play ${disc.label}` : `Play disc ${disc.number}`;
}

/**
 * The episode of the title's newest Continue watching item that names one, whichever season it is in; else the season
 * shown: its first episode not watched to the end (the first again when all are), or its first disc when its episodes
 * aren't known. A movie is its film. Null when there is nothing to play.
 */
export function mainAction(o: {
  readonly detail: TitleDetail;
  /** The season shown. */
  readonly seasonId: string;
  /** The NAS's Continue watching list; null until known. */
  readonly continueItems: readonly ContinueItem[] | null;
  /** This title's places by disc id and playlist id; null until known. */
  readonly progress: Record<string, Record<string, PlaylistProgress>> | null;
}): MainAction | null {
  const { detail } = o;
  const items = o.continueItems?.filter((i) => i.titleId === detail.title.id) ?? [];
  if (detail.title.kind === 'movie') {
    if (items[0]?.kind === 'resume') return { kind: 'film', label: 'Resume' };
    return detail.seasons.some((s) => s.discs.length > 0) ? { kind: 'film', label: 'Play' } : null;
  }
  // the list is newest first and holds the unfinished places of every kind, up to the NAS's limit, so an extra's card can
  // lie ahead of the episode's, and an old place can be missing
  for (const { kind, seasonId, episode } of items) {
    if (episode === null || seasonId === null || !detail.seasons.some((x) => x.id === seasonId)) continue;
    return kind === 'resume'
      ? { kind: 'resume', seasonId, episode, label: `Resume episode ${episode}` }
      : { kind: 'play', seasonId, episode, label: `Play episode ${episode}` };
  }
  const season = detail.seasons.find((s) => s.id === o.seasonId);
  if (!season) return null;
  const next = season.episodes?.find((e) => !watched(e, o.progress)) ?? season.episodes?.[0];
  if (next) return { kind: 'play', seasonId: season.id, episode: next.number, label: `Play episode ${next.number}` };
  const disc = season.discs[0];
  if (!disc) return null;
  return { kind: 'disc', seasonId: season.id, disc: disc.number ?? 1, label: playDiscLabel(disc) };
}
