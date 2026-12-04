// SPDX-License-Identifier: LGPL-3.0-or-later
import { codingName } from '@seikou/bdmv/stream-types';
import { CODING_DVD_LPCM, CODING_DVD_SUBPICTURE } from '@seikou/dvd/model';
import { CODING_HDDVD_SUBPICTURE } from '@seikou/hddvd/model';
import { CODING_OPUS, OPUS_NAME } from '../decode/opus-decoder';

/** Names of the synthetic coding types the engine gives streams that Blu-ray's byte-sized coding types don't cover. */
const SYNTHETIC_NAMES: ReadonlyMap<number, string> = new Map([
  [CODING_OPUS, OPUS_NAME],
  [CODING_DVD_LPCM, 'LPCM'],
  [CODING_DVD_SUBPICTURE, 'DVD subpictures'],
  [CODING_HDDVD_SUBPICTURE, 'HD DVD subtitles'],
]);

/**
 * A short English name of a stream's coding type for the user interface: Blu-ray's names (`codingName`), plus those of
 * the engine's synthetic types (an encode's Opus, a DVD's LPCM and subpictures, an HD DVD's subtitles).
 * @internal
 */
export function streamCodingName(codingType: number): string {
  return SYNTHETIC_NAMES.get(codingType) ?? codingName(codingType);
}
