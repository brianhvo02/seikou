import { ParseError } from '../byte-reader';
import type { AccessUnitInfo } from './h264';
import { splitAnnexB, unescapeRbsp } from './nal';

const NAL_SPS = 33;
const IRAP_FIRST = 16;
const IRAP_LAST = 21;
const IRAP_RESERVED_LAST = 23;
const IDR_W_RADL = 19;
const IDR_N_LP = 20;

function nalType(nal: Uint8Array): number {
  return (nal[0] >> 1) & 0x3f;
}

function reverseBits32(x: number): number {
  let v = x >>> 0;
  let r = 0;
  for (let i = 0; i < 32; i++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r >>> 0;
}

/**
 * The `hev1.` codec string (ISO/IEC 14496-15 Annex E) from an SPS NAL unit with its header, read from the SPS's
 * profile_tier_level (H.265 §7.3.2.2 and §7.3.3): profile space, profile, the compatibility flags bit-reversed, tier,
 * level and the constraint bytes with trailing zero bytes left out. Throws a ParseError when the SPS ends before
 * general_level_idc.
 * @example ../../examples/hevc-codec-string.ts#codec
 */
export function hevcCodecString(sps: Uint8Array): string {
  const r = unescapeRbsp(sps);
  if (r.length < 15) throw new ParseError(`HEVC SPS is truncated (${r.length} bytes before profile_tier_level ends)`);
  const profileSpace = r[3] >> 6;
  const tier = (r[3] >> 5) & 1;
  const profile = r[3] & 0x1f;
  const compat = ((r[4] << 24) | (r[5] << 16) | (r[6] << 8) | r[7]) >>> 0;
  const constraints = r.subarray(8, 14);
  const level = r[14];
  let s = `hev1.${['', 'A', 'B', 'C'][profileSpace]}${profile}.${reverseBits32(compat).toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${level}`;
  let last = constraints.length - 1;
  while (last >= 0 && constraints[last] === 0) last--;
  for (let i = 0; i <= last; i++) s += `.${constraints[i].toString(16).toUpperCase()}`;
  return s;
}

/**
 * The `hvc1.` form, then the `hev1.` form: browsers differ in which one they accept.
 * @internal
 */
export function hevcCodecStrings(sps: Uint8Array): readonly [string, string] {
  const hev1 = hevcCodecString(sps);
  return [hev1.replace(/^hev1/, 'hvc1'), hev1];
}

/**
 * Scans one H.265 access unit in Annex B form for IRAP and IDR pictures and its first SPS NAL unit (H.265 Table 7-1).
 * @internal
 */
export function analyzeHevc(data: Uint8Array): AccessUnitInfo {
  let key = false;
  let idr = false;
  let sps: Uint8Array | null = null;
  for (const nal of splitAnnexB(data)) {
    const type = nalType(nal);
    if (type >= IRAP_FIRST && type <= IRAP_LAST) key = true;
    if (type === IDR_W_RADL || type === IDR_N_LP) idr = true;
    if (type === NAL_SPS) sps ??= nal;
  }
  return { key, idr, sps, pps: [], data };
}

/**
 * What a remuxer needs to know about one H.265 access unit in Annex B form.
 * @internal
 */
export interface HevcUnitInfo {
  /** True when the first VCL NAL unit is an IRAP picture (types 16 to 23). */
  key: boolean;
  /** `rasl` for a random access skipped leading picture (types 8, 9), `radl` for a decodable one (6, 7), else null. */
  leading: 'rasl' | 'radl' | null;
  /** False only for a sub-layer non-reference picture at the highest temporal layer; true when unsure. */
  reference: boolean;
  /** The first VPS NAL unit with its header, or null. */
  vps: Uint8Array | null;
  /** The first SPS NAL unit with its header, or null. */
  sps: Uint8Array | null;
  /** Every PPS NAL unit with its header. */
  pps: Uint8Array[];
  /** Every prefix SEI NAL unit with its header. */
  prefixSei: Uint8Array[];
  /** The access unit as given. */
  data: Uint8Array;
}

const NAL_VPS = 32;
const NAL_PPS = 34;
const NAL_PREFIX_SEI = 39;
const MAX_VCL_TYPE = 31;

/**
 * Classifies one H.265 access unit (Annex B) from its first VCL NAL unit (H.265 Table 7-1) and collects its parameter
 * sets and prefix SEI. A picture counts as a non-reference only when its type is a sub-layer non-reference type
 * (even types 0 to 14) at the highest temporal layer, which is `topTemporalId` when given and otherwise the unit's
 * own SPS's `sps_max_sub_layers_minus1`; with neither the top layer is unknown and the unit counts as a reference.
 * @internal
 */
export function hevcUnitInfo(annexB: Uint8Array, topTemporalId?: number): HevcUnitInfo {
  let first: { type: number; temporalId: number } | null = null;
  let vps: Uint8Array | null = null;
  let sps: Uint8Array | null = null;
  const pps: Uint8Array[] = [];
  const prefixSei: Uint8Array[] = [];
  for (const nal of splitAnnexB(annexB)) {
    const type = nalType(nal);
    if (type <= MAX_VCL_TYPE) first ??= { type, temporalId: Math.max(0, (nal[1] & 7) - 1) };
    else if (type === NAL_VPS) vps ??= nal;
    else if (type === NAL_SPS) sps ??= nal;
    else if (type === NAL_PPS) pps.push(nal);
    else if (type === NAL_PREFIX_SEI) prefixSei.push(nal);
  }
  const type = first?.type ?? -1;
  const top = topTemporalId ?? (sps && sps.length > 2 ? (sps[2] >> 1) & 7 : null);
  const subLayerNonReference = type >= 0 && type <= 14 && type % 2 === 0;
  return {
    key: type >= IRAP_FIRST && type <= IRAP_RESERVED_LAST,
    leading: type === 8 || type === 9 ? 'rasl' : type === 6 || type === 7 ? 'radl' : null,
    reference: !(subLayerNonReference && first !== null && top !== null && first.temporalId === top),
    vps,
    sps,
    pps,
    prefixSei,
    data: annexB,
  };
}
