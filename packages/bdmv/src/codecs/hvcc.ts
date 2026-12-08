// SPDX-License-Identifier: LGPL-3.0-or-later
// Internal to @seikou/bdmv: not part of its public API; importable through the package's subpath for Seikou's own use.

import { splitAnnexB } from './nal';
import { readHevcSps } from './param-sets';

/** Access unit delimiter (H.265 Table 7-1). */
const NAL_AUD = 35;
/** Prefix SEI (H.265 Table 7-1). */
const NAL_PREFIX_SEI = 39;

function nalType(nal: Uint8Array): number {
  return (nal[0] >> 1) & 0x3f;
}

/**
 * The HEVCDecoderConfigurationRecord (ISO/IEC 14496-15 §8.3.3.1) for a stream's VPS, SPS and PPS NAL units, each
 * given with its NAL unit header and no start code: the CodecPrivate of a Matroska `V_MPEGH/ISO/HEVC` track and the
 * body of an `hvcC` box. The arrays come in the order VPS, SPS, PPS, then prefix SEI, and an array with no units is
 * left out; sample lengths are 4 bytes (`hevcSample`). The profile, tier, level, chroma format and bit depths are
 * read from the first SPS, which must be given. Throws a ParseError when that SPS is malformed.
 * @internal
 */
export function hevcDecoderConfig(
  vps: readonly Uint8Array[],
  sps: readonly Uint8Array[],
  pps: readonly Uint8Array[],
  sei: readonly Uint8Array[] = [],
): Uint8Array {
  const first = sps[0];
  const info = readHevcSps(first);
  const layers = ((first[2] >> 1) & 7) + 1;
  const nested = first[2] & 1;
  const groups: [number, readonly Uint8Array[], number][] = [
    [32, vps, 0x80],
    [33, sps, 0x80],
    [34, pps, 0x80],
    [NAL_PREFIX_SEI, sei, 0],
  ];
  const present = groups.filter(([, units]) => units.length > 0);
  const size = 23 + present.reduce((sum, [, units]) => sum + 3 + units.reduce((n, u) => n + 2 + u.length, 0), 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out[0] = 1;
  out[1] = (info.profileSpace << 6) | (info.tierFlag << 5) | info.profileIdc;
  view.setUint32(2, info.compatFlags >>> 0);
  out.set(info.constraintFlags, 6);
  out[12] = info.levelIdc;
  // min_spatial_segmentation_idc 0, parallelismType 0 (unknown), then chroma format and the bit depths.
  out.set([0xf0, 0x00, 0xfc, 0xfc | info.chromaFormatIdc, 0xf8 | (info.bitDepthLuma - 8), 0xf8 | (info.bitDepthChroma - 8)], 13);
  // avgFrameRate 0, constantFrameRate 0, numTemporalLayers, temporalIdNested, lengthSizeMinusOne 3.
  out[21] = (layers << 3) | (nested << 2) | 3;
  out[22] = present.length;
  let at = 23;
  for (const [type, units, completeness] of present) {
    out[at] = completeness | type;
    view.setUint16(at + 1, units.length);
    at += 3;
    for (const unit of units) {
      view.setUint16(at, unit.length);
      out.set(unit, at + 2);
      at += 2 + unit.length;
    }
  }
  return out;
}

/**
 * One access unit as a Matroska or MP4 sample: its Annex B NAL units (`splitAnnexB`) each behind a 4-byte big-endian
 * length, without access unit delimiters. Parameter sets repeated in the stream stay. Returns a new array.
 * @internal
 */
export function hevcSample(data: Uint8Array): Uint8Array {
  const nals = splitAnnexB(data).filter((nal) => nalType(nal) !== NAL_AUD);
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
