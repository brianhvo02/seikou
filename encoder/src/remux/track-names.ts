// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The names of tracks in a remux of a disc with a release label: the label in front, and the guesses for what is
 * untouched. The app's Details page shows the same defaults (`encoder/web/src/metadata/metadata-model.ts`), and
 * `encoder/tests/remux/default-names-agree.test.ts` keeps the two in step.
 */
import { detailsLanguageName, languageName } from '../plan/language-name';

/** `name` with the disc's `label` in front: `[USBD] English Dub`. */
export function labelledName(label: string, name: string): string {
  return `[${label}] ${name}`;
}

/** A name in the labelled form: `[<label>] <part>`, the label being 1 to 8 letters or digits. */
const LABELLED = /^\[[A-Za-z0-9]{1,8}\] (.+)$/;

/** The part after the label of a name in the labelled form (`[OLD] English Dub` gives `English Dub`), else null. */
function labelledPart(name: string): string | null {
  return LABELLED.exec(name)?.[1] ?? null;
}

/**
 * The names of the first disc's audio streams without their label, one per stream in order: `Original Audio` for the
 * first; each further stream in the first's language a commentary (`Cast Commentary`, `Staff Commentary`, then
 * `Commentary 3` and on); a stream in any other language `<Language> Audio` (`Audio 2` and on for a further one of
 * that language).
 */
export function firstAudioParts(audio: readonly { language: string }[]): string[] {
  const lead = audio[0]?.language;
  let commentaries = 0;
  const others = new Map<string, number>();
  return audio.map((a, i) => {
    if (i === 0) return 'Original Audio';
    if (a.language === lead) {
      commentaries++;
      return commentaries === 1 ? 'Cast Commentary' : commentaries === 2 ? 'Staff Commentary' : `Commentary ${commentaries}`;
    }
    const n = (others.get(a.language) ?? 0) + 1;
    others.set(a.language, n);
    return `${languageName(a.language)} Audio${n > 1 ? ` ${n}` : ''}`;
  });
}

/** `firstAudioParts` with the disc's `label` in front: `[JPBD] Original Audio`, `[JPBD] Cast Commentary`, `[JPBD] English Audio`. */
export function defaultFirstAudioNames(label: string, audio: readonly { language: string }[]): string[] {
  return firstAudioParts(audio).map((part) => labelledName(label, part));
}

/**
 * The name of the first disc's PG streams without their label, one per stream in order: `Subtitles` for the first of
 * a language, `Subtitles 2` and on for a further one of the same language.
 */
export function firstPgsParts(pgs: readonly { language: string }[]): string[] {
  const seen = new Map<string, number>();
  return pgs.map((t) => {
    const n = (seen.get(t.language) ?? 0) + 1;
    seen.set(t.language, n);
    return n === 1 ? 'Subtitles' : `Subtitles ${n}`;
  });
}

/**
 * The name of the second disc's audio stream `nth` of `language` without its label: `English Dub` for the first
 * English stream, else `<Language> Audio` (`Audio 2` and on).
 */
export function secondAudioPart(language: string, nth: number): string {
  return language === 'eng' && nth === 1 ? 'English Dub' : `${languageName(language)} Audio${nth > 1 ? ` ${nth}` : ''}`;
}

/**
 * The name a second-disc audio stream gets from its saved `name`: the default (`secondAudioPart` under `label`) for an
 * empty name or the default under any other label (the disc relabelled since), else the name as typed.
 */
export function secondAudioName(label: string, name: string, language: string, nth: number): string {
  const part = secondAudioPart(language, nth);
  return name === '' || labelledPart(name) === part ? labelledName(label, part) : name;
}

/** The second disc's PGS names without their label that the encoder gives on its own. */
const SECOND_PGS_PART = /^(Full Subtitles|Signs & Songs|Subtitles( \d+)?)$/;

/**
 * A second-disc PGS stream's saved `name` under the disc's current `label`: a default name under another label (the
 * disc relabelled since: `[OLD] Signs & Songs`) takes `label`, keeping its part, so a swap the owner made stays; any
 * other name as it is.
 */
export function relabelSecondPgsName(label: string, name: string): string {
  const part = labelledPart(name);
  return part !== null && SECOND_PGS_PART.test(part) ? labelledName(label, part) : name;
}

/**
 * Whether a saved `name` is one the encoder wrote on its own and the user never typed: `Video` for video, the
 * language's English name (or nothing) for audio, `<Language> (disc)` for PGS.
 */
export function isOldDefaultName(name: string, language: string, kind: 'video' | 'audio' | 'pgs'): boolean {
  if (kind === 'video') return name === '' || name === 'Video';
  if (kind === 'audio') return name === '' || name === languageName(language);
  return name === `${languageName(language)} (disc)`;
}

/**
 * Whether a saved `name` of a labelled disc's track is untyped: an old default (`isOldDefaultName`), or `part` (the
 * track's default without its label) under any label, as the Details page saves the labelled defaults.
 */
function isUntyped(name: string, language: string, kind: 'video' | 'audio' | 'pgs', part: string): boolean {
  return isOldDefaultName(name, language, kind) || labelledPart(name) === part;
}

/** The first disc's default audio names without their label: `Original Audio`, the commentaries, `<Language> Audio[ n]`. */
const FIRST_AUDIO_PART = /^(Original Audio|Cast Commentary|Staff Commentary|Commentary \d+|.+ Audio( \d+)?)$/;
/** The first disc's default PGS names without their label: `Subtitles`, `Subtitles 2` and on. */
const FIRST_PGS_PART = /^Subtitles( \d+)?$/;

/**
 * The first disc's track names in an encode, or a remux of a disc with no release label: a name in the labelled form
 * whose part is one of the remux's defaults (`[JPBD] Video`, `[JPBD] Original Audio`, `[JPBD] Commentary 3`, `[JPBD]
 * Subtitles 2`) is taken for the default an unlabelled disc's Details page saves (no video name, the audio's language
 * name or nothing, `<Language> (disc)`), so a label never reaches an encode; every other name as it is. A name typed
 * in exactly that form counts as a default too.
 */
export function unlabelFirstDisc<A extends { name: string; language: string }, P extends { name: string; language: string }>(o: {
  videoName: string | null;
  audio: readonly A[];
  pgs: readonly P[];
}): { videoName: string | null; audio: A[]; pgs: P[] } {
  const part = (name: string, pattern: RegExp): boolean => {
    const p = labelledPart(name);
    return p !== null && pattern.test(p);
  };
  return {
    videoName: o.videoName !== null && labelledPart(o.videoName) === 'Video' ? '' : o.videoName,
    audio: o.audio.map((a) => (part(a.name, FIRST_AUDIO_PART) ? { ...a, name: detailsLanguageName(a.language) } : a)),
    pgs: o.pgs.map((t) => (part(t.name, FIRST_PGS_PART) ? { ...t, name: `${languageName(t.language)} (disc)` } : t)),
  };
}

/**
 * Among the second disc's two subtitle streams (their display set counts), the index of the signs-and-songs one: the
 * one with under a quarter of the other's display sets. Null unless there are two counts and one is that small.
 */
export function signsStreamIndex(displaySetCounts: readonly number[]): number | null {
  if (displaySetCounts.length !== 2) return null;
  const [a, b] = displaySetCounts as [number, number];
  if (a * 4 < b) return 0;
  if (b * 4 < a) return 1;
  return null;
}

/**
 * The first disc's track names in a remux of a labelled disc: the video `[<label>] Video`, the audio
 * `defaultFirstAudioNames`'s, and each PGS stream `[<label>] Subtitles` (`Subtitles 2` and on for a further stream of
 * the same language), each only where the saved name is untyped: one the encoder wrote on its own
 * (`isOldDefaultName`; a missing video name counts as one) or the same default under any label. A name the user
 * typed is kept.
 */
export function labelFirstDisc<A extends { name: string; language: string }, P extends { name: string; language: string }>(
  label: string,
  o: { videoName: string | null; videoLanguage: string; audio: readonly A[]; pgs: readonly P[] },
): { videoName: string; audio: A[]; pgs: P[] } {
  const audioParts = firstAudioParts(o.audio);
  const pgsParts = firstPgsParts(o.pgs);
  return {
    videoName: o.videoName === null || isUntyped(o.videoName, o.videoLanguage, 'video', 'Video') ? labelledName(label, 'Video') : o.videoName,
    audio: o.audio.map((a, i) => (isUntyped(a.name, a.language, 'audio', audioParts[i]!) ? { ...a, name: labelledName(label, audioParts[i]!) } : a)),
    pgs: o.pgs.map((t, i) => (isUntyped(t.name, t.language, 'pgs', pgsParts[i]!) ? { ...t, name: labelledName(label, pgsParts[i]!) } : t)),
  };
}
