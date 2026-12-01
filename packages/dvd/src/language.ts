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
