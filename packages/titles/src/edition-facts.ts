// SPDX-License-Identifier: LGPL-3.0-or-later
import { languageCode } from '@seikou/nas/offers';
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

/** The country each tag of a folder name stands for. */
const COUNTRY_TAGS: Readonly<Record<string, string>> = {
  JP: 'JP', JPN: 'JP', US: 'US', USA: 'US', UK: 'GB', GER: 'DE', FRA: 'FR', ITA: 'IT', KOR: 'KR', CHN: 'CN', HK: 'HK', TW: 'TW',
};
/** A bracket or paren group of a folder name. */
const GROUP = /[[(（【]([^\][)(）（【】]*)[\])）】]/g;
/** A word set off by dots or underscores, as a scene name sets off its tags (`Name.1998.JPN.1080p`). */
const DOTTED = /(?<=[._])[A-Z]{2,3}(?=[._]|$)/g;

/**
 * The countries the folder names of `segments` are tagged with: a bracket or paren group of country tags alone
 * (`[JP]`, `(USA)`), or a tag set off by dots or underscores. A word among spaces is a word of the title and names none.
 */
function countryTags(segments: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of segments) {
    const seg = raw.normalize('NFKC');
    for (const m of seg.matchAll(GROUP)) {
      const tags = m[1]!.trim().split(/[+\s,/&]+/).filter((t) => t !== '');
      if (tags.length > 0 && tags.every((t) => Object.hasOwn(COUNTRY_TAGS, t))) for (const t of tags) out.add(COUNTRY_TAGS[t]!);
    }
    for (const m of seg.matchAll(DOTTED)) if (Object.hasOwn(COUNTRY_TAGS, m[0])) out.add(COUNTRY_TAGS[m[0]]!);
  }
  return out;
}

/** The languages a North American disc carries: English, with French or Spanish. */
const NORTH_AMERICAN = new Set(['eng', 'fra', 'spa']);
/** The languages a Japanese disc of a foreign film carries. */
const JAPANESE = new Set(['jpn', 'eng']);

/**
 * The country the discs' own languages point to, when they carry few enough to say: `JP` for Japanese subtitles on
 * discs of Japanese and English alone (Japanese audio says nothing: a disc sold abroad keeps it), `US` for English with
 * French or Spanish and no other language; else null. A disc made for many countries at once carries Japanese among a
 * dozen languages and names none. A code that names no language (`und`, `zxx`, `mul`) is passed over.
 */
function countryOfLanguages(evidence: readonly DiscEvidence[]): string | null {
  const named = (codes: readonly string[]): string[] => codes.filter((c) => c !== 'und' && c !== 'zxx' && c !== 'mul');
  const subtitles = new Set(evidence.flatMap((e) => named(e.languages?.subtitles ?? [])));
  const all = new Set([...subtitles, ...evidence.flatMap((e) => named(e.languages?.audio ?? []))]);
  const within = (set: ReadonlySet<string>): boolean => [...all].every((l) => set.has(l));
  if (subtitles.has('jpn') && within(JAPANESE)) return 'JP';
  return all.has('eng') && (all.has('fra') || all.has('spa')) && within(NORTH_AMERICAN) ? 'US' : null;
}

/**
 * The country a release is from, by the first of these that answers: `JP` for a catalogue number with a known Japanese
 * prefix; the one country its folder names are tagged with (`[JP]`, `.USA.`); the country its discs' languages point to
 * (Japanese subtitles beside English at most, or English with French or Spanish alone); `JP` when the discs' only title language is `jpn` and
 * `US` when their title languages are `eng` alone (a guess: many discs made for other countries carry English titles
 * only); else null.
 * @internal
 */
export function regionOf(evidence: readonly DiscEvidence[]): string | null {
  if (evidence.some((e) => e.catalogueNumbers.some(knownPrefix))) return 'JP';
  const tagged = countryTags(evidence.flatMap((e) => e.segments));
  if (tagged.size === 1) return [...tagged][0]!;
  const spoken = countryOfLanguages(evidence);
  if (spoken !== null) return spoken;
  const langs = new Set(evidence.flatMap((e) => e.discTitles.map((t) => t.lang)));
  if (langs.size !== 1) return null;
  const only = [...langs][0];
  return only === 'jpn' ? 'JP' : only === 'eng' ? 'US' : null;
}

/**
 * A language code as the library lists it: in lower case and, for ISO 639-2's twenty bibliographic codes, in the
 * terminology form (`languageCode`), so `fre` on a DVD and `fra` on a Blu-ray are one French.
 * @internal
 */
export function libraryLanguage(code: string): string {
  return languageCode(code.toLowerCase());
}

/**
 * The audio and subtitle language codes of `evidence`, each folded by `libraryLanguage` and listed once, in the order
 * first seen across the discs.
 * @internal
 */
export function languagesOf(evidence: readonly DiscEvidence[]): { audio: string[]; subtitles: string[] } {
  const audio = new Set<string>();
  const subtitles = new Set<string>();
  for (const e of evidence) {
    for (const l of e.languages?.audio ?? []) audio.add(libraryLanguage(l));
    for (const l of e.languages?.subtitles ?? []) subtitles.add(libraryLanguage(l));
  }
  return { audio: [...audio], subtitles: [...subtitles] };
}
