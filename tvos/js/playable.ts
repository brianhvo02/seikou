// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DiscEntry } from '@seikou/nas/nas-api';

/** What is said of a disc, or of a title, the television cannot play yet. */
export const NOT_PLAYABLE_TEXT = 'Not playable on Apple TV yet';

/** Whether the television plays a disc of this format: a Blu-ray, which a disc with no format is. */
export function playableOnTv(disc: { readonly format?: DiscEntry['format'] }): boolean {
  return disc.format === undefined || disc.format === 'bdmv';
}
