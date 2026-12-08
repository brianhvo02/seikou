// SPDX-License-Identifier: LGPL-3.0-or-later
// Internal to @seikou/bdmv: not part of its public API; importable through the package's subpath for Seikou's own use.

import { splitAnnexB } from './nal';
import { readAvcSps } from './param-sets';

/** profile_idc values whose `avcC` record carries the chroma and bit depth fields (ISO/IEC 14496-15 §5.3.3.1). */
const RECORD_EXTENSION_PROFILES = new Set([100, 110, 122, 144]);
/** Access unit delimiter (9), filler data (12) and the MVC units 14, 15 and 20 (H.264 Table 7-1). */
const DROPPED_NAL_TYPES = new Set([9, 12, 14, 15, 20]);

/**
 * The AVCDecoderConfigurationRecord (ISO/IEC 14496-15 §5.3.3.1) for one SPS and its PPS NAL units, each given with
 * its NAL unit header and no start code: the CodecPrivate of a Matroska `V_MPEG4/ISO/AVC` track and the body of an
 * `avcC` box. Sample lengths are 4 bytes (`avcSample`). Profiles 100, 110, 122 and 144 also get the chroma format and
 * bit depths, read from the SPS, and no SPS extensions. Throws a ParseError when the SPS is malformed.
 * @internal
 */
export function avcDecoderConfig(sps: Uint8Array, pps: readonly Uint8Array[]): Uint8Array {
  const info = readAvcSps(sps);
  const extension = RECORD_EXTENSION_PROFILES.has(info.profileIdc);
  const size = 6 + 2 + sps.length + 1 + pps.reduce((sum, p) => sum + 2 + p.length, 0) + (extension ? 4 : 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([1, info.profileIdc, info.constraintFlags, info.levelIdc, 0xff, 0xe1]);
  let at = 6;
  view.setUint16(at, sps.length);
  out.set(sps, at + 2);
  at += 2 + sps.length;
  out[at++] = pps.length;
  for (const p of pps) {
    view.setUint16(at, p.length);
    out.set(p, at + 2);
    at += 2 + p.length;
  }
  if (extension) {
    out[at++] = 0xfc | info.chromaFormatIdc;
    out[at++] = 0xf8 | (info.bitDepthLuma - 8);
    out[at++] = 0xf8 | (info.bitDepthChroma - 8);
    out[at++] = 0;
  }
  return out;
}

/**
 * One access unit as a Matroska or MP4 sample: its Annex B NAL units (`splitAnnexB`) each behind a 4-byte big-endian
 * length, without access unit delimiters, filler data and MVC units. Returns a new array.
 * @internal
 */
export function avcSample(au: Uint8Array): Uint8Array {
  const nals = splitAnnexB(au).filter((nal) => !DROPPED_NAL_TYPES.has(nal[0] & 0x1f));
  const out = new Uint8Array(nals.reduce((sum, nal) => sum + 4 + nal.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const nal of nals) {
    view.setUint32(at, nal.length);
    out.set(nal, at + 4);
    at += 4 + nal.length;
  }
  return out;
}
