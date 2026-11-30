// SPDX-License-Identifier: LGPL-3.0-or-later
import type { TmdbSeason, TmdbSeasonIndex } from './season-labels';

/**
 * Reduces the anime-lists mapping (a JSON array of rows) to AniList id to `[TMDB series, TMDB season]`,
 * keeping only rows that give both. Throws when the input is not an array.
 * @internal
 */
export function compactAnimeLists(raw: unknown): Record<string, [number, number]> {
  if (!Array.isArray(raw)) throw new Error('the mapping list is not an array');
  const out: Record<string, [number, number]> = {};
  for (const row of raw as unknown[]) {
    if (typeof row !== 'object' || row === null) continue;
    const r = row as { anilist_id?: unknown; themoviedb_id?: { tv?: unknown } | null; season?: { tmdb?: unknown } | null };
    const id = r.anilist_id;
    const tvRaw = r.themoviedb_id?.tv;
    const tv = Array.isArray(tvRaw) ? tvRaw[0] : tvRaw;
    const season = r.season?.tmdb;
    if (typeof id !== 'number' || typeof tv !== 'number' || typeof season !== 'number') continue;
    out[String(id)] = [tv, season];
  }
  return out;
}

/**
 * The season index over a compact mapping, keyed by entry id (`anilist:<n>`).
 * @internal
 */
export function tmdbSeasonIndex(compact: Readonly<Record<string, readonly [number, number]>>): TmdbSeasonIndex {
  return {
    get(entryId: string): TmdbSeason | null {
      if (!entryId.startsWith('anilist:')) return null;
      const row = Object.hasOwn(compact, entryId.slice(8)) ? compact[entryId.slice(8)] : undefined;
      return row ? { tv: row[0], season: row[1] } : null;
    },
  };
}
