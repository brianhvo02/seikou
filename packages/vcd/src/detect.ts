// SPDX-License-Identifier: LGPL-3.0-or-later
// Whether a disc's files are a Video CD: an image by its cue sheet, or a copied folder. Original code.
import type { ByteSource } from '@seikou/bdmv/byte-source';

/**
 * How a Video CD lies in a source: an image (the cue sheet's path) or a copied disc folder (the folder that holds
 * its streams).
 * @internal
 */
export type VcdLayout = { readonly cue: string } | { readonly folder: 'MPEGAV' | 'MPEG2' };

/**
 * Looks for a Video CD through the source's lists alone, reading nothing: a cue sheet at the root (the first by
 * name), else `MPEGAV/AVSEQnn.DAT` files (a copied Video CD), else `MPEG2/AVSEQnn.MPG` files (a copied Super Video
 * CD). Null for anything else; a `.bin` with no cue sheet is not an image this package can read. Whether a cue
 * sheet's image is a Video CD is known only once `openVcd` has read it.
 * @internal
 */
export function detectVcd(source: ByteSource): VcdLayout | null {
  const cue = source.list('').find((name) => /\.cue$/i.test(name));
  if (cue !== undefined) return { cue };
  if (source.list('MPEGAV').some((name) => /^AVSEQ\d+\.DAT$/i.test(name))) return { folder: 'MPEGAV' };
  if (source.list('MPEG2').some((name) => /^AVSEQ\d+\.MPG$/i.test(name))) return { folder: 'MPEG2' };
  return null;
}
