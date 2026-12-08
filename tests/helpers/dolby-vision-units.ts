// SPDX-License-Identifier: LGPL-3.0-or-later
import { encodeHevcOpenGop } from '../../scripts/x265';

/** A base-layer unit's times, which the enhancement layer's unit for the same picture copies. */
export interface BaseLayerTiming {
  /** 90 kHz presentation time. */
  pts: number;
  /** 90 kHz decoding time (default: the PTS). */
  dts?: number;
}

/** One enhancement-layer access unit: an HEVC picture followed by its RPU NAL unit. */
export interface EnhancementUnit {
  pts: number;
  dts?: number;
  payload: Uint8Array;
}

/** The size of a profile 7 enhancement layer under a 1920x1080 base: a quarter of the picture. */
const EL_SIZE = '960x540';
const FRAME_TICKS_90K = 3750;
const elCache = new Map<number, Uint8Array[]>();

/**
 * A Dolby Vision enhancement layer for `baseUnits` (in decode order, as made by `encodeHevcOpenGop`): one picture per
 * base picture with the same PTS and DTS, each a real x265 Main10 access unit (a quarter-size encode with the same
 * picture order) followed by a hand-built RPU NAL unit (type 62, `rpuNal`). `missing` drops the units of those base
 * indices; `extra` adds, after each of those indices, a copy of that unit half a frame later, which no base picture
 * matches. Runs ffmpeg (libx265) once per stream length.
 */
export function dolbyVisionEl(baseUnits: readonly BaseLayerTiming[], o: { missing?: number[]; extra?: number[] } = {}): EnhancementUnit[] {
  const pictures = elPictures(baseUnits);
  const missing = new Set(o.missing ?? []);
  const extra = new Set(o.extra ?? []);
  const out: EnhancementUnit[] = [];
  baseUnits.forEach((base, i) => {
    const payload = concat(pictures[i], rpuNal(i));
    if (!missing.has(i)) out.push({ pts: base.pts, dts: base.dts, payload });
    if (extra.has(i)) out.push({ pts: base.pts + FRAME_TICKS_90K / 2, dts: (base.dts ?? base.pts) + 1, payload });
  });
  return out;
}

/** The x265 pictures of the layer, checked to come in the base layer's picture order. */
function elPictures(baseUnits: readonly BaseLayerTiming[]): Uint8Array[] {
  const n = baseUnits.length;
  let pictures = elCache.get(n);
  const el = pictures ? null : encodeHevcOpenGop(n, { size: EL_SIZE, startPts: 0, kbps: 60, source: 'smptebars' });
  if (el) {
    const order = (ptss: readonly number[]): string => ptss.map((p) => [...ptss].sort((a, b) => a - b).indexOf(p)).join(',');
    if (order(el.map((u) => u.pts)) !== order(baseUnits.map((u) => u.pts))) {
      throw new Error('dolbyVisionEl: the base layer is not in the picture order of encodeHevcOpenGop');
    }
    pictures = el.map((u) => u.payload);
    elCache.set(n, pictures);
  }
  return pictures!;
}

/** RPU NAL header: forbidden_zero_bit 0, nal_unit_type 62 (UNSPEC62), nuh_layer_id 0, nuh_temporal_id_plus1 1. */
const RPU_NAL_HEADER = [0x7c, 0x01];
/** `rpu_nal_prefix`, the first byte of every RPU. */
const RPU_PREFIX = 0x19;

/**
 * A Dolby Vision RPU NAL unit (Annex B start code, header, emulation prevention applied) with a made-up payload. The
 * RPU data header follows the published Dolby Vision RPU syntax as far as a header needs to be plausible for profile 7
 * (a 10-bit base and enhancement layer with a residual, a 12-bit VDR): `rpu_type` 2, `rpu_format` 18, then the
 * sequence info, `vdr_dm_metadata_present_flag`, `use_prev_vdr_rpu_flag` 0 and `vdr_rpu_id`. The mapping and display
 * management data after it are filler (a byte from `index`, so each picture's RPU differs), then the RPU's CRC-32
 * and the 0x80 terminator. Nothing in the remux decodes it.
 */
export function rpuNal(index: number): Uint8Array {
  const bits: number[] = [];
  const u = (n: number, v: number): void => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  const ue = (v: number): void => {
    const code = v + 1;
    const len = 32 - Math.clz32(code);
    u(len - 1, 0);
    u(len, code);
  };
  u(6, 2); // rpu_type
  u(11, 18); // rpu_format
  u(4, 1); // vdr_rpu_profile
  u(4, 0); // vdr_rpu_level
  u(1, 1); // vdr_seq_info_present_flag
  u(1, 0); // chroma_resampling_explicit_filter_flag
  u(2, 0); // coefficient_data_type: fixed point
  ue(23); // coefficient_log2_denom
  u(2, 1); // vdr_rpu_normalized_idc
  u(1, 0); // bl_video_full_range_flag
  ue(2); // bl_bit_depth_minus8
  ue(2); // el_bit_depth_minus8
  ue(4); // vdr_bit_depth_minus8
  u(1, 0); // spatial_resampling_filter_flag
  u(3, 0); // reserved_zero_3bits
  u(1, 1); // el_spatial_resampling_filter_flag: the layer is a quarter of the picture
  u(1, 0); // disable_residual_flag: profile 7 carries a residual
  u(1, 1); // vdr_dm_metadata_present_flag
  u(1, 0); // use_prev_vdr_rpu_flag
  ue(0); // vdr_rpu_id
  while (bits.length % 8 !== 0) bits.push(0);
  const body: number[] = [];
  for (let i = 0; i < bits.length; i += 8) body.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let i = 0; i < 24; i++) body.push(i === 0 ? index & 0xff : 0); // filler for the mapping and DM data
  const crc = crc32Mpeg(Uint8Array.from(body));
  body.push(crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff, 0x80);
  return Uint8Array.from([0, 0, 0, 1, ...RPU_NAL_HEADER, ...emulationPrevented([RPU_PREFIX, ...body])]);
}

/** Inserts H.265 emulation prevention bytes (0x03 after two zero bytes before a byte of 3 or less). */
function emulationPrevented(bytes: readonly number[]): number[] {
  const out: number[] = [];
  let zeros = 0;
  for (const b of bytes) {
    if (zeros >= 2 && b <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out;
}

/** CRC-32/MPEG-2 (polynomial 0x04C11DB7, initial value all ones, no reflection), as `rpu_data_crc32` uses. */
function crc32Mpeg(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
