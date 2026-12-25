// SPDX-License-Identifier: LGPL-3.0-or-later
import { UdfError, UdfImage } from '@seikou/bdmv/udf';
import type { UdfFile } from '@seikou/bdmv/udf';
import { parseCue, VcdParseError } from '@seikou/vcd';
import { isSacdImage } from '@seikou/sacd';
import type { DiscEntries } from './disc-input';

/** The largest run of unrecorded bytes (read as zeros) a disc file may have; a real disc's files have none this size. */
export const MAX_ZERO_RUN_BYTES = 64 * 1024 * 1024;

/** Why an image can't be opened as a disc, in the words the landing screen shows. */
export class IsoError extends Error {}

/** Whether `file` looks like a disc image by its name (`.iso`, any case). */
export function isIsoFile(file: { readonly name: string }): boolean {
  return /\.iso$/i.test(file.name);
}

/** Whether `file` is part of a disc image by its name: an `.iso`, a cue sheet (`.cue`) or a track file (`.bin`), any case. */
export function isImageFile(file: { readonly name: string }): boolean {
  return /\.(iso|cue|bin)$/i.test(file.name);
}

/**
 * The disc in a pick of image files, as `[path, file]` pairs that open as a picked folder does: one `.iso` as
 * `entriesFromIso` gives it, or one cue sheet with the track files it names (a Video CD image), under a folder named
 * after the cue sheet. Files the cue sheet does not name are left out. Throws IsoError, in the words the landing
 * screen shows, for a cue sheet picked without all its files (naming them), `.bin` files with no cue sheet, more than
 * one image, and files that are no image.
 */
export async function entriesFromImageFiles(files: readonly File[]): Promise<DiscEntries> {
  const isos = files.filter(isIsoFile);
  const cues = files.filter((f) => /\.cue$/i.test(f.name));
  if (isos.length + cues.length > 1) throw new IsoError('Pick one disc image at a time: one .iso, or one .cue file with its .bin files.');
  if (isos.length === 1) return entriesFromIso(isos[0]!);
  const cue = cues[0];
  if (!cue) {
    if (files.some((f) => /\.bin$/i.test(f.name))) throw new IsoError('A .bin disc image needs its cue sheet: pick the .cue file together with every .bin file.');
    throw new IsoError('Pick an .iso image, or a .cue file together with its .bin files.');
  }
  let names: string[];
  try {
    names = [...new Set(parseCue(new Uint8Array(await cue.arrayBuffer())).tracks.map((t) => t.file))];
  } catch (err) {
    if (err instanceof VcdParseError) throw new IsoError(`"${cue.name}" can't be read as a cue sheet (${err.message}).`);
    throw err;
  }
  const byName = new Map(files.map((f) => [f.name.toUpperCase(), f]));
  // A cue sheet that names one file, picked with one .bin under another name: a renamed image, and that file is it.
  const bins = files.filter((f) => /\.bin$/i.test(f.name));
  if (names.length === 1 && !byName.has(names[0]!.toUpperCase()) && bins.length === 1) names = [bins[0]!.name];
  const missing = names.filter((name) => !byName.has(name.toUpperCase()));
  if (missing.length > 0) {
    throw new IsoError(`"${cue.name}" was picked without all of its track files. Pick it together with ${missing.map((name) => `"${name}"`).join(', ')}.`);
  }
  const folder = cue.name.replace(/\.cue$/i, '') || 'Disc';
  return [cue, ...names.map((name) => byName.get(name.toUpperCase())!)].map((f) => [`${folder}/${f.name}`, f]);
}

/**
 * Which disc an image holds, by the file that marks its root: `bdmv` for `BDMV/INDEX.BDMV`, else `dvd` for
 * `VIDEO_TS/VIDEO_TS.IFO` (or its `.BUP`), else `hddvd` for any file under `HVDVD_TS` (an HD DVD has none of a fixed
 * name), else null. `find` looks a path up in the image; `paths` lists every file's path, and without it no HD DVD is
 * recognised.
 */
export async function isoDiscKind(find: (path: string) => Promise<unknown>, paths?: () => Promise<readonly string[]>): Promise<'bdmv' | 'dvd' | 'hddvd' | null> {
  if (await find('BDMV/INDEX.BDMV')) return 'bdmv';
  if ((await find('VIDEO_TS/VIDEO_TS.IFO')) || (await find('VIDEO_TS/VIDEO_TS.BUP'))) return 'dvd';
  if (paths && (await paths()).some((path) => /^HVDVD_TS\//i.test(path))) return 'hddvd';
  return null;
}

/**
 * The files of a Blu-ray, DVD or HD DVD image as `[path, file]` pairs, the paths under a folder named after the image
 * (`Name/BDMV/…`, `Name/VIDEO_TS/…` or `Name/HVDVD_TS/…`), so they open as a picked folder does. Each file is a Blob made of slices of the
 * image, so nothing is copied or read beyond the UDF descriptors and directories. A Super Audio CD image (found by its
 * signature, before any UDF reading) is the one file, `Name/<the image's name>`: the engine reads it as it is. Throws IsoError when the image isn't
 * UDF or a Super Audio CD, has none of `BDMV/INDEX.BDMV`, `VIDEO_TS/VIDEO_TS.IFO` and `HVDVD_TS`, or has a file that runs past its end; a read error of
 * the image propagates as it is.
 */
export async function entriesFromIso(image: Blob & { readonly name: string }): Promise<DiscEntries> {
  const read = async (offset: number, length: number): Promise<Uint8Array> =>
    new Uint8Array(await image.slice(offset, Math.min(image.size, offset + length)).arrayBuffer());
  const folder = image.name.replace(/\.iso$/i, '') || 'Disc';
  if (await isSacdImage(read, image.size)) return [[`${folder}/${image.name}`, new File([image], image.name)]];
  let files: UdfFile[];
  try {
    const udf = await UdfImage.open(read);
    files = await udf.files();
    const listed = files;
    if (!(await isoDiscKind((path) => udf.find(path), async () => listed.map((f) => f.path)))) {
      throw new IsoError(`"${image.name}" is not a Blu-ray, DVD, HD DVD or Super Audio CD image: it has no BDMV, VIDEO_TS or HVDVD_TS folder.`);
    }
  } catch (err) {
    if (err instanceof UdfError) throw new IsoError(`"${image.name}" can't be read as a Blu-ray, DVD, HD DVD or Super Audio CD image (${err.message}).`);
    throw err;
  }
  return files.map((f) => [`${folder}/${f.path}`, fileOf(image, f)]);
}

/** One file of the image as a File of slices (and zero runs for unrecorded pieces). */
function fileOf(image: Blob & { readonly name: string }, file: UdfFile): File {
  const parts: BlobPart[] = [];
  for (const extent of file.extents) {
    if (extent.offset >= 0) {
      if (extent.offset + extent.length > image.size) throw new IsoError(`"${image.name}" is cut short: ${file.path} runs past its end.`);
      parts.push(image.slice(extent.offset, extent.offset + extent.length));
    } else {
      if (extent.length > MAX_ZERO_RUN_BYTES) throw new IsoError(`"${image.name}" has a file this player can't read: ${file.path}.`);
      parts.push(new Uint8Array(extent.length));
    }
  }
  return new File(parts, file.path.slice(file.path.lastIndexOf('/') + 1));
}
