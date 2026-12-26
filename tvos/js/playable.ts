// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DiscEntry, LevelId } from '@seikou/nas/nas-api';
import type { PreflightView } from '../../src/ui/nas/preflight-model';

/** What is said of a disc, or of a title, the television cannot play yet. */
export const NOT_PLAYABLE_TEXT = 'Not playable on Apple TV yet';

/** Whether the television plays a disc of this format: a Blu-ray, which a disc with no format is. */
export function playableOnTv(disc: { readonly format?: DiscEntry['format'] }): boolean {
  return disc.format === undefined || disc.format === 'bdmv';
}

/** Whether a Blu-ray whose video has this coding has no picture at a level: MPEG-2 or VC-1 at Original, as the television has no decoder for either. */
export function pictureless(coding: PreflightView['wasmCoding'], level: LevelId): boolean {
  return coding !== null && level === 'original';
}
