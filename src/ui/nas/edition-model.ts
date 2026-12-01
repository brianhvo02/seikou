// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The words the edition switch and the owner's Editions section show: an edition's languages in plain names, which
 * key a pick sends, and what a refused edition change means. Original code.
 */
import type { EditionSummary } from '@seikou/nas/nas-api';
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
const NO_LANGUAGE = new Set(['', 'und', 'zxx', 'mis', 'mul']);

/** A language code's plain name ("Japanese" for `jpn`), else the code as it came. */
export function languageName(code: string): string {
  return LANGUAGE_NAMES[code.toLowerCase()] ?? code;
}

/** 'English', 'English and French', 'English, French and German'. */
function joined(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Plain names, in order and without repeats, of the codes that name a language. */
function names(codes: readonly string[]): string[] {
  return [...new Set(codes.filter((c) => !NO_LANGUAGE.has(c.toLowerCase())).map(languageName))];
}

/**
 * An edition's languages as the switch shows them, from the codes over its discs' main playlists (the first audio
 * language taken as the original): 'Japanese only' when the original is all it holds (subtitles in the original
 * language count as none), 'English dub, English subs' for the original plus a dub, 'Japanese audio, English subs'
 * for one audio language with others' subtitles; '' when no language is known.
 */
export function editionLanguages(languages: EditionSummary['languages']): string {
  const audio = names(languages.audio);
  const subs = names(languages.subtitles).filter((n) => n !== audio[0]);
  if (audio.length === 1 && subs.length === 0) return `${audio[0]} only`;
  const parts: string[] = [];
  if (audio.length === 1) parts.push(`${audio[0]} audio`);
  else if (audio.length > 1) parts.push(`${joined(audio.slice(1))} ${audio.length > 2 ? 'dubs' : 'dub'}`);
  if (subs.length > 0) parts.push(`${joined(subs)} subs`);
  return parts.join(', ');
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
