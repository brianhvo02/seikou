// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Fills in what an older NAS leaves out of its answers, so the screens read one shape whatever the NAS runs. The site
 * deploys before the NAS, and self-hosters run older images, so a field added to the wire is missing for a while.
 */
import type { ContinueItem, DiscSlot, EncodeShow, RereadingItem, Rereadings, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';

/** A season as a NAS from before season parts, joins or editions sends it: no label season, part, link, raw series or editions. */
type OldSeason = Omit<SeasonDetail, 'seasonNumber' | 'part' | 'joins' | 'prequelId' | 'seriesId' | 'editions'> & Partial<Pick<SeasonDetail, 'seasonNumber' | 'part' | 'joins' | 'prequelId' | 'seriesId' | 'editions'>>;

/** A disc slot with its re-reading mark and episode range present: an older NAS re-reads nothing and sends no range. */
function slot(d: DiscSlot): DiscSlot {
  const old = d as Partial<DiscSlot>;
  return { ...d, rereadReason: old.rereadReason ?? null, episodes: old.episodes ?? null };
}

/** The slots of a list the NAS sent, filled in; anything that isn't a list is passed on as it came. */
function slots(list: unknown): readonly DiscSlot[] {
  return Array.isArray(list) ? (list as DiscSlot[]).map(slot) : (list as readonly DiscSlot[]);
}

/**
 * A season with its label filled in: an older NAS labels by place, so the season number is the place, with no part;
 * it joins no series, so the season's raw series is the title's; and it knows one edition, so it lists none.
 */
function season(s: OldSeason, seriesId: string): SeasonDetail {
  return {
    ...s, seasonNumber: s.seasonNumber === undefined ? s.number : s.seasonNumber, part: s.part ?? null, joins: s.joins ?? null, prequelId: s.prequelId ?? null,
    seriesId: s.seriesId ?? seriesId, discs: slots(s.discs), extras: slots(s.extras), editions: Array.isArray(s.editions) ? s.editions : [],
  };
}

/**
 * A title as the NAS answered it, with every season's `seasonNumber`, `part`, `joins`, `prequelId`, `seriesId` and
 * `editions` (empty from an older NAS) present, every disc slot's `rereadReason` and `episodes` (null from an older
 * NAS), and the title's `seriesId` (its own id from an older NAS, which never splits a series), `splitFrom` and
 * `joinedWith` (null).
 */
export function titleDetailFromWire(raw: TitleDetail): TitleDetail {
  const seasons = (raw as { seasons?: unknown }).seasons;
  const old = raw as Partial<TitleDetail>;
  const seriesId = old.seriesId ?? raw.title?.id;
  const filled: TitleDetail = { ...raw, seriesId, splitFrom: old.splitFrom ?? null, joinedWith: old.joinedWith ?? null, ...(Array.isArray(raw.extras) ? { extras: slots(raw.extras) } : {}) };
  return Array.isArray(seasons) ? { ...filled, seasons: (seasons as OldSeason[]).map((s) => season(s, seriesId)) } : filled;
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

/**
 * The re-readings as the NAS answered them, with every item's `disc` and `suggestedSeason` present (null from a NAS
 * that doesn't send them).
 */
export function rereadingsFromWire(raw: Rereadings): Rereadings {
  const item = (r: RereadingItem): RereadingItem => {
    const old = r as Partial<RereadingItem>;
    return { ...r, disc: old.disc ?? null, suggestedSeason: old.suggestedSeason ?? null };
  };
  return { automatic: (raw.automatic ?? []).map(item), suggested: (raw.suggested ?? []).map(item) };
}
