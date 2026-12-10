// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What the library shows of a disc's or a title's languages: each language once, marked with whether it has audio and
 * subtitles. Codes come as the discs give them (ISO 639-2, either form); they are compared in lower case and in their
 * /B form, so `fra` on one disc and `FRE` on another are one French.
 */
import type { DiscLanguages } from '@seikou/nas/nas-api';
import { ISO_639_1_TO_2B } from '@seikou/engine/disc/player-settings';
import { T_TO_B } from '../disc-preferences';
import { NO_LANGUAGE, languageName } from './edition-model';

/** One language of a disc or title: its /B code, its plain name, and whether it has audio and subtitles there. */
export interface LanguageMark {
  readonly code: string;
  readonly name: string;
  readonly audio: boolean;
  readonly subtitles: boolean;
}

/** A code in lower case and its ISO 639-2/B form, or null for a code that names no language. */
export function normalLanguage(code: string): string | null {
  const lower = code.trim().toLowerCase();
  if (NO_LANGUAGE.has(lower)) return null;
  return T_TO_B[lower] ?? lower;
}

/** Codes normalised, without the ones that name no language, each once, in their first order. */
function distinct(codes: readonly string[]): string[] {
  return [...new Set(codes.map(normalLanguage).filter((c) => c !== null))];
}

/**
 * The marks under a disc copy: audio languages in the disc's order, then the languages with only subtitles, at most
 * `max` of them, and how many more there are. Nothing for unknown languages.
 */
export function discLanguageMarks(languages: DiscLanguages | null | undefined, max = 4): { readonly shown: readonly LanguageMark[]; readonly more: number } {
  if (!languages) return { shown: [], more: 0 };
  const audio = distinct(languages.audio);
  const subtitles = distinct(languages.subtitles);
  const all = [...audio, ...subtitles.filter((c) => !audio.includes(c))];
  const marks = all.map((code) => ({ code, name: languageName(code), audio: audio.includes(code), subtitles: subtitles.includes(code) }));
  return { shown: marks.slice(0, max), more: Math.max(0, marks.length - max) };
}

/** ISO 639-2/B to ISO 639-1, the inverse of the player settings' table. */
const TWO_LETTER: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(ISO_639_1_TO_2B).map(([one, b]) => [b, one]));

/** One chip of a title card: the code it shows (`EN`), its label (`English: audio`) and which kind of track it is. */
export interface LanguageChip {
  readonly code: string;
  readonly label: string;
  readonly kind: 'audio' | 'subtitles';
}

/**
 * A title card's chips: every audio language in order, then every subtitle language in order, each as its two-letter
 * code in capitals (the three-letter code where a language has none). A language with both appears in both. None for
 * unknown languages.
 */
export function languageChips(languages: DiscLanguages | null | undefined): readonly LanguageChip[] {
  if (!languages) return [];
  const chips = (codes: readonly string[], kind: LanguageChip['kind']): LanguageChip[] =>
    distinct(codes).map((code) => ({ code: (TWO_LETTER[code] ?? code).toUpperCase(), label: `${languageName(code)}: ${kind}`, kind }));
  return [...chips(languages.audio, 'audio'), ...chips(languages.subtitles, 'subtitles')];
}
