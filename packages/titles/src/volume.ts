// SPDX-License-Identifier: LGPL-3.0-or-later
import { parseName } from './parse-name';

/**
 * A disc's place in a release sold as volumes: the volume, and the disc within it (null for a volume of one disc).
 * @internal
 */
export interface DiscVolume {
  readonly volume: number;
  readonly disc: number | null;
}

/**
 * The volume and disc a disc's names give: its last path segment (an `.iso` suffix dropped) when it names a volume
 * (`Vol.2 Disc 1`, `第3巻 DISC2`, `Vol.3`), else a disc number there under a parent segment that names only a volume
 * (`Volume 2/Disc 1`); null for a box (`BOX 1/Disc 2`), a plain disc number or no number.
 * @internal
 */
export function discVolume(path: string): DiscVolume | null {
  const segments = path.split('/');
  const own = parseName(segments.at(-1)!.replace(/\.iso$/i, ''));
  if (own.box !== null) return null;
  if (own.volume !== null) return { volume: own.volume, disc: own.disc };
  if (own.disc === null || segments.length < 2) return null;
  const parent = parseName(segments.at(-2)!);
  if (parent.volume === null || parent.box !== null || parent.disc !== null) return null;
  return { volume: parent.volume, disc: own.disc };
}

/** A disc folder's label that names only a disc, with or without its number (`BD`, `BDROM`, `DISC_2`). */
const STRUCTURE = /^(?:BD(?:[ _-]?(?:ROM|VIDEO))?|BDMV|DIS[CK]|VIDEO)(?:[ _.-]?\d{1,3})?$/i;

/**
 * The volume a release folder gives the one disc in it: a disc folder with no number of its own (`BDROM`,
 * `TITLE_LABEL`, or a label ending in the volume's own number) under a folder that names a volume and neither a disc
 * nor a box. Null otherwise, and for a bonus disc. Whether the folder holds one disc is the caller's to know.
 * @internal
 */
export function releaseVolume(path: string): DiscVolume | null {
  const segments = path.split('/');
  if (segments.length < 2) return null;
  const leaf = segments.at(-1)!.normalize('NFKC').trim().replace(/\.iso$/i, '');
  const own = parseName(leaf);
  const parent = parseName(segments.at(-2)!);
  if (own.bonus || own.volume !== null || own.disc !== null || own.box !== null) return null;
  if (parent.volume === null || parent.box !== null || parent.disc !== null) return null;
  const trailing = /(\d+)\D*$/.exec(leaf)?.[1];
  const bare = STRUCTURE.test(leaf);
  if (bare ? /\d/.test(leaf) : trailing !== undefined && Number(trailing) !== parent.volume) return null;
  return { volume: parent.volume, disc: null };
}
