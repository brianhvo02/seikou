// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The names of a remux release: the tokens a file's own streams give (`{res}`, `{video}`, `{audio}`), the tail they
 * fill, and the folder and file an episode or an extra is written to.
 */
import { readdir, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { EpisodePlan } from '../plan/episodes';
import type { NasClient } from '../nas/client';
import { remuxFolders } from '../nas/remux-folder';
import { layoutName, type AudioLayout, type DtsHdLayout } from './audio-layout';

/**
 * A name part that cannot be used; the command line reports it as a usage error (exit 2). `part` names the part
 * `checkReleasePart` refused (the release base, the tail or an extra's label); other refusals leave it out.
 */
export class RemuxNameError extends Error {
  constructor(
    message: string,
    readonly part?: 'release' | 'tail' | 'label',
  ) {
    super(message);
    this.name = 'RemuxNameError';
  }
}

/** What a file's streams put into a release name; `e` is the episode number, null when the Episodes page has none. */
export interface ReleaseTokens {
  e: number | null;
  /** `1080p`, or `1080i` for an interlaced picture. */
  res: string;
  /** `H.264`, or for HEVC `HEVC`, `HDR10.HEVC`, `HLG.HEVC`, `DV.HEVC`, `DV.HDR10.HEVC` or `DV.HLG.HEVC` (see `releaseTokens`). */
  video: string;
  /** Codec and channels of the first audio stream, as in `FLAC2.0`, with `.Atmos` after the channels of an Atmos stream (`TrueHD7.1.Atmos`). */
  audio: string;
}

const AUDIO_NAMES: Readonly<Record<number, string>> = { 0x80: 'FLAC', 0x81: 'DD', 0x82: 'DTS', 0x83: 'TrueHD', 0x84: 'DDP', 0x85: 'DTS-HD.HRA', 0x86: 'DTS-HD.MA' };

/**
 * The codec's release name: DTS-HD by what its layout read from the stream says (`DTS-X` for DTS:X, `DTS-HD.MA` with an
 * XLL extension, else `DTS-HD.HRA`), by its coding type before the stream is read; every other codec by its coding type.
 */
function codecName(codingType: number, layout: AudioLayout): string | undefined {
  if ((codingType === 0x85 || codingType === 0x86) && 'kind' in layout) {
    const hd = layout as DtsHdLayout;
    return hd.dtsx ? 'DTS-X' : hd.kind === 'ma' ? 'DTS-HD.MA' : 'DTS-HD.HRA';
  }
  return AUDIO_NAMES[codingType];
}

/** The size name of a picture `height` lines high: the standard size at or below it, so an unlisted height takes the next one down (under 576 is 480). */
function resolution(height: number): string {
  for (const h of [2160, 1080, 720, 576]) if (height >= h) return String(h);
  return '480';
}

/** H.273 transfer characteristics of SMPTE ST 2084 (PQ). */
const TRANSFER_PQ = 16;
/** H.273 transfer characteristics of ARIB STD-B67 (HLG). */
const TRANSFER_HLG = 18;
/** CLPI stream coding type of HEVC video. */
const HEVC = 0x24;

/**
 * A file's video as its name tells it: its CLPI coding type, and what `copyVideo` read of the picture, `hdr` and the
 * H.273 transfer of its colour (left out when the stream describes none).
 */
export interface VideoPicture {
  codingType: number;
  hdr: 'sdr' | 'hdr10' | 'dv';
  transfer?: number | undefined;
}

/**
 * `{video}` of a picture: `H.264` for anything but HEVC; for HEVC, `DV.` before a Dolby Vision stream, then `HDR10.`
 * for a PQ base layer or `HLG.` for an HLG one, then `HEVC`. A profile 8 stream on a BT.709 base is `DV.HEVC`.
 */
function videoToken(picture: VideoPicture): string {
  if (picture.codingType !== HEVC) return 'H.264';
  const range = picture.transfer === TRANSFER_PQ ? 'HDR10.' : picture.transfer === TRANSFER_HLG ? 'HLG.' : '';
  return `${picture.hdr === 'dv' ? 'DV.' : ''}${range}HEVC`;
}

/** A file's first audio stream as its name tells it: its CLPI coding type and the layout read from the stream (`readAudioLayout`). */
export interface FirstAudio {
  codingType: number;
  layout: AudioLayout;
}

/**
 * The tokens of an episode's file: its picture's size, its first audio stream (undefined when it has none), its
 * number (null when it has none) and its video (`picture`). `{video}` is `H.264`, or for HEVC
 * `HEVC`, with `HDR10.` before it for a PQ picture or `HLG.` for an HLG one, and `DV.` before those for Dolby Vision
 * (`DV.HDR10.HEVC`; a Dolby Vision stream on a BT.709 base is `DV.HEVC`). `{audio}` is the codec's release name and the stream's real layout (`FLAC7.1`, `DD2.0`,
 * `TrueHD5.1`, `DTS-HD.MA7.1`, `DTS-X7.1`), and `.Atmos` after the channels when the layout says the stream carries
 * Atmos (`TrueHD7.1.Atmos`). With `dualAudio` (a second disc's dub is in the file) `Dual-Audio.` comes first (`Dual-Audio.FLAC2.0`).
 * A stream not read (`null`: the audio's layout or the picture are not at hand) leaves its token as written, `{audio}`
 * or `{video}`. Throws `RemuxNameError` for no audio stream or a coding type with no release name.
 */
export function releaseTokens(
  plan: { video: Pick<EpisodePlan['video'], 'height' | 'interlaced'> },
  first: FirstAudio | undefined | null,
  episodeNumber: number | null,
  picture: VideoPicture | null,
  o?: { dualAudio?: boolean },
): ReleaseTokens {
  if (first === undefined) throw new RemuxNameError('A release name needs an audio stream');
  let audio = '{audio}';
  if (first !== null) {
    const codec = codecName(first.codingType, first.layout);
    if (codec === undefined) throw new RemuxNameError(`No release name for audio coding type 0x${first.codingType.toString(16)}`);
    audio = `${o?.dualAudio === true ? 'Dual-Audio.' : ''}${codec}${layoutName(first.layout)}${first.layout.atmos === true ? '.Atmos' : ''}`;
  }
  return {
    e: episodeNumber,
    res: `${resolution(plan.video.height)}${plan.video.interlaced ? 'i' : 'p'}`,
    video: picture === null ? '{video}' : videoToken(picture),
    audio,
  };
}

const FORBIDDEN = /[\\/:*?"<>|]|\.\./;

/**
 * Throws `RemuxNameError` naming `what` when `text` is empty, holds `/`, `\`, `..` or any of `: * ? " < > |`, or (for
 * a tail) holds a brace token other than `{res}`, `{video}` and `{audio}`.
 */
export function checkReleasePart(text: string, what: 'release' | 'tail' | 'label'): void {
  if (text === '') throw new RemuxNameError(`The ${what} name is empty.`, what);
  if (FORBIDDEN.test(text)) throw new RemuxNameError(`The ${what} name "${text}" holds a character or sequence a file name cannot (/ \\ .. : * ? " < > |).`, what);
  if (what === 'label' && text === '.') throw new RemuxNameError('The label name "." is not a file name.', what);
  if (what === 'tail') {
    for (const [token] of text.matchAll(/[{}][^{}]*[{}]?/g)) {
      if (!['{res}', '{video}', '{audio}'].includes(token)) throw new RemuxNameError(`The tail holds ${token}; only {res}, {video} and {audio} are known.`, what);
    }
  }
}

/** `tail` with `{res}`, `{video}` and `{audio}` replaced by the tokens' values. */
export function fillTail(tail: string, t: ReleaseTokens): string {
  return tail.replaceAll('{res}', t.res).replaceAll('{video}', t.video).replaceAll('{audio}', t.audio);
}

/** `text` with the characters a regular expression gives meaning to escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The release folders of a place a remux is written to, and whether a path below it is taken. */
export interface ReleaseFolders {
  /** The folders now there. A place that cannot say what is in them (a local disk) leaves each `files` empty; ask `exists` of a path. */
  list(): Promise<{ name: string; files: string[] }[]>;
  /** Whether a file or folder is at `relativePath` (`<folder>` or `<folder>/<file>`) now, as a write to it would find it. */
  exists(relativePath: string): Promise<boolean>;
}

/** The release folders under the local folder `outDir`, read from the disk at each call; an `outDir` that is not there holds none. `exists` is a `stat` of the path, which follows symlinks and the file system's case rules. */
export function localReleaseFolders(outDir: string): ReleaseFolders {
  return {
    async list() {
      const entries = await readdir(outDir, { withFileTypes: true }).catch(() => []);
      return entries.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, files: [] }));
    },
    exists: (relativePath) =>
      stat(join(outDir, relativePath)).then(
        () => true,
        () => false,
      ),
  };
}

/** The release folders in the NAS's remux folder, asked once (`remuxFolders`) and kept for this lister's life; `exists` answers from that listing. */
export function nasReleaseFolders(client: NasClient): ReleaseFolders {
  let asked: Promise<{ name: string; files: string[] }[]> | undefined;
  const list = (): Promise<{ name: string; files: string[] }[]> => (asked ??= remuxFolders(client));
  return {
    list,
    async exists(relativePath) {
      const [folder, ...rest] = relativePath.split('/');
      const found = (await list()).find((f) => f.name === folder);
      return found !== undefined && (rest.length === 0 || found.files.includes(rest.join('/')));
    },
  };
}

/**
 * The release folder and the file inside it, both below the release root `folders` lists (a caller joins its own root
 * to write). The folder is `<base>.<tail filled with folderTokens>`, unless that does not exist and exactly one folder
 * of `folders` differs from it only in what `{audio}` fills (an extras job
 * with other audio than the episodes'), which is then the release to add to; a folder of another resolution or video
 * is never taken. An episode is `<base>E<nn>.<tail>.mkv`; an extra goes to `Extras/<base>.<label>.<tail>.mkv`.
 * `episode`, when given, is named in the error for an episode without a number.
 */
export async function releasePaths(o: {
  folders: ReleaseFolders;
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
  let folder = wanted;
  const dirs = (await o.folders.list()).map((f) => f.name);
  if (!dirs.includes(wanted) && o.tail.includes('{audio}')) {
    const t = o.folderTokens;
    const pattern = escapeRegExp(`${o.base}.${o.tail}`)
      .replaceAll(escapeRegExp('{res}'), escapeRegExp(t.res))
      .replaceAll(escapeRegExp('{video}'), escapeRegExp(t.video))
      .replaceAll(escapeRegExp('{audio}'), '[^/\\\\]+');
    const re = new RegExp(`^${pattern}$`);
    const same = dirs.filter((d) => re.test(d));
    if (same.length === 1) folder = same[0]!;
  }
  const tail = fillTail(o.tail, o.tokens);
  if (o.extra !== null) return { folder, file: posix.join(folder, 'Extras', `${o.base}.${o.extra}.${tail}.mkv`) };
  return { folder, file: posix.join(folder, `${o.base}E${String(o.tokens.e).padStart(2, '0')}.${tail}.mkv`) };
}
