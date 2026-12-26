// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The words the edition switch and the owner's Editions section show: an edition's languages in plain names, which
 * key a pick sends, and what a refused edition change means. Original code.
 */
import type { EditionSummary, SeasonDetail } from '@seikou/nas/nas-api';
import { languageCode } from '@seikou/nas/offers';
import { NasHttpError } from './nas-client';

/** Plain names of the ISO 639-2 codes discs carry most (both the B and T forms where they differ). */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  jpn: 'Japanese', eng: 'English', fra: 'French', fre: 'French', deu: 'German', ger: 'German', spa: 'Spanish', ita: 'Italian',
  por: 'Portuguese', rus: 'Russian', zho: 'Chinese', chi: 'Chinese', kor: 'Korean', tha: 'Thai', nld: 'Dutch', dut: 'Dutch',
  swe: 'Swedish', nor: 'Norwegian', dan: 'Danish', fin: 'Finnish', pol: 'Polish', ces: 'Czech', cze: 'Czech', hun: 'Hungarian',
  tur: 'Turkish', ara: 'Arabic', heb: 'Hebrew', hin: 'Hindi', ind: 'Indonesian', vie: 'Vietnamese', ell: 'Greek', gre: 'Greek',
  cat: 'Catalan', msa: 'Malay', may: 'Malay', fil: 'Filipino', ukr: 'Ukrainian',
};

/** Codes that name no language (undetermined, none, several). */
export const NO_LANGUAGE = new Set(['', 'und', 'zxx', 'mis', 'mul']);

/** A language code's plain name ("Japanese" for `jpn`), else the code as it came. */
export function languageName(code: string): string {
  return LANGUAGE_NAMES[code.toLowerCase()] ?? code;
}

/** 'English', 'English and French', 'English, French and German'. */
function joined(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** True for a season of two or more editions: the one place the app decides that editions show at all. */
export function hasEditions(season: Pick<SeasonDetail, 'editions'>): boolean {
  return season.editions.length >= 2;
}

/**
 * The language a title was made in, which the other audio languages are dubs of: Japanese for an AniList title (its id
 * `anilist:…`), else the preferred edition's first audio language; null when that is unknown.
 */
export function originalLanguage(titleId: string, editions: readonly EditionSummary[]): string | null {
  if (titleId.startsWith('anilist:')) return 'jpn';
  const preferred = editions.find((e) => e.preferred) ?? editions[0];
  const code = preferred?.languages.audio.find((c) => !NO_LANGUAGE.has(c.toLowerCase()));
  return code === undefined ? null : languageCode(code.toLowerCase());
}

/**
 * An edition's languages as the switch shows them, from the codes over its discs' main playlists, whatever order the
 * discs list them in: audio other than the title's `original` language (`originalLanguage`; null takes the edition's
 * first audio) is a dub, and subtitles in the original language count as none. 'Japanese only' when one language is
 * all it holds, 'English dub, English subs' for the original plus a dub, 'Japanese audio, English subs' for the
 * original with others' subtitles, 'English audio' for audio without the original; '' when no language is known.
 */
export function editionLanguages(languages: EditionSummary['languages'], original: string | null): string {
  // in lower case and folded as the filters fold (`fre` is `fra`), so one language is named once
  const codes = (list: readonly string[]): string[] => [...new Set(list.map((c) => c.toLowerCase()).filter((c) => !NO_LANGUAGE.has(c)).map(languageCode))];
  const audio = codes(languages.audio);
  const orig = (original === null ? undefined : languageCode(original.toLowerCase())) ?? audio[0] ?? null;
  const subs = codes(languages.subtitles).filter((c) => c !== orig);
  const everything = new Set([...audio, ...subs]);
  if (audio.length > 0 && everything.size === 1) return `${languageName(audio[0]!)} only`;
  const parts: string[] = [];
  const dubs = audio.filter((c) => c !== orig);
  if (orig !== null && audio.includes(orig) && dubs.length > 0) parts.push(`${joined(dubs.map(languageName))} ${dubs.length > 1 ? 'dubs' : 'dub'}`);
  else if (audio.length > 0) parts.push(`${joined(audio.map(languageName))} audio`);
  if (subs.length > 0) parts.push(`${joined(subs.map(languageName))} subs`);
  return parts.join(', ');
}

/**
 * The viewer's pick was saved, but the title couldn't be fetched again to show it: the switch says the title didn't
 * reload, not that the edition didn't change.
 */
export class EditionReloadError extends Error {
  constructor(readonly reason: unknown) {
    super(`Your edition is saved, but the title couldn’t reload. ${reason instanceof Error ? reason.message : String(reason)}`);
  }
}

/** The key a viewer's pick sends: null for the preferred edition, so the title follows the owner's choice again. */
export function pickKey(edition: EditionSummary): string | null {
  return edition.preferred ? null : edition.key;
}

/**
 * Why an edition change was refused, in words: a merge into an edition already merged into this one goes in a circle
 * (`into` names that edition, `from` this one); anything else is the error's own message.
 */
export function editionError(err: unknown, merge?: { readonly from: string; readonly into: string }): string {
  if (err instanceof NasHttpError && err.status === 409 && err.code === 'merge-cycle') {
    return merge ? `That merge would go in a circle: ${merge.into} is already merged into ${merge.from}. Undo that merge first.` : 'That merge would go in a circle. Undo the other merge first.';
  }
  return err instanceof Error ? err.message : String(err);
}

/** What the switch says after a pick that failed: a saved pick whose title didn't reload has its own words. */
export function editionPickFailure(err: unknown): string {
  return err instanceof EditionReloadError ? err.message : `The edition couldn’t be changed. ${editionError(err)}`;
}
