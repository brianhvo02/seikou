// SPDX-License-Identifier: LGPL-3.0-or-later
// The MPEG system stream of a Video CD track: one pack per sector. MPEG-1 packs (ISO/IEC 11172-1) are parsed here;
// a Super Video CD's MPEG-2 packs go through the DVD reader's parser. Original code, written from the measured
// discs (FORMAT.md) and the MPEG-1 packet header as FFmpeg's program stream demuxer documents it.
import { pesPackets, timeStamp } from '@seikou/dvd/ps/pack';
import type { CdSector } from './cd-image';

/**
 * One packet of a track's video or audio stream.
 * @internal
 */
export interface VcdPacket {
  readonly kind: 'video' | 'audio';
  /** The stream id: 0xE0 for the video, 0xC0 or 0xC1 for an audio stream. */
  readonly streamId: number;
  /** The presentation time in 90 kHz ticks; null for a packet that states none. */
  readonly pts: number | null;
  /** The decoding time in 90 kHz ticks; null for a packet that states none. */
  readonly dts: number | null;
  /** The stream's bytes: a view of the sector's data. */
  readonly data: Uint8Array;
  /** The sector of the track the packet's pack is in. */
  readonly sector: number;
  /** The pack's clock in 90 kHz ticks. */
  readonly scr: number;
}

const VIDEO = 0xe0;
const AUDIO_FIRST = 0xc0;
const AUDIO_LAST = 0xc1;

function isPack(data: Uint8Array): boolean {
  return data.length >= 12 && data[0] === 0 && data[1] === 0 && data[2] === 1 && data[3] === 0xba;
}

/**
 * The clock of the pack that starts `data`, in 90 kHz ticks: an MPEG-1 pack's system clock reference or the base of
 * an MPEG-2 pack's; null when the bytes start no pack.
 * @internal
 */
export function packClock(data: Uint8Array): number | null {
  if (!isPack(data)) return null;
  if ((data[4]! & 0xf0) === 0x20) return timeStamp(data, 4);
  if ((data[4]! & 0xc0) !== 0x40) return null;
  const high = (data[4]! >> 3) & 7;
  const low = (((data[4]! & 3) << 28) | (data[5]! << 20) | ((data[6]! >> 3) << 15) | ((data[6]! & 3) << 13) | (data[7]! << 5) | (data[8]! >> 3)) >>> 0;
  return high * 0x4000_0000 + low;
}

/**
 * Turns a track's sectors into its video and audio packets. A sector that is not form 2, holds no pack (the empty
 * sectors at a track's start and end) or is cut short is passed over; within a pack the walk ends at anything that
 * is not a packet. Padding, system headers and private streams are dropped; a video or audio stream other than
 * 0xE0, 0xC0 and 0xC1 is dropped and counted in `skipped`.
 * @internal
 */
export class VcdStreamReader {
  /** Packets of video or audio streams this reader does not deliver. */
  skipped = 0;

  /** The packets of `sectors`, the first of which is sector `firstSector` of its track. */
  push(sectors: readonly CdSector[], firstSector: number): VcdPacket[] {
    const out: VcdPacket[] = [];
    sectors.forEach((sector, i) => {
      if (sector.form !== 2) return;
      const scr = packClock(sector.data);
      if (scr === null) return;
      if ((sector.data[4]! & 0xf0) === 0x20) this.mpeg1(sector.data, firstSector + i, scr, out);
      else this.mpeg2(sector.data, firstSector + i, scr, out);
    });
    return out;
  }

  /** The kind a stream id is delivered as; null (counted, when it is some other video or audio stream) for the rest. */
  private kindOf(id: number): 'video' | 'audio' | null {
    if (id === VIDEO) return 'video';
    if (id >= AUDIO_FIRST && id <= AUDIO_LAST) return 'audio';
    if (id >= 0xc0 && id <= 0xef) this.skipped++;
    return null;
  }

  private mpeg1(data: Uint8Array, sector: number, scr: number, out: VcdPacket[]): void {
    let p = 12;
    while (p + 6 <= data.length) {
      if (data[p] !== 0 || data[p + 1] !== 0 || data[p + 2] !== 1) return;
      const id = data[p + 3]!;
      // a program end code, or a second pack header, which a sector does not hold
      if (id === 0xb9 || id === 0xba) return;
      const end = p + 6 + ((data[p + 4]! << 8) | data[p + 5]!);
      if (end > data.length) return;
      let at = p + 6;
      p = end;
      const kind = this.kindOf(id);
      if (!kind) continue;
      // the MPEG-1 packet header: stuffing, an optional buffer field, then the times or the byte that says none
      while (at < end && data[at] === 0xff) at++;
      if (at < end && (data[at]! & 0xc0) === 0x40) at += 2;
      if (at >= end) return;
      let pts: number | null = null;
      let dts: number | null = null;
      const flags = data[at]!;
      if ((flags & 0xf0) === 0x20 && at + 5 <= end) {
        pts = timeStamp(data, at);
        at += 5;
      } else if ((flags & 0xf0) === 0x30 && at + 10 <= end) {
        pts = timeStamp(data, at);
        dts = timeStamp(data, at + 5);
        at += 10;
      } else if (flags === 0x0f) {
        at += 1;
      } else {
        return;
      }
      out.push({ kind, streamId: id, pts, dts, data: data.subarray(at, end), sector, scr });
    }
  }

  private mpeg2(data: Uint8Array, sector: number, scr: number, out: VcdPacket[]): void {
    for (const packet of pesPackets(data)) {
      if (packet.id < 0xc0 || packet.id > 0xef) continue;
      const kind = this.kindOf(packet.id);
      if (!kind || !packet.valid) continue;
      out.push({ kind, streamId: packet.id, pts: packet.pts ?? null, dts: packet.dts ?? null, data: data.subarray(packet.payload, packet.end), sector, scr });
    }
  }
}
