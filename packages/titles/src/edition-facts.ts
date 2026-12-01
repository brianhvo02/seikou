// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DiscEvidence } from './disc-evidence';
import { CATALOGUE_PUBLISHERS } from './edition-prefixes';
import { boxFamily } from './match';
import { parseName } from './parse-name';

/** A folder name that holds a range of volumes (`Vol.1-6`, `第1-6巻`, `Box 1~3`). */
const RANGE = /(?:vol(?:ume)?s?\.?|第|box)\s*\d+\s*(?:-|~|～|〜|–)\s*\d+/i;
/** A folder name that ends in a number (`LABEL_2`, `BD 3`). */
const TRAILING_NUMBER = /(?:^|[\s_.-])\d{1,3}$/;

const prefixOf = (catalogueNumber: string): string => {
  const dash = catalogueNumber.indexOf('-');
  return dash < 0 ? catalogueNumber : catalogueNumber.slice(0, dash);
};
const knownPrefix = (catalogueNumber: string): boolean => Object.hasOwn(CATALOGUE_PUBLISHERS, prefixOf(catalogueNumber));

/** Whether a folder or file name numbers a disc or volume of its own. */
function numbered(name: string): boolean {
  const p = parseName(name);
  if (p.volume !== null || p.disc !== null || p.box !== null) return true;
  return TRAILING_NUMBER.test(name.replace(/\.iso$/i, '').normalize('NFKC').trim());
}

/**
 * The release folder a disc belongs to, as a path below its root: the folder above the box, volume or disc folders it
 * sits in (a box family where one parses, else the parent of the deepest numbered folder, or a folder naming a range of
 * volumes), or the disc's own path when nothing above it holds numbered discs, which makes the disc a set of its own.
 * @internal
 */
export function setOf(e: DiscEvidence): string {
  const segs = e.segments;
  const own = segs.join('/');
  if (segs.length === 0) return '';
  const box = boxFamily(e.path, false);
  if (box !== '') {
    const slash = box.indexOf('/');
    return slash < 0 ? segs[0]! : box.slice(slash + 1);
  }
  let k = -1;
  for (let i = segs.length - 1; i >= 0; i--) {
    if (RANGE.test(segs[i]!) || numbered(segs[i]!)) {
      k = i;
      break;
    }
  }
  if (k < 0) return own;
  // a folder naming a range of volumes is the release folder itself, its children the discs
  if (RANGE.test(segs[k]!)) return segs.slice(0, k + 1).join('/');
  while (k > 0 && numbered(segs[k - 1]!) && !RANGE.test(segs[k - 1]!)) k--;
  return k === 0 ? segs[0]! : segs.slice(0, k).join('/');
}

/**
 * The publisher named by the first of `catalogueNumbers` whose prefix is known, or null.
 * @internal
 */
export function publisherOf(catalogueNumbers: readonly string[]): string | null {
  for (const n of catalogueNumbers) {
    const name = knownPrefix(n) ? CATALOGUE_PUBLISHERS[prefixOf(n)] : null;
    if (name) return name;
  }
  return null;
}

/**
 * The country a release is from: `JP` when a catalogue number has a known Japanese prefix or the discs' only title
 * language is `jpn`, `US` when their title languages are `eng` alone, else null.
 * @internal
 */
export function regionOf(evidence: readonly DiscEvidence[]): string | null {
  if (evidence.some((e) => e.catalogueNumbers.some(knownPrefix))) return 'JP';
  const langs = new Set(evidence.flatMap((e) => e.discTitles.map((t) => t.lang)));
  if (langs.size !== 1) return null;
  const only = [...langs][0];
  return only === 'jpn' ? 'JP' : only === 'eng' ? 'US' : null;
}

/**
 * The audio and subtitle language codes of `evidence`, each in the order first seen across the discs.
 * @internal
 */
export function languagesOf(evidence: readonly DiscEvidence[]): { audio: string[]; subtitles: string[] } {
  const audio = new Set<string>();
  const subtitles = new Set<string>();
  for (const e of evidence) {
    for (const l of e.languages?.audio ?? []) audio.add(l);
    for (const l of e.languages?.subtitles ?? []) subtitles.add(l);
  }
  return { audio: [...audio], subtitles: [...subtitles] };
}
