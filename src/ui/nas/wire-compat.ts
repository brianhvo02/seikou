// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Fills in what an older NAS leaves out of its answers, so the screens read one shape whatever the NAS runs. The site
 * deploys before the NAS, and self-hosters run older images, so a field added to the wire is missing for a while.
 */
import type { ContinueItem, EncodeShow, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';

/** A season as a NAS from before season parts sends it: no label season, part or link. */
type OldSeason = Omit<SeasonDetail, 'seasonNumber' | 'part' | 'joins' | 'prequelId'> & Partial<Pick<SeasonDetail, 'seasonNumber' | 'part' | 'joins' | 'prequelId'>>;

/** A season with its label filled in: an older NAS labels by place, so the season number is the place, with no part. */
function season(s: OldSeason): SeasonDetail {
  return { ...s, seasonNumber: s.seasonNumber === undefined ? s.number : s.seasonNumber, part: s.part ?? null, joins: s.joins ?? null, prequelId: s.prequelId ?? null };
}

/**
 * A title as the NAS answered it, with every season's `seasonNumber`, `part`, `joins` and `prequelId` present, and the
 * title's `seriesId` (its own id from an older NAS, which never splits a series) and `splitFrom` (null).
 */
export function titleDetailFromWire(raw: TitleDetail): TitleDetail {
  const seasons = (raw as { seasons?: unknown }).seasons;
  const old = raw as Partial<TitleDetail>;
  const filled: TitleDetail = { ...raw, seriesId: old.seriesId ?? raw.title?.id, splitFrom: old.splitFrom ?? null };
  return Array.isArray(seasons) ? { ...filled, seasons: (seasons as OldSeason[]).map(season) } : filled;
}

/** A Continue watching card as the NAS answered it, with `seasonPart` present (null from an older NAS). */
export function continueItemFromWire(raw: ContinueItem): ContinueItem {
  return { ...raw, seasonPart: (raw as Partial<ContinueItem>).seasonPart ?? null };
}

/** An encodes show as the NAS answered it, with every season row's `label` present (null from an older NAS). */
export function encodeShowFromWire(raw: EncodeShow): EncodeShow {
  const seasons = (raw as { seasons?: unknown }).seasons;
  if (!Array.isArray(seasons)) return raw;
  return { ...raw, seasons: (seasons as EncodeShow['seasons']).map((s) => ({ ...s, label: (s as Partial<typeof s>).label ?? null })) };
}
