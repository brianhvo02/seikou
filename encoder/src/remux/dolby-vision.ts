// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Dolby Vision in a remux's one HEVC track: a UHD disc's enhancement layer merged into the base layer's access units,
 * and the `dvcC` configuration record the track carries as a block addition mapping.
 */
import { joinAnnexB, splitAnnexB } from '@seikou/bdmv/codecs/nal';
import { foldPts } from '../plan/timing';
import { RemuxUnsupportedError } from './cut';

// The layout is the one Dolby's "Dolby Vision Streams Within the ISO Base Media File Format" describes for a dual-layer
// stream in one track, and the one MakeMKV and dovi_tool write into Matroska: each access unit holds the base layer's
// NAL units, then each of the enhancement layer's NAL units wrapped whole (its own two-byte header included) in one NAL
// unit of type 63 (UNSPEC63, header 0x7e 0x01: forbidden_zero_bit 0, type 63, nuh_layer_id 0, temporal id plus one 1),
// then the RPU, a NAL unit of type 62 (UNSPEC62, header 0x7c 0x01), as it is. A base-layer decoder ignores both types,
// which H.265 leaves unspecified. The layer's access unit delimiters are left out, as the base layer's are.
//
// Emulation prevention: a NAL unit's bytes after its header are already escaped, and its second header byte is never
// zero (nuh_temporal_id_plus1 is at least 1), so the wrapper's 0x7e 0x01 followed by the wrapped unit contains no
// 00 00 0x run that would need another escape. The packets are length-prefixed anyway, so no start code is looked for
// inside them; the Annex B form here is only the unit's form until `hevcSample` turns it into lengths.

/** NAL unit type of a Dolby Vision RPU (UNSPEC62). */
export const RPU_NAL_TYPE = 62;
/** NAL unit type that wraps one enhancement-layer NAL unit (UNSPEC63). */
const EL_WRAP_TYPE = 63;
/** The wrapper's NAL unit header: type 63, layer 0, temporal id plus one 1. */
const EL_WRAP_HEADER = [(EL_WRAP_TYPE << 1) & 0x7e, 0x01] as const;
/** H.265 access unit delimiter. */
const NAL_AUD = 35;

/** The `BlockAddIDType` of a `dvcC` block addition mapping: the four characters `dvcC`. */
export const DVCC_ID_TYPE = 0x64766343;

const nalType = (nal: Uint8Array): number => (nal[0]! >> 1) & 0x3f;

/** One access unit of a base layer as `mergeEnhancement` reads it: its Annex B bytes and its 90 kHz times. */
export interface BaseLayerUnit {
  /** 90 kHz presentation time. */
  pts90: number;
  /** 90 kHz decoding time (the PTS when the PES carries none). */
  dts90: number;
  /** The access unit, Annex B. */
  data: Uint8Array;
}

/** One access unit of an enhancement layer: an HEVC picture and its RPU, Annex B, with the base picture's times. */
export interface EnhancementUnit {
  /** 90 kHz presentation time, the base picture's. */
  pts90: number;
  /** 90 kHz decoding time, the base picture's (the PTS when the PES carries none). */
  dts90: number;
  /** The access unit, Annex B. */
  data: Uint8Array;
}

/** Whether an Annex B access unit carries a Dolby Vision RPU (a NAL unit of type 62). */
export function hasRpu(annexB: Uint8Array): boolean {
  return splitAnnexB(annexB).some((nal) => nalType(nal) === RPU_NAL_TYPE);
}

/** An enhancement-layer access unit as the NAL units that follow the base layer's: wrapped in type 63, the RPU as it is, AUDs left out. */
function layerNals(annexB: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const nal of splitAnnexB(annexB)) {
    const type = nalType(nal);
    if (type === NAL_AUD) continue;
    if (type === RPU_NAL_TYPE) {
      out.push(nal);
      continue;
    }
    const wrapped = new Uint8Array(2 + nal.length);
    wrapped.set(EL_WRAP_HEADER);
    wrapped.set(nal, 2);
    out.push(wrapped);
  }
  return out;
}

/**
 * `base` (one segment's base-layer units, in decode order) with each unit's enhancement-layer picture from `el` (the
 * layer's units, in decode order) appended: the layer's NAL units wrapped in type 63 and its RPU (type 62) as it is,
 * in the layer's order, its access unit delimiters left out. The two layers have the same pictures in the same
 * decode order with the same PTS and DTS, so they are paired in step: layer pictures decoded before the first base
 * unit are skipped (the layer is read from a little earlier), and any left after the last base unit are left unread.
 * A base unit whose layer picture is not next throws `RemuxUnsupportedError` `Dolby Vision enhancement layer is
 * missing a picture at <where(pts)>.`, and a layer picture between two paired ones that matches no base unit throws
 * `Dolby Vision enhancement layer has a picture with no base picture at <where(pts)>.`, `where` naming a 90 kHz PTS
 * as the remux's other refusals name a time. Returning the merged units returns `el` too.
 */
export async function* mergeEnhancement<U extends BaseLayerUnit>(
  base: AsyncIterable<U>,
  el: AsyncIterable<EnhancementUnit>,
  where: (pts90: number) => string,
): AsyncGenerator<U> {
  const layer = el[Symbol.asyncIterator]();
  let next: EnhancementUnit | null | undefined;
  const pull = async (): Promise<EnhancementUnit | null> => {
    if (next === undefined) {
      const r = await layer.next();
      next = r.done ? null : r.value;
    }
    return next;
  };
  let paired = false;
  try {
    for await (const unit of base) {
      let candidate = await pull();
      while (candidate !== null && foldPts(candidate.dts90 - unit.dts90) < 0) {
        if (paired) throw new RemuxUnsupportedError(`Dolby Vision enhancement layer has a picture with no base picture at ${where(candidate.pts90)}.`);
        next = undefined;
        candidate = await pull();
      }
      if (candidate === null || candidate.dts90 !== unit.dts90 || candidate.pts90 !== unit.pts90) {
        if (candidate !== null && candidate.dts90 === unit.dts90) {
          throw new RemuxUnsupportedError(`Dolby Vision enhancement layer has a picture with no base picture at ${where(candidate.pts90)}.`);
        }
        throw new RemuxUnsupportedError(`Dolby Vision enhancement layer is missing a picture at ${where(unit.pts90)}.`);
      }
      next = undefined;
      paired = true;
      yield { ...unit, data: joinUnit(unit.data, layerNals(candidate.data)) };
    }
  } finally {
    await layer.return?.();
  }
}

/** An Annex B unit with `nals` appended, each behind a 4-byte start code. */
function joinUnit(data: Uint8Array, nals: readonly Uint8Array[]): Uint8Array {
  const tail = joinAnnexB(nals);
  const out = new Uint8Array(data.length + tail.length);
  out.set(data);
  out.set(tail, data.length);
  return out;
}

/**
 * Dolby's "Dolby Vision Profiles and Levels" table: each level's highest pixel rate (luma samples a second) and widest
 * picture. Level 1 is 1280x720 at 24 fps, 3 1920x1080 at 24, 5 1920x1080 at 60, 6 3840x2160 at 24, 9 3840x2160 at
 * 60, 10 3840x2160 at 120; 11 is 7680x4320 at 30, the same rate as 10 told apart by its width, 12 7680x4320 at 60 and
 * 13 7680x4320 at 120.
 */
const LEVELS: readonly (readonly [level: number, maxPixelRate: number, maxWidth: number])[] = [
  [1, 22_118_400, 3840],
  [2, 27_648_000, 3840],
  [3, 49_766_400, 3840],
  [4, 62_208_000, 3840],
  [5, 124_416_000, 3840],
  [6, 199_065_600, 3840],
  [7, 248_832_000, 3840],
  [8, 398_131_200, 3840],
  [9, 497_664_000, 3840],
  [10, 995_328_000, 3840],
  [11, 995_328_000, 7680],
  [12, 1_990_656_000, 7680],
  [13, 3_981_312_000, 7680],
];

/**
 * The lowest Dolby Vision level whose pixel rate and width hold `width` × `height` at `fpsNum`/`fpsDen` frames a
 * second; 13 for a picture beyond every level. Below level 11 the table's width limits are read as 3840, the widest
 * picture those levels' examples have.
 */
function dolbyVisionLevel(width: number, height: number, fpsNum: number, fpsDen: number): number {
  const rate = (width * height * fpsNum) / fpsDen;
  return LEVELS.find(([, maxRate, maxWidth]) => rate <= maxRate && width <= maxWidth)?.[0] ?? 13;
}

/** H.273 transfer characteristics of a profile 8 base layer, by the `dv_bl_signal_compatibility_id` that says it. */
const PROFILE_8_COMPATIBILITY: Readonly<Record<number, number>> = {
  /** SMPTE ST 2084 (PQ): HDR10, profile 8.1. */
  16: 1,
  /** BT.709: SDR, profile 8.2. */
  1: 2,
  /** ARIB STD-B67 (HLG): profile 8.4. */
  18: 4,
};

/**
 * The 24-byte `dvcC` record (Dolby's `DOVIDecoderConfigurationRecord`): `dv_version_major` 1, `dv_version_minor` 0,
 * `dv_profile` (7 bits), `dv_level` (6 bits, the lowest level of Dolby's table whose pixel rate and width hold the
 * picture), `rpu_present_flag` 1, `el_present_flag` from `el`, `bl_present_flag` 1, `dv_bl_signal_compatibility_id`
 * (4 bits: 6, the Blu-ray base layer, for profile 7; for profile 8 from the base layer's H.273 `transfer`, 1 for PQ
 * (16), 2 for BT.709 (1) and 4 for HLG (18), 0, none, for any other or none given), then 28 reserved bits and four
 * reserved 32-bit words, all zero.
 */
export function dolbyVisionConfig(o: { profile: 7 | 8; width: number; height: number; fpsNum: number; fpsDen: number; el: boolean; transfer?: number }): Uint8Array {
  const out = new Uint8Array(24);
  out[0] = 1;
  out[1] = 0;
  const level = dolbyVisionLevel(o.width, o.height, o.fpsNum, o.fpsDen);
  const compatibility = o.profile === 7 ? 6 : (o.transfer === undefined ? undefined : PROFILE_8_COMPATIBILITY[o.transfer]) ?? 0;
  // 7 + 6 + 1 + 1 + 1 + 4 = 20 bits, then 4 of the 28 reserved bits, in bytes 2 to 4.
  const bits = (o.profile << 13) | (level << 7) | (1 << 6) | ((o.el ? 1 : 0) << 5) | (1 << 4) | compatibility;
  out[2] = (bits >> 12) & 0xff;
  out[3] = (bits >> 4) & 0xff;
  out[4] = (bits << 4) & 0xf0;
  return out;
}
