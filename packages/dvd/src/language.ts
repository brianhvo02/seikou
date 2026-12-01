// SPDX-License-Identifier: LGPL-3.0-or-later
// DVD stream languages (ISO 639-1) in the form Blu-ray stream tables carry them (ISO 639-2). Original code.

/**
 * ISO 639-1 to ISO 639-2, in the bibliographic (/B) forms Blu-ray discs label their streams with ("fre", "ger", "chi"),
 * so a DVD's streams compare with the player's language settings as a Blu-ray's do.
 */
const ISO_639_1_TO_2B: Readonly<Record<string, string>> = {
  ar: 'ara', bg: 'bul', bn: 'ben', ca: 'cat', cs: 'cze', cy: 'wel', da: 'dan', de: 'ger', el: 'gre', en: 'eng',
  es: 'spa', et: 'est', eu: 'baq', fa: 'per', fi: 'fin', fr: 'fre', ga: 'gle', gl: 'glg', he: 'heb', hi: 'hin',
  hr: 'hrv', hu: 'hun', hy: 'arm', id: 'ind', is: 'ice', it: 'ita', ja: 'jpn', ka: 'geo', kk: 'kaz', km: 'khm',
  ko: 'kor', lt: 'lit', lv: 'lav', mk: 'mac', ml: 'mal', mr: 'mar', ms: 'may', mt: 'mlt', my: 'bur', nb: 'nob',
  nl: 'dut', nn: 'nno', no: 'nor', pa: 'pan', pl: 'pol', pt: 'por', ro: 'rum', ru: 'rus', sk: 'slo', sl: 'slv',
  sq: 'alb', sr: 'srp', sv: 'swe', sw: 'swa', ta: 'tam', te: 'tel', th: 'tha', tl: 'tgl', tr: 'tur', uk: 'ukr',
  ur: 'urd', vi: 'vie', zh: 'chi', zu: 'zul',
};

/**
 * A DVD language code (two letters, or null) as a Blu-ray stream table holds it: the ISO 639-2/B code, the two letters
 * themselves when the table lacks them, and an empty string for none.
 * @internal
 */
export function streamLanguage(code: string | null): string {
  if (code === null) return '';
  return ISO_639_1_TO_2B[code] ?? code;
}

/** ISO 639-2 terminology (/T) forms that differ from the bibliographic ones, with their ISO 639-1 codes. */
const ISO_639_2T_TO_1: Readonly<Record<string, string>> = {
  ces: 'cs', cym: 'cy', deu: 'de', ell: 'el', eus: 'eu', fas: 'fa', fra: 'fr', hye: 'hy', isl: 'is', kat: 'ka',
  mkd: 'mk', msa: 'ms', mya: 'my', nld: 'nl', ron: 'ro', slk: 'sk', sqi: 'sq', zho: 'zh',
};

const ISO_639_2B_TO_1: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(ISO_639_1_TO_2B).map(([one, two]) => [two, one]));

/**
 * A player language setting (ISO 639-2, either form, or already two letters) as a DVD's registers hold it: its ISO 639-1
 * code, or undefined when it has none.
 * @internal
 */
export function dvdLanguage(code: string | undefined): string | undefined {
  if (!code) return undefined;
  const c = code.toLowerCase();
  if (/^[a-z]{2}$/.test(c)) return c;
  return ISO_639_2B_TO_1[c] ?? ISO_639_2T_TO_1[c];
}
