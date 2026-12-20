// SPDX-License-Identifier: LGPL-3.0-or-later
/** What a playing playlist can borrow from another release of its season, and whether the two are lined up. */
import type { OtherReleaseAnswer, OtherReleaseEpisode } from '@seikou/nas/nas-api';
import { json, type Handler } from '../http';
import type { OtherReleaseService } from '../lineups/service';

const ROUTE = /^\/api\/discs\/([^/]+)\/other-release$/;

/** What the route needs: the line-ups, and a disc's link key (null for a disc the library no longer lists). */
export interface OtherReleaseRouteOptions {
  readonly service: Pick<OtherReleaseService, 'pairsFor' | 'state' | 'ask'>;
  readonly discKey: (discId: string) => string | null;
}

/**
 * `GET /api/discs/<id>/other-release?playlist=<five digits>` answers `OtherReleaseAnswer`: each episode the playlist
 * holds that another release of its season holds too, with that side and the line-up's state. A pair still `pending`
 * is asked for, so it runs next. A disc or playlist with no pair, and a playlist id that is not five digits, answer
 * no episodes; an episode whose other disc is gone is left out. Any paired device may call it; never cached.
 */
export function otherReleaseRoutes(o: OtherReleaseRouteOptions): Handler {
  return async (req, url) => {
    const match = ROUTE.exec(url.pathname);
    if (!match || req.method !== 'GET') return null;
    const playlist = url.searchParams.get('playlist') ?? '';
    const episodes: OtherReleaseEpisode[] = [];
    for (const pair of /^\d{5}$/.test(playlist) ? o.service.pairsFor(match[1]!, playlist) : []) {
      const discKey = o.discKey(pair.other.discId);
      if (discKey === null) continue;
      const lineUp = await o.service.state(pair);
      if (lineUp.state === 'pending') o.service.ask(pair);
      episodes.push({
        number: pair.number,
        ...(pair.own.startS !== undefined && pair.own.endS !== undefined ? { startS: pair.own.startS, endS: pair.own.endS } : {}),
        other: { discKey, ...pair.other, label: pair.otherLabel },
        lineUp,
      });
    }
    const answer: OtherReleaseAnswer = { episodes };
    return json(200, answer, { 'Cache-Control': 'no-store' });
  };
}
