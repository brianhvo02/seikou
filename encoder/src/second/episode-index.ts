// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Where an AniList episode sits on the discs whose episode info is saved: every playlist group titled with that
 * entry and number, found by reading the files under `<data>/chapters/<disc key>/`.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDiscKey } from '@seikou/nas/disc-key';
import { aniListIdOf, episodeGroupsOf, EpisodeInfoStore, MAX_GROUP_CHAPTER } from '../plan/episode-info';
import type { EpisodeSpec } from '../plan/episodes';

/** One place an episode was found: the disc and playlist, the episode's chapters, and how many episodes the playlist titles. */
export interface EpisodeLocation {
  readonly discKey: string;
  readonly playlistId: string;
  readonly spec: EpisodeSpec;
  /** Groups of the playlist that are episodes with a title (extras left out): a play-all playlist has more than a single-episode one. */
  readonly titledEpisodes: number;
}

/** The names in `dir`, or none when it is not there. */
async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Every non-extra group, on a disc other than `excludeDiscKey`, whose first chapter's title is AniList entry
 * `anilistId` with number `episode`. `chapterCount` is asked only for a playlist whose info has no saved groups (null
 * skips it). Only `NNNNN.json` files count, so a disc's label file and anything else in the folder is passed over; a
 * file that can't be read is skipped.
 */
export async function findEpisodeLocations(o: {
  dataDir: string;
  anilistId: number;
  episode: number;
  excludeDiscKey: string;
  chapterCount(discKey: string, playlistId: string): Promise<number | null>;
}): Promise<EpisodeLocation[]> {
  const store = new EpisodeInfoStore(o.dataDir);
  const found: EpisodeLocation[] = [];
  for (const discKey of (await names(join(o.dataDir, 'chapters'))).sort()) {
    if (discKey === o.excludeDiscKey || !parseDiscKey(discKey)) continue;
    for (const file of (await names(join(o.dataDir, 'chapters', discKey))).sort()) {
      const playlistId = /^(\d{5})\.json$/.exec(file)?.[1];
      if (playlistId === undefined) continue;
      try {
        const info = await store.read(discKey, playlistId);
        if (info === null) continue;
        const count = info.groups === undefined ? await o.chapterCount(discKey, playlistId) : MAX_GROUP_CHAPTER;
        if (count === null) continue;
        const episodes = episodeGroupsOf(info, count).filter((g) => info.extras?.[String(g.from)] === undefined && info.titles[String(g.from)] !== undefined);
        const titledEpisodes = episodes.length;
        for (const spec of episodes) {
          const t = info.titles[String(spec.from)];
          if (aniListIdOf(t) === o.anilistId && t?.episode === o.episode) found.push({ discKey, playlistId, spec, titledEpisodes });
        }
      } catch {
        // A file that is not valid or a playlist that can't be read leaves that playlist out of the index.
      }
    }
  }
  return found;
}
