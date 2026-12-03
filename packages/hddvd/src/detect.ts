// SPDX-License-Identifier: LGPL-3.0-or-later
// Whether a disc is an HD DVD, and which of its playlists is in use. Original code.

/**
 * What a disc with an `HVDVD_TS` folder is: advanced content with the playlist to read, or standard content
 * (DVD-style navigation, which this package does not read).
 * @internal
 */
export type HdDvdKind = { readonly kind: 'advanced'; readonly playlist: string } | { readonly kind: 'standard' };

const PLAYLIST = /^VPLST(\d{3})\.XPL$/i;

/**
 * Looks for an HD DVD through `list` (the file names directly inside a folder of the disc; empty for a folder that
 * is not there). The playlist in use is the highest-numbered `ADV_OBJ/VPLST<nnn>.XPL`, returned with its name as
 * the disc spells it. A disc with no `HVDVD_TS` is not an HD DVD (null), and costs one call.
 * @internal
 */
export function detectHdDvd(list: (dir: string) => readonly string[]): HdDvdKind | null {
  if (list('HVDVD_TS').length === 0) return null;
  let best: { name: string; number: number } | null = null;
  for (const name of list('ADV_OBJ')) {
    const number = PLAYLIST.exec(name)?.[1];
    if (number !== undefined && (!best || Number(number) > best.number)) best = { name, number: Number(number) };
  }
  return best ? { kind: 'advanced', playlist: `ADV_OBJ/${best.name}` } : { kind: 'standard' };
}
