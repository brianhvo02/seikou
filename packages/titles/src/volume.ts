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
