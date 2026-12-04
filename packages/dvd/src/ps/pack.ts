// SPDX-License-Identifier: LGPL-3.0-or-later
// One 2048-byte pack of an MPEG-2 program stream, split into its PES packets. Shared by the DVD reader and the
// HD DVD one. Original code, from the MPEG-2 Systems pack and PES layouts.

/**
 * One PES packet of a pack. `body` and `end` bound the bytes after the 6-byte packet header. For a stream whose
 * packets carry an MPEG-2 PES header (private stream 1, 0xC0 to 0xEF, and the extended stream id 0xFD), `payload`
 * is where the stream's bytes start and the time stamps are read; for any other id (system header, padding,
 * private stream 2) `payload` equals `body`. A packet whose header is not an MPEG-2 one, or runs past the packet,
 * has `valid` false.
 * @internal
 */
export interface PesPacket {
  /** The stream id (the start code's last byte). */
  readonly id: number;
  /** Offset in the pack of the first byte after the packet's length field. */
  readonly body: number;
  /** Offset in the pack just past the packet. */
  readonly end: number;
  /** Offset in the pack of the stream's bytes. */
  readonly payload: number;
  /** False when a stream that should have a PES header has a malformed one. */
  readonly valid: boolean;
  /** The presentation time stamp, in 90 kHz ticks. */
  readonly pts?: number;
  /** The decoding time stamp, when the packet has one. */
  readonly dts?: number;
  /** The 7-bit stream id extension of an extended stream id (0xFD) packet. */
  readonly extension?: number;
}

/** A 5-byte PES time stamp (33 bits with marker bits) at `at`. @internal */
export function timeStamp(b: Uint8Array, at: number): number {
  const high = (b[at]! >> 1) & 7;
  const low = ((b[at + 1]! << 22) | ((b[at + 2]! >> 1) << 15) | (b[at + 3]! << 7) | (b[at + 4]! >> 1)) >>> 0;
  return high * 0x4000_0000 + low;
}

/** The stream id extension of a PES header at `body` with flags `flags`, or undefined when it has none. */
function streamIdExtension(pack: Uint8Array, body: number, flags: number, payload: number): number | undefined {
  if (!(flags & 0x01)) return undefined;
  let at = body + 3;
  if (flags & 0x80) at += 5;
  if ((flags & 0xc0) === 0xc0) at += 5;
  if (flags & 0x20) at += 6; // ESCR
  if (flags & 0x10) at += 3; // ES rate
  if (flags & 0x08) at += 1; // trick mode
  if (flags & 0x04) at += 1; // additional copy info
  if (flags & 0x02) at += 2; // CRC
  if (at >= payload) return undefined;
  const extension = pack[at++]!;
  if (extension & 0x80) at += 16; // private data
  if (extension & 0x40) at += 1 + (pack[at] ?? 0); // pack header field
  if (extension & 0x20) at += 2; // packet sequence counter
  if (extension & 0x10) at += 2; // P-STD buffer
  if (!(extension & 0x01) || at + 2 > payload) return undefined;
  // A marker bit and the field's length, then the extension flag (0) and the 7-bit id.
  return pack[at + 1]! & 0x80 ? undefined : pack[at + 1]! & 0x7f;
}

/**
 * The PES packets of one pack, in order. Nothing is yielded for bytes that are not an MPEG-2 pack (MPEG-1 packs
 * are not DVD); the walk stops at a program end code, at anything that is not a start code, and at a packet whose
 * length runs past the pack.
 * @internal
 */
export function* pesPackets(pack: Uint8Array): Generator<PesPacket> {
  if (pack[0] !== 0 || pack[1] !== 0 || pack[2] !== 1 || pack[3] !== 0xba) return;
  if ((pack[4]! & 0xc0) !== 0x40) return;
  let p = 14 + (pack[13]! & 7);
  while (p + 6 <= pack.length) {
    if (pack[p] !== 0 || pack[p + 1] !== 0 || pack[p + 2] !== 1) return;
    const id = pack[p + 3]!;
    if (id === 0xb9) return; // program end code
    const body = p + 6;
    const end = body + ((pack[p + 4]! << 8) | pack[p + 5]!);
    if (end > pack.length) return;
    p = end;
    if (id !== 0xbd && id !== 0xfd && (id < 0xc0 || id > 0xef)) {
      yield { id, body, end, payload: body, valid: true };
      continue;
    }
    if (body + 3 > end || (pack[body]! & 0xc0) !== 0x80) {
      yield { id, body, end, payload: end, valid: false };
      continue;
    }
    const flags = pack[body + 1]!;
    const payload = body + 3 + pack[body + 2]!;
    if (payload > end) {
      yield { id, body, end, payload: end, valid: false };
      continue;
    }
    const pts = flags & 0x80 && body + 8 <= end ? timeStamp(pack, body + 3) : undefined;
    const dts = (flags & 0xc0) === 0xc0 && body + 13 <= end ? timeStamp(pack, body + 8) : undefined;
    const extension = id === 0xfd ? streamIdExtension(pack, body, flags, payload) : undefined;
    yield { id, body, end, payload, valid: true, pts, dts, extension };
  }
}
