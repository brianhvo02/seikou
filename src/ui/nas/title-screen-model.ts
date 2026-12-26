// SPDX-License-Identifier: LGPL-3.0-or-later
import type { SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import { NasHttpError } from './nas-client';

/** The title and season screens' rules. */

const seasonIdCache = new WeakMap<TitleDetail, readonly string[]>();

/** A title's seasons' ids, the same array for the same detail (a season screen's memo depends on it). */
export function seasonIdsOf(detail: TitleDetail): readonly string[] {
  let ids = seasonIdCache.get(detail);
  if (!ids) seasonIdCache.set(detail, (ids = detail.seasons.map((s) => s.id)));
  return ids;
}

/** Pseudo-season holding a title's own extras, shown like a season without episodes. */
export function extrasSeason(d: TitleDetail): SeasonDetail {
  return { id: `${d.title.id}#extras`, label: 'Extras', number: null, seasonNumber: null, part: null, joins: null, prequelId: null, seriesId: d.seriesId, discs: d.extras, episodes: null, extras: [], editions: [] };
}

/** A season screen's tabs. */
export type SeasonTab = 'episodes' | 'discs';

/** The tabs a season has, the one it opens on first: the discs alone when its episodes aren't known. */
export function seasonTabs(season: SeasonDetail): readonly SeasonTab[] {
  return season.episodes ? ['episodes', 'discs'] : ['discs'];
}

/** Title routes answer 404 to a guest once the gate is closed. */
export function isGateClosed(err: unknown): boolean {
  return err instanceof NasHttpError && err.status === 404;
}
