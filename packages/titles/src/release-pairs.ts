// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * An episode's pair in another edition of its season: the same episode number on the edition that has an audio or
 * subtitle language this one lacks, so its tracks can be borrowed.
 */
import type { EditionSummary, EpisodeRef, ReleasePair, ReleaseSide } from '@seikou/nas/nas-api';
import type { Catalogue, SeasonEdition } from './catalogue';

/** Two episodes whose lengths differ by more than this many seconds are not the same episode: room for logos and a preview. */
const MAX_LENGTH_DIFFERENCE_S = 300;

/**
 * An edition's name on the tracks borrowed from it: its country and medium (`USBD`, `JPDVD`, `USUHD`), or with no
 * country its label in capitals without spaces.
 * @internal
 */
export function releaseLabel(edition: Pick<EditionSummary, 'region' | 'label'>, format: 'bd' | 'uhd' | 'dvd'): string {
  if (edition.region === null) return edition.label.toUpperCase().replace(/\s+/g, '');
  return `${edition.region.toUpperCase()}${format === 'dvd' ? 'DVD' : format === 'uhd' ? 'UHD' : 'BD'}`;
}

function sideOf(e: EpisodeRef): ReleaseSide {
  return { discId: e.discId, playlistId: e.playlistId, ...(e.startS !== undefined && e.endS !== undefined ? { startS: e.startS, endS: e.endS } : {}) };
}

function adds(other: EditionSummary, own: EditionSummary): boolean {
  const lacks = (theirs: readonly string[], ours: readonly string[]): boolean => theirs.some((l) => !ours.includes(l));
  return lacks(other.languages.audio, own.languages.audio) || lacks(other.languages.subtitles, own.languages.subtitles);
}

/** Whether every disc of the edition's part is a Blu-ray: the only discs lined up so far. */
function allBluRay(part: SeasonEdition): boolean {
  return part.discs.every((d) => d.copies.every((c) => c.format === undefined));
}

/**
 * Whether every disc of the part has an HDR picture, which only a UHD Blu-ray has: how an edition is told to be UHD.
 * A UHD with an SDR picture is not told, and is named as a Blu-ray.
 */
function allHdr(part: SeasonEdition): boolean {
  return part.discs.length > 0 && part.discs.every((d) => d.copies.length > 0 && d.copies.every((c) => c.dynamicRange != null));
}

/**
 * Every pair of a title: for each season with two or more editions and each of them as the playing one, the same
 * episode numbers of the one other edition that adds a language (the catalogue's preferred edition first, else the
 * lowest key). An edition whose episodes can't be told, or that holds a disc that is not a Blu-ray, pairs with nothing. `durationS` gives a side's length in
 * seconds, or null when it isn't known. A pair is `refused` as `no-match`, never lined up, when the two editions list
 * different numbers of episodes for the season or the two lengths are more than five minutes apart.
 * @internal
 */
export function releasePairs(
  catalogue: Pick<Catalogue, 'detail' | 'seasonEdition'>,
  titleId: string,
  durationS: (side: ReleaseSide) => number | null,
): { pairs: ReleasePair[]; refused: (ReleasePair & { code: 'no-match' })[] } {
  const pairs: ReleasePair[] = [];
  const refused: (ReleasePair & { code: 'no-match' })[] = [];
  for (const season of catalogue.detail(titleId)?.seasons ?? []) {
    if (season.editions.length < 2) continue;
    const parts = new Map(season.editions.map((ed) => [ed.key, catalogue.seasonEdition(titleId, season.id, ed.key)]));
    for (const own of season.editions) {
      const ownPart = parts.get(own.key);
      if (!ownPart?.episodes || !allBluRay(ownPart)) continue;
      const other = season.editions
        .filter((ed) => ed.key !== own.key && adds(ed, own) && parts.get(ed.key)?.episodes && allBluRay(parts.get(ed.key)!))
        .sort((a, b) => Number(b.preferred) - Number(a.preferred) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0];
      if (!other) continue;
      const otherPart = parts.get(other.key)!;
      const theirs = new Map(otherPart.episodes!.map((e) => [e.number, e]));
      const sameCount = ownPart.episodes.length === otherPart.episodes!.length;
      const otherLabel = releaseLabel(other, allHdr(otherPart) ? 'uhd' : 'bd');
      for (const mine of ownPart.episodes) {
        const match = theirs.get(mine.number);
        if (!match) continue;
        const pair: ReleasePair = {
          titleId, seasonId: season.id, number: mine.number, own: sideOf(mine), other: sideOf(match), ownEdition: own.key, otherEdition: other.key, otherLabel,
        };
        const a = durationS(pair.own);
        const b = durationS(pair.other);
        if (!sameCount || (a !== null && b !== null && Math.abs(a - b) > MAX_LENGTH_DIFFERENCE_S)) refused.push({ ...pair, code: 'no-match' });
        else pairs.push(pair);
      }
    }
  }
  return { pairs, refused };
}
