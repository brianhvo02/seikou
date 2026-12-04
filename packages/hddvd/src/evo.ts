// SPDX-License-Identifier: LGPL-3.0-or-later
// The streams of an HD DVD's EVO file: an MPEG-2 program stream in 2048-byte packs, with the stream ids FORMAT.md
// lists. Original code; the pack and PES parsing is shared with the DVD reader.
import { pesPackets } from '@seikou/dvd/ps/pack';

/** The size of a pack. @internal */
export const EVO_PACK = 2048;

/** The private stream 1 sub-id of audio stream number 1; stream n is this plus n − 1. @internal */
export const AUDIO_SUB_ID = 0xc0;
/** The private stream 1 sub-id of subtitle stream number 1. @internal */
export const SUBPICTURE_SUB_ID = 0x20;

/** A video codec an EVO carries. @internal */
export type EvoVideoCodec = 'vc1' | 'avc' | 'mpeg2';
/**
 * An audio codec an EVO carries: `ddplus` is Dolby Digital or Dolby Digital Plus (the frames say which).
 * @internal
 */
export type EvoAudioCodec = 'ddplus' | 'truehd' | 'dts';

/**
 * One piece of an EVO, in file order. Time stamps are 90 kHz ticks, null when the packet has none; `pack` is the
 * number of the pack it came from.
 * - `video`: one PES payload of the main video. Its edges are not picture edges. `codec` is null for MPEG-2 or AVC
 *   video (stream ids 0xE0 to 0xEF) until a packet starting with a sequence header or an access unit delimiter
 *   has been seen.
 * - `audio`: one PES payload of an audio stream, the sub-id and its header removed.
 * - `subpicture`: one piece of a subtitle unit, the sub-id removed; a unit starts at a piece with a time stamp.
 * - `nav`: a unit's navigation pack: the unit's start time and size, and the clip's first start time and end time.
 * - `unknown`: a packet of a stream this reader does not play (a second video, a stream id it has no source for).
 * @internal
 */
export type EvoPacket =
  | { readonly kind: 'video'; readonly codec: EvoVideoCodec | null; readonly pts: number | null; readonly dts: number | null; readonly pack: number; readonly data: Uint8Array }
  | { readonly kind: 'audio'; readonly subId: number; readonly codec: EvoAudioCodec; readonly pts: number | null; readonly pack: number; readonly data: Uint8Array }
  | { readonly kind: 'subpicture'; readonly subId: number; readonly pts: number | null; readonly pack: number; readonly data: Uint8Array }
  | { readonly kind: 'nav'; readonly pack: number; readonly startPts: number; readonly packs: number; readonly clipStartPts: number; readonly clipEndPts: number }
  | { readonly kind: 'unknown'; readonly id: number; readonly subId: number | null; readonly pack: number };

/** The stream id extension of the main VC-1 video. */
const VC1_MAIN = 0x55;

const u32 = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

/** MPEG-2 or AVC, from a payload that starts with a sequence header or with an access unit delimiter or SPS. */
function sniff(data: Uint8Array): EvoVideoCodec | null {
  let at = 0;
  while (at < data.length && data[at] === 0) at++;
  if (at < 2 || data[at] !== 1 || at + 1 >= data.length) return null;
  const code = data[at + 1]!;
  if (code === 0xb3) return 'mpeg2';
  const nal = code & 0x1f;
  return (code & 0x80) === 0 && (nal === 9 || nal === 7) ? 'avc' : null;
}

/**
 * Splits EVO packs into their streams' packets. It keeps nothing between packs but which codec each 0xE0 to 0xEF
 * video stream turned out to be, so reading may start at any unit.
 * @internal
 */
export class EvoReader {
  private readonly videoCodecs = new Map<number, EvoVideoCodec>();

  /**
   * The packets of `packs`, a run of whole packs whose first is pack number `firstPack` of the file. A trailing
   * partial pack is ignored, as is anything that is not a pack; nothing throws.
   */
  push(packs: Uint8Array, firstPack: number): EvoPacket[] {
    const out: EvoPacket[] = [];
    for (let i = 0; (i + 1) * EVO_PACK <= packs.length; i++) {
      this.pack(packs.subarray(i * EVO_PACK, (i + 1) * EVO_PACK), firstPack + i, out);
    }
    return out;
  }

  private pack(pack: Uint8Array, number: number, out: EvoPacket[]): void {
    let startPts: number | null = null;
    for (const packet of pesPackets(pack)) {
      const { id, body, end, payload } = packet;
      if (id === 0xbb || id === 0xbe) continue;
      if (id === 0xbf) {
        const subId = end > body ? pack[body]! : null;
        if (subId === 0x04 && end - body >= 7) startPts = u32(pack, body + 3);
        else if (subId === 0x01 && end - body >= 53 && startPts !== null) {
          out.push({ kind: 'nav', pack: number, startPts, packs: u32(pack, body + 9) + 1, clipStartPts: u32(pack, body + 45), clipEndPts: u32(pack, body + 49) });
        } else if (subId !== 0x00) out.push({ kind: 'unknown', id, subId, pack: number });
        continue;
      }
      if (!packet.valid) continue;
      const pts = packet.pts ?? null;
      if (id === 0xfd) {
        if (packet.extension === VC1_MAIN) {
          out.push({ kind: 'video', codec: 'vc1', pts, dts: packet.dts ?? null, pack: number, data: pack.slice(payload, end) });
        } else out.push({ kind: 'unknown', id, subId: packet.extension ?? null, pack: number });
        continue;
      }
      if (id >= 0xe0 && id <= 0xef) {
        const data = pack.slice(payload, end);
        let codec = this.videoCodecs.get(id) ?? null;
        if (codec === null) {
          codec = sniff(data);
          if (codec) this.videoCodecs.set(id, codec);
        }
        out.push({ kind: 'video', codec, pts, dts: packet.dts ?? null, pack: number, data });
        continue;
      }
      if (id !== 0xbd) {
        out.push({ kind: 'unknown', id, subId: null, pack: number });
        continue;
      }
      if (payload >= end) continue;
      const subId = pack[payload]!;
      if (subId >= 0x20 && subId <= 0x3f) {
        out.push({ kind: 'subpicture', subId, pts, pack: number, data: pack.slice(payload + 1, end) });
        continue;
      }
      // Audio: the sub-id, a frame count and a 16-bit pointer to the first frame; TrueHD has one byte more.
      let codec: EvoAudioCodec | null = null;
      let header = 4;
      if (subId >= 0xc0 && subId <= 0xcf) codec = 'ddplus';
      else if (subId >= 0xb0 && subId <= 0xbf) [codec, header] = ['truehd', 5];
      else if ((subId >= 0x88 && subId <= 0x8f) || (subId >= 0x98 && subId <= 0x9f)) codec = 'dts';
      if (codec === null) out.push({ kind: 'unknown', id, subId, pack: number });
      else if (payload + header < end) out.push({ kind: 'audio', subId, codec, pts, pack: number, data: pack.slice(payload + header, end) });
    }
  }
}
