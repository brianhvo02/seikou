// SPDX-License-Identifier: LGPL-3.0-or-later
/** The names of tracks in a remux that takes streams from two discs: a disc's label in front, and the guesses for what is untouched. */
import { languageName } from '../plan/audio-streams';

/** `name` with the disc's `label` in front: `[USBD] English Dub`. */
export function labelledName(label: string, name: string): string {
  return `[${label}] ${name}`;
}

/**
 * The names of the first disc's audio streams, one per stream in order: `[<label>] Original Audio` for the first, then
 * `Cast Commentary`, `Staff Commentary`, and `Commentary 3` and on for any further.
 */
export function defaultFirstAudioNames(label: string, audio: readonly { language: string }[]): string[] {
  return audio.map((_, i) => labelledName(label, i === 0 ? 'Original Audio' : i === 1 ? 'Cast Commentary' : i === 2 ? 'Staff Commentary' : `Commentary ${i}`));
}

/**
 * Whether a saved `name` is one the encoder wrote on its own and the user never typed: `Video` for video, the
 * language's English name for audio, `<Language> (disc)` for PGS.
 */
export function isOldDefaultName(name: string, language: string, kind: 'video' | 'audio' | 'pgs'): boolean {
  if (kind === 'video') return name === 'Video';
  if (kind === 'audio') return name === languageName(language);
  return name === `${languageName(language)} (disc)`;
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
 * the same language), each only where the name is one the encoder wrote on its own (`isOldDefaultName`; a missing
 * video name counts as one); a name the user typed is kept.
 */
export function labelFirstDisc<A extends { name: string; language: string }, P extends { name: string; language: string }>(
  label: string,
  o: { videoName: string | null; videoLanguage: string; audio: readonly A[]; pgs: readonly P[] },
): { videoName: string; audio: A[]; pgs: P[] } {
  const audioNames = defaultFirstAudioNames(label, o.audio);
  const seen = new Map<string, number>();
  const pgs = o.pgs.map((t) => {
    const n = (seen.get(t.language) ?? 0) + 1;
    seen.set(t.language, n);
    return isOldDefaultName(t.name, t.language, 'pgs') ? { ...t, name: labelledName(label, n === 1 ? 'Subtitles' : `Subtitles ${n}`) } : t;
  });
  return {
    videoName: o.videoName === null || o.videoName === '' || isOldDefaultName(o.videoName, o.videoLanguage, 'video') ? labelledName(label, 'Video') : o.videoName,
    audio: o.audio.map((a, i) => (isOldDefaultName(a.name, a.language, 'audio') ? { ...a, name: audioNames[i]! } : a)),
    pgs,
  };
}
