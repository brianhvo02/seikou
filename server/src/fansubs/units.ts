/** What a title's SeaDex entries cover on the owner's discs: its AniList seasons and its movie. Pure; original code. */
import type { Catalogue } from '@seikou/titles/catalogue';

/** One episode of a unit: a season's episode, or a movie's one. */
export interface UnitEpisode {
  readonly number: number;
  readonly discId: string;
  readonly playlistId: string;
  /** For an episode that is one part of its playlist (a play-all): the part, in playlist seconds. */
  readonly startS?: number;
  readonly endS?: number;
}

/** What one SeaDex entry covers: an AniList season of a series, or a movie. */
export interface Unit {
  readonly seasonId: string;
  /** The raw series the season is a place of (the title's `seriesId` for a movie), which an attachment stores. */
  readonly seriesId: string;
  readonly alId: number;
  /** Null for a movie. */
  readonly season: { readonly count: number; readonly before: number } | null;
  readonly episodes: readonly UnitEpisode[];
}

/**
 * A title's units: each AniList season with episodes (`before` counts the episodes of the seasons ahead of it in the
 * same raw series, for absolute numbers, so a title joined from two series counts each from its own start), and a
 * movie's first disc copy, its playlist left empty for the caller to find. A joined-in title's id answers the joined
 * title's units, as `detail` does. Pass the shared catalogue, built with no viewer's pick: a season of several
 * editions then holds its preferred edition's discs and episodes, which are what fansubs are lined up against.
 */
export function titleUnits(catalogue: Catalogue, titleId: string): Unit[] {
  const detail = catalogue.detail(titleId);
  if (!detail) return [];
  const out: Unit[] = [];
  let before = 0;
  let series: string | null = null;
  for (const s of detail.seasons) {
    const m = /^anilist:(\d+)#season$/.exec(s.id);
    if (!m) continue;
    if (s.seriesId !== series) {
      series = s.seriesId;
      before = 0;
    }
    const count = Math.max(0, ...(s.episodes ?? []).map((e) => e.number));
    if (s.episodes?.length) {
      out.push({
        seasonId: s.id, seriesId: s.seriesId, alId: Number(m[1]), season: { count, before },
        episodes: s.episodes.map(({ number, discId, playlistId, startS, endS }) => ({ number, discId, playlistId, ...(startS !== undefined && endS !== undefined ? { startS, endS } : {}) })),
      });
    }
    before += count;
  }
  const own = detail.title.id;
  const movie = /^anilist:(\d+)$/.exec(own);
  if (movie && detail.title.kind === 'movie') {
    const discs = detail.seasons.find((s) => s.id === `${own}#discs`)?.discs ?? [];
    const discId = discs[0]?.copies[0]?.discId;
    if (discId !== undefined) out.push({ seasonId: `${own}#discs`, seriesId: detail.seriesId, alId: Number(movie[1]), season: null, episodes: [{ number: 1, discId, playlistId: '' }] });
  }
  return out;
}
