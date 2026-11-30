// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Finding an AniList series' seasons across the titles it shows as. Once a spin-off is split from a series, a season
 * stored under the raw series id (as subtitle attachments are) lives in another display title (`anilist:<n>~split`),
 * and one stored under a display id from before an undo lives back in the series. Original code.
 */
import type { SeasonDetail } from '@seikou/nas/nas-api';
import type { Catalogue } from '@seikou/titles/catalogue';

const SPLIT = '~split';

/**
 * The raw series a title id stands for: a title's `seriesId`, else the id itself (one no title has, or not a series).
 * The id of a series joined into another title stands for that title's `seriesId`, the earlier series': a season's own
 * raw series is its `SeasonDetail.seriesId`.
 */
export function seriesIdOf(catalogue: Pick<Catalogue, 'detail'>, titleId: string): string {
  return catalogue.detail(titleId)?.seriesId ?? titleId;
}

/**
 * Whether an attachment's `titleId` names the same series as `titleId`: the same raw series, or a spin-off's display
 * id that no title has any more (left from before the owner undid the split). Callers also match the attachment's
 * season id, which names the member, so the second case can't reach another series' season.
 */
export function sameSeries(catalogue: Pick<Catalogue, 'detail'>, attachmentTitleId: string, titleId: string): boolean {
  if (attachmentTitleId === titleId || seriesIdOf(catalogue, attachmentTitleId) === seriesIdOf(catalogue, titleId)) return true;
  return attachmentTitleId.endsWith(SPLIT) && catalogue.detail(attachmentTitleId) === null;
}

/**
 * Season `seasonId` of the series `titleId` names, and the title that shows it now: in that title (the joined title,
 * by its own id, for the id of a series joined into it), else in another display title of the same raw series (its
 * `seriesId`), else, for a spin-off's display id no title has any more, in whichever AniList title holds the season.
 * Null when none does.
 */
export function seasonInSeries(
  catalogue: Pick<Catalogue, 'titles' | 'detail'>, titleId: string, seasonId: string,
): { readonly titleId: string; readonly season: SeasonDetail } | null {
  const own = catalogue.detail(titleId);
  const hit = own?.seasons.find((s) => s.id === seasonId);
  if (own && hit) return { titleId: own.title.id, season: hit };
  if (!titleId.startsWith('anilist:')) return null;
  const raw = own?.seriesId ?? (titleId.endsWith(SPLIT) ? null : titleId);
  for (const t of catalogue.titles) {
    // with the series known, only it and the split-off titles can hold its seasons
    if (t.id === titleId || !t.id.startsWith('anilist:') || (raw !== null && t.id !== raw && !t.id.endsWith(SPLIT))) continue;
    const d = catalogue.detail(t.id);
    if (!d || (raw !== null && d.seriesId !== raw)) continue;
    const season = d.seasons.find((s) => s.id === seasonId);
    if (season) return { titleId: t.id, season };
  }
  return null;
}
