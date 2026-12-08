// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The names of a remux release: the tokens a file's own streams give (`{res}`, `{video}`, `{audio}`), the tail they
 * fill, and the folder and file an episode or an extra is written to.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SelectedAudio } from '../plan/audio-streams';
import type { EpisodePlan } from '../plan/episodes';

/** A name part that cannot be used; the command line reports it as a usage error (exit 2). */
export class RemuxNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemuxNameError';
  }
}

/** What a file's streams put into a release name; `e` is the episode number, null when the Episodes page has none. */
export interface ReleaseTokens {
  e: number | null;
  /** `1080p`, or `1080i` for an interlaced picture. */
  res: string;
  video: string;
  /** Codec and channels of the first audio stream, as in `FLAC2.0`. */
  audio: string;
}

const AUDIO_NAMES: Readonly<Record<number, string>> = { 0x80: 'FLAC', 0x81: 'DD', 0x82: 'DTS', 0x84: 'DDP' };

function channelName(channels: number): string {
  switch (channels) {
    case 1:
      return '1.0';
    case 2:
      return '2.0';
    case 6:
      return '5.1';
    case 8:
      return '7.1';
    default:
      throw new Error(`No release name for ${channels} audio channels`);
  }
}

/** The size name of a picture `height` lines high: the standard size at or below it, so an unlisted height takes the next one down (under 576 is 480). */
function resolution(height: number): string {
  for (const h of [2160, 1080, 720, 576]) if (height >= h) return String(h);
  return '480';
}

/** The tokens of an episode's file: its picture, its first audio stream and its number (null when it has none). */
export function releaseTokens(plan: EpisodePlan, audio: readonly SelectedAudio[], episodeNumber: number | null): ReleaseTokens {
  const first = audio[0];
  if (first === undefined) throw new Error('A release name needs an audio stream');
  const codec = AUDIO_NAMES[first.codingType];
  if (codec === undefined) throw new Error(`No release name for audio coding type 0x${first.codingType.toString(16)}`);
  return {
    e: episodeNumber,
    res: `${resolution(plan.video.height)}${plan.video.interlaced ? 'i' : 'p'}`,
    video: 'H.264',
    audio: `${codec}${channelName(first.channels)}`,
  };
}

const FORBIDDEN = /[\\/:*?"<>|]|\.\./;

/**
 * Throws `RemuxNameError` naming `what` when `text` is empty, holds `/`, `\`, `..` or any of `: * ? " < > |`, or (for
 * a tail) holds a brace token other than `{res}`, `{video}` and `{audio}`.
 */
export function checkReleasePart(text: string, what: 'release' | 'tail' | 'label'): void {
  if (text === '') throw new RemuxNameError(`The ${what} name is empty.`);
  if (FORBIDDEN.test(text)) throw new RemuxNameError(`The ${what} name "${text}" holds a character or sequence a file name cannot (/ \\ .. : * ? " < > |).`);
  if (what === 'label' && text === '.') throw new RemuxNameError('The label name "." is not a file name.');
  if (what === 'tail') {
    for (const [token] of text.matchAll(/[{}][^{}]*[{}]?/g)) {
      if (!['{res}', '{video}', '{audio}'].includes(token)) throw new RemuxNameError(`The tail holds ${token}; only {res}, {video} and {audio} are known.`);
    }
  }
}

/** `tail` with `{res}`, `{video}` and `{audio}` replaced by the tokens' values. */
export function fillTail(tail: string, t: ReleaseTokens): string {
  return tail.replaceAll('{res}', t.res).replaceAll('{video}', t.video).replaceAll('{audio}', t.audio);
}

/**
 * The release folder and the file inside it. The folder is `<outDir>/<base>.<tail filled with folderTokens>`, unless
 * that does not exist and exactly one folder of `outDir` starts with `<base>.`, which is then the release to add to.
 * An episode is `<base>E<nn>.<tail>.mkv`; an extra goes to `Extras/<base>.<label>.<tail>.mkv`. `episode`, when given,
 * is named in the error for an episode without a number.
 */
export async function releasePaths(o: {
  outDir: string;
  base: string;
  tail: string;
  tokens: ReleaseTokens;
  extra: string | null;
  folderTokens: ReleaseTokens;
  episode?: number;
}): Promise<{ folder: string; file: string }> {
  if (o.extra === null && o.tokens.e === null) {
    throw new RemuxNameError(`${o.episode === undefined ? 'An episode' : `Episode ${o.episode}`} has no episode number on the Episodes page.`);
  }
  const wanted = `${o.base}.${fillTail(o.tail, o.folderTokens)}`;
  let folder = join(o.outDir, wanted);
  const entries = await readdir(o.outDir, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  if (!dirs.includes(wanted)) {
    const same = dirs.filter((d) => d.startsWith(`${o.base}.`));
    if (same.length === 1) folder = join(o.outDir, same[0]!);
  }
  const tail = fillTail(o.tail, o.tokens);
  if (o.extra !== null) return { folder, file: join(folder, 'Extras', `${o.base}.${o.extra}.${tail}.mkv`) };
  return { folder, file: join(folder, `${o.base}E${String(o.tokens.e).padStart(2, '0')}.${tail}.mkv`) };
}
