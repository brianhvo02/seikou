import { ParseError } from '../byte-reader';
import { joinAnnexB, splitAnnexB, unescapeRbsp } from './nal';

/**
 * What `analyzeAvc` and `analyzeHevc` found in one access unit (the payload of one video PES).
 * @internal
 */
export interface AccessUnitInfo {
  /**
   * Decoding can start here: for H.264 an IDR slice or a recovery point SEI (payloadType 6, Annex D), for H.265 an
   * IRAP picture (NAL unit types 16 to 21, H.265 Table 7-1).
   */
  readonly key: boolean;
  /** The access unit holds an IDR picture (H.264 NAL unit type 5; H.265 types 19 and 20). */
  readonly idr: boolean;
  /** The first SPS NAL unit of the access unit, with its NAL unit header, as a view into the input; null when it has none. */
  readonly sps: Uint8Array | null;
  /** The PPS NAL units the access unit carries (H.264 only; always empty for H.265). */
  readonly pps: readonly Uint8Array[];
  /** The access unit to decode, Annex B: the input itself, or for H.264 with MVC NAL units a copy without them. */
  readonly data: Uint8Array;
}

const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_SPS = 7;
const NAL_PPS = 8;
/**
 * NAL unit types 14 (prefix NAL unit), 15 (subset SPS) and 20 (coded slice extension), H.264 Table 7-1: the MVC
 * dependent view of a 3D disc, which a 2D decoder must not see.
 */
const MVC_TYPES = new Set([14, 15, 20]);
const SEI_PIC_TIMING = 1;
const SEI_RECOVERY_POINT = 6;
/** profile_idc values whose SPS carries chroma_format_idc, bit depths and scaling matrices (H.264 7.3.2.1.1). */
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/**
 * The WebCodecs codec string `avc1.PPCCLL` (RFC 6381 §3.3) from an SPS NAL unit with its header: profile_idc, the
 * constraint flags byte and level_idc (H.264 §7.3.2.1.1) in hex. Throws a ParseError when the SPS is shorter than
 * 4 bytes.
 * @example ../../examples/avc-codec-string.ts#codec
 */
export function avcCodecString(sps: Uint8Array): string {
  if (sps.length < 4) throw new ParseError(`H.264 SPS is truncated (${sps.length} bytes)`);
  const hex = (b: number): string => b.toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

/**
 * True when the SPS NAL unit (with its header) has frame_mbs_only_flag 0: the stream may hold field pictures or MBAFF
 * frames (1080i on Blu-ray). Reads the SPS syntax of H.264 §7.3.2.1.1 up to that flag; an SPS too short to reach it
 * counts as progressive.
 * @internal
 */
export function avcIsInterlaced(sps: Uint8Array): boolean {
  const r = new ExpGolomb(unescapeRbsp(sps.subarray(1)));
  try {
    return readSpsToFrameMbsOnly(r) === 0;
  } catch (err) {
    if (err instanceof ParseError) return false;
    throw err;
  }
}

/** Reads an SPS (after its NAL header) up to and including frame_mbs_only_flag, which it returns (H.264 §7.3.2.1.1). */
function readSpsToFrameMbsOnly(r: ExpGolomb, order?: { separateColourPlane: boolean; frameNumBits: number; pocType: number; pocLsbBits: number }): number {
  const profile = r.u(8);
  r.u(16); // constraint flags, level_idc
  r.ue(); // seq_parameter_set_id
  if (HIGH_PROFILES.has(profile)) {
    const chromaFormat = r.ue();
    if (chromaFormat === 3 && r.u(1) && order) order.separateColourPlane = true; // separate_colour_plane_flag
    r.ue(); // bit_depth_luma_minus8
    r.ue(); // bit_depth_chroma_minus8
    r.u(1); // qpprime_y_zero_transform_bypass_flag
    if (r.u(1)) {
      // seq_scaling_matrix_present_flag
      for (let i = 0; i < (chromaFormat !== 3 ? 8 : 12); i++) if (r.u(1)) skipScalingList(r, i < 6 ? 16 : 64);
    }
  }
  const frameNumBits = r.ue() + 4; // log2_max_frame_num_minus4
  const pocType = r.ue();
  let pocLsbBits = 0;
  if (pocType === 0) {
    pocLsbBits = r.ue() + 4; // log2_max_pic_order_cnt_lsb_minus4
  }
  if (order) Object.assign(order, { frameNumBits, pocType, pocLsbBits }); else if (pocType === 1) {
    r.u(1); // delta_pic_order_always_zero_flag
    r.se(); // offset_for_non_ref_pic
    r.se(); // offset_for_top_to_bottom_field
    const cycle = r.ue();
    for (let i = 0; i < cycle; i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.u(1); // gaps_in_frame_num_value_allowed_flag
  r.ue(); // pic_width_in_mbs_minus1
  r.ue(); // pic_height_in_map_units_minus1
  return r.u(1);
}

/**
 * What a slice header's picture order count needs from the SPS (H.264 §7.3.2.1.1).
 * @internal
 */
export interface AvcOrderInfo {
  readonly separateColourPlane: boolean;
  /** log2_max_frame_num_minus4 + 4. */
  readonly frameNumBits: number;
  /** pic_order_cnt_type: only type 0 puts the count in the slice header. */
  readonly pocType: number;
  /** log2_max_pic_order_cnt_lsb_minus4 + 4 (0 unless the type is 0). */
  readonly pocLsbBits: number;
  readonly frameMbsOnly: boolean;
}

/**
 * Reads from an SPS NAL unit (with its header) what `avcPictureOrder` needs; null when the SPS is too short.
 * @internal
 */
export function avcOrderInfo(sps: Uint8Array): AvcOrderInfo | null {
  const order = { separateColourPlane: false, frameNumBits: 4, pocType: 0, pocLsbBits: 0 };
  try {
    const frameMbsOnly = readSpsToFrameMbsOnly(new ExpGolomb(unescapeRbsp(sps.subarray(1))), order) === 1;
    return { ...order, frameMbsOnly };
  } catch (err) {
    if (err instanceof ParseError) return null;
    throw err;
  }
}

/**
 * The picture order of an access unit, from its first slice's header (H.264 §7.3.3): pic_order_cnt_lsb (null unless
 * the SPS's type is 0), whether the picture is an IDR picture, whether it is a reference picture and which field it
 * codes (null for a frame picture). Null when the unit has no slice or its header is cut short.
 * @internal
 */
export function avcPictureOrder(
  au: Uint8Array,
  info: AvcOrderInfo,
): { readonly lsb: number | null; readonly idr: boolean; readonly reference: boolean; readonly field: 'top' | 'bottom' | null } | null {
  for (const nal of splitAnnexB(au)) {
    const type = nal[0] & 0x1f;
    if (type !== 1 && type !== NAL_IDR) continue;
    try {
      const r = new ExpGolomb(unescapeRbsp(nal.subarray(1, 48)));
      r.ue(); // first_mb_in_slice
      r.ue(); // slice_type
      r.ue(); // pic_parameter_set_id
      if (info.separateColourPlane) r.u(2); // colour_plane_id
      r.u(info.frameNumBits); // frame_num
      let field: 'top' | 'bottom' | null = null;
      if (!info.frameMbsOnly && r.u(1)) field = r.u(1) ? 'bottom' : 'top'; // field_pic_flag, bottom_field_flag
      if (type === NAL_IDR) r.ue(); // idr_pic_id
      return { lsb: info.pocType === 0 ? r.u(info.pocLsbBits) : null, idr: type === NAL_IDR, reference: (nal[0] & 0x60) !== 0, field };
    } catch (err) {
      if (err instanceof ParseError) return null;
      throw err;
    }
  }
  return null;
}

/**
 * What an SPS's VUI says about picture timing SEI (H.264 §E.1.1): whether pic_struct is present, and the lengths of
 * the delay fields that come before it when HRD parameters are present.
 * @internal
 */
export interface AvcTiming {
  /** pic_struct_present_flag: picture timing SEI carries pic_struct. */
  readonly picStructPresent: boolean;
  /** cpb_removal_delay_length_minus1 + 1 of the HRD parameters (24 without them). */
  readonly cpbRemovalDelayBits: number;
  /** dpb_output_delay_length_minus1 + 1 of the HRD parameters (24 without them). */
  readonly dpbOutputDelayBits: number;
  /** NAL or VCL HRD parameters are present, so picture timing SEI starts with the two delays. */
  readonly hrdPresent: boolean;
  /** matrix_coefficients of the VUI's colour description (H.264 Table E-5), or null when it has none. */
  readonly matrixCoefficients: number | null;
  /** num_units_in_tick / time_scale in seconds (a field's length at a fixed frame rate), or null without timing info. */
  readonly tickSeconds: number | null;
}

/**
 * Reads an SPS NAL unit's (with its header) VUI for the picture timing facts: pic_struct_present_flag and the HRD
 * delay lengths (H.264 §E.1.1, §E.1.2). An SPS with no VUI, or too short to reach it, has no pic_struct.
 * @internal
 */
export function avcTiming(sps: Uint8Array): AvcTiming {
  const none: AvcTiming = { picStructPresent: false, cpbRemovalDelayBits: 24, dpbOutputDelayBits: 24, hrdPresent: false, matrixCoefficients: null, tickSeconds: null };
  const r = new ExpGolomb(unescapeRbsp(sps.subarray(1)));
  try {
    if (readSpsToFrameMbsOnly(r) === 0) r.u(1); // mb_adaptive_frame_field_flag
    r.u(1); // direct_8x8_inference_flag
    if (r.u(1)) for (let i = 0; i < 4; i++) r.ue(); // frame_cropping_flag: four offsets
    if (!r.u(1)) return none; // vui_parameters_present_flag
    if (r.u(1) && r.u(8) === 255) r.u(32); // aspect_ratio_info_present_flag; Extended_SAR
    if (r.u(1)) r.u(1); // overscan_info_present_flag, overscan_appropriate_flag
    let matrixCoefficients: number | null = null;
    let tickSeconds: number | null = null;
    if (r.u(1)) {
      // video_signal_type_present_flag
      r.u(4); // video_format, video_full_range_flag
      if (r.u(1)) {
        // colour_description_present_flag
        r.u(16); // colour_primaries, transfer_characteristics
        matrixCoefficients = r.u(8);
      }
    }
    if (r.u(1)) {
      // chroma_loc_info_present_flag
      r.ue();
      r.ue();
    }
    if (r.u(1)) {
      // timing_info_present_flag
      const units = r.u(32);
      const scale = r.u(32);
      if (units > 0 && scale > 0) tickSeconds = units / scale;
      r.u(1);
    }
    let cpb = 24;
    let dpb = 24;
    let hrd = false;
    for (let k = 0; k < 2; k++) {
      // nal_hrd_parameters, then vcl_hrd_parameters (§E.1.2)
      if (!r.u(1)) continue;
      const cnt = r.ue() + 1;
      r.u(8); // bit_rate_scale, cpb_size_scale
      for (let i = 0; i < cnt; i++) {
        r.ue(); // bit_rate_value_minus1
        r.ue(); // cpb_size_value_minus1
        r.u(1); // cbr_flag
      }
      r.u(5); // initial_cpb_removal_delay_length_minus1
      if (!hrd) {
        cpb = r.u(5) + 1;
        dpb = r.u(5) + 1;
      } else {
        r.u(10);
      }
      r.u(5); // time_offset_length
      hrd = true;
    }
    if (hrd) r.u(1); // low_delay_hrd_flag
    const picStructPresent = r.u(1) === 1;
    return { picStructPresent, cpbRemovalDelayBits: cpb, dpbOutputDelayBits: dpb, hrdPresent: hrd, matrixCoefficients, tickSeconds };
  } catch (err) {
    if (err instanceof ParseError) return none;
    throw err;
  }
}

/**
 * The pic_struct (0 to 8, H.264 Table D-1) of an access unit's picture timing SEI, read with the SPS's `timing`; null
 * when `timing` says pic_struct is absent or the access unit has no picture timing SEI.
 * @internal
 */
export function avcPicStruct(au: Uint8Array, timing: AvcTiming): number | null {
  if (!timing.picStructPresent) return null;
  for (const nal of splitAnnexB(au)) {
    if ((nal[0] & 0x1f) !== NAL_SEI) continue;
    const payload = seiPayload(nal, SEI_PIC_TIMING);
    if (!payload) continue;
    try {
      const r = new ExpGolomb(payload);
      if (timing.hrdPresent) r.u(timing.cpbRemovalDelayBits + timing.dpbOutputDelayBits);
      return r.u(4);
    } catch (err) {
      if (err instanceof ParseError) return null;
      throw err;
    }
  }
  return null;
}

/**
 * pic_parameter_set_id (H.264 §7.3.2.2) of a PPS NAL unit with its header, or null when it is too short to hold one.
 * @internal
 */
export function avcPpsId(pps: Uint8Array): number | null {
  try {
    return new ExpGolomb(unescapeRbsp(pps.subarray(1))).ue();
  } catch (err) {
    if (err instanceof ParseError) return null;
    throw err;
  }
}

function skipScalingList(r: ExpGolomb, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + r.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

class ExpGolomb {
  private bit = 0;
  constructor(private readonly data: Uint8Array) {}

  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.bit >> 3;
      if (byte >= this.data.length) throw new ParseError('H.264 SPS is truncated');
      v = v * 2 + ((this.data[byte] >> (7 - (this.bit & 7))) & 1);
      this.bit++;
    }
    return v;
  }

  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) {
      if (++zeros > 31) throw new ParseError('H.264 SPS has an invalid Exp-Golomb code');
    }
    return 2 ** zeros - 1 + this.u(zeros);
  }

  se(): number {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -k / 2;
  }
}

/**
 * Scans one H.264 access unit in Annex B form for its key frame, IDR, SPS and PPS NAL units, and strips MVC units.
 * @internal
 */
export function analyzeAvc(data: Uint8Array): AccessUnitInfo {
  const nals = splitAnnexB(data);
  let idr = false;
  let recovery = false;
  let sps: Uint8Array | null = null;
  const pps: Uint8Array[] = [];
  let hasMvc = false;
  for (const nal of nals) {
    const type = nal[0] & 0x1f;
    if (MVC_TYPES.has(type)) {
      hasMvc = true;
    } else if (type === NAL_IDR) {
      idr = true;
    } else if (type === NAL_SPS) {
      sps ??= nal;
    } else if (type === NAL_PPS) {
      pps.push(nal);
    } else if (type === NAL_SEI && seiHasRecoveryPoint(nal)) {
      recovery = true;
    }
  }
  const out = hasMvc ? joinAnnexB(nals.filter((n) => !MVC_TYPES.has(n[0] & 0x1f))) : data;
  return { key: idr || recovery, idr, sps, pps, data: out };
}

function seiHasRecoveryPoint(nal: Uint8Array): boolean {
  return seiPayload(nal, SEI_RECOVERY_POINT) !== null;
}

/** The first payload of `wanted` type in an SEI NAL unit (with its header), emulation prevention removed; null when none. */
function seiPayload(nal: Uint8Array, wanted: number): Uint8Array | null {
  const rbsp = unescapeRbsp(nal.subarray(1));
  let i = 0;
  while (i < rbsp.length && rbsp[i] !== 0x80) {
    let type = 0;
    while (rbsp[i] === 0xff) {
      type += 255;
      i++;
    }
    type += rbsp[i++];
    let size = 0;
    while (rbsp[i] === 0xff) {
      size += 255;
      i++;
    }
    size += rbsp[i++];
    if (type === wanted) return rbsp.subarray(i, i + size);
    i += size;
  }
  return null;
}
