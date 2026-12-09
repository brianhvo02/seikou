// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Which other disc an episode's second source is: the disc, playlist and chapters that hold the same AniList episode
 * on a disc with a different release label, when the episode's own disc has no English audio.
 */
import { DiscLabelStore } from '../plan/disc-label';
import { findEpisodeLocations, type EpisodeLocation } from './episode-index';

/** Where one episode's second source lies: one chapter group of one playlist of another disc. */
export interface SecondSource {
  readonly discKey: string;
  readonly playlistId: string;
  /** The episode's chapters as one closed range, `a-b`. */
  readonly episodeSpec: string;
  /** The other disc's release label. */
  readonly label: string;
}

/**
 * The second-source candidates of each episode, by the episode's index: for a titled, non-extra episode, one source per
 * other labelled disc (labels differing from this disc's) whose playlist holds it and has English audio; a disc with
 * several such playlists gives the one that titles the most episodes (the play-all playlist), the lowest id on a tie. An
 * episode with no candidate has an empty list. Nothing is found when this disc has no label or the first disc already
 * has English audio. A playlist whose chapter count is unknown is left out.
 */
export async function findSecondSources(o: {
  dataDir: string;
  discKey: string;
  episodes: readonly { index: number; anilistId: number | null; episode: number | null; extra: boolean }[];
  firstHasEnglish: boolean;
  hasEnglishAudio(discKey: string, playlistId: string): Promise<boolean>;
  chapterCount(discKey: string, playlistId: string): Promise<number | null>;
}): Promise<Map<number, SecondSource[]>> {
  const out = new Map<number, SecondSource[]>();
  if (o.firstHasEnglish) return out;
  const labels = new DiscLabelStore(o.dataDir);
  const ownLabel = await labels.read(o.discKey);
  if (ownLabel === null) return out;
  const labelOf = new Map<string, string | null>();
  for (const ep of o.episodes) {
    const sources: SecondSource[] = [];
    out.set(ep.index, sources);
    if (ep.extra || ep.anilistId === null || ep.episode === null) continue;
    const found = await findEpisodeLocations({
      dataDir: o.dataDir,
      anilistId: ep.anilistId,
      episode: ep.episode,
      excludeDiscKey: o.discKey,
      chapterCount: o.chapterCount,
    });
    const best = new Map<string, EpisodeLocation>();
    for (const loc of found) {
      if (!labelOf.has(loc.discKey)) labelOf.set(loc.discKey, await labels.read(loc.discKey).catch(() => null));
      const label = labelOf.get(loc.discKey);
      if (label === null || label === undefined || label === ownLabel) continue;
      if (!(await o.hasEnglishAudio(loc.discKey, loc.playlistId))) continue;
      const have = best.get(loc.discKey);
      if (have === undefined || loc.titledEpisodes > have.titledEpisodes) best.set(loc.discKey, loc);
    }
    for (const loc of best.values()) {
      const to = loc.spec.to ?? (await o.chapterCount(loc.discKey, loc.playlistId));
      if (to === null) continue;
      sources.push({ discKey: loc.discKey, playlistId: loc.playlistId, episodeSpec: `${loc.spec.from}-${to}`, label: labelOf.get(loc.discKey) as string });
    }
  }
  return out;
}
