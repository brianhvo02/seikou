// SPDX-License-Identifier: LGPL-3.0-or-later
// MPEG-1 system stream packs as a Video CD carries them (ISO/IEC 11172-1): one pack of 2324 bytes per sector.
// For tests and the synthetic Video CD.

/** The mux rate every measured Video CD states: 1,411,200 bit/s, in units of 50 bytes a second. */
export const VCD_MUX_RATE = 3528;

/** The five bytes of a 33-bit clock value in 90 kHz ticks, after the four bits `prefix`. */
export function stamp(prefix: number, ticks: number): number[] {
  const high = Math.floor(ticks / 2 ** 30) & 7;
  const low = ticks % 2 ** 30;
  return [(prefix << 4) | (high << 1) | 1, (low >> 22) & 0xff, (((low >> 15) & 0x7f) << 1) | 1, (low >> 7) & 0xff, ((low & 0x7f) << 1) | 1];
}

/** One packet of a pack being built. */
export interface Mpeg1PacketSpec {
  /** The stream id: 0xE0 video, 0xC0 audio, 0xBE padding, 0xBB a system header (its `data` the header's body). */
  readonly id: number;
  readonly data: Uint8Array;
  readonly pts?: number;
  readonly dts?: number;
  /** `FF` bytes before the packet's flags. */
  readonly stuffing?: number;
  /** Write the two-byte buffer field before the times. */
  readonly std?: boolean;
}

/** One packet's bytes: start code, length, and for an elementary stream the MPEG-1 packet header before the data. */
export function mpeg1Packet(spec: Mpeg1PacketSpec): Uint8Array {
  const elementary = spec.id >= 0xc0 && spec.id <= 0xef;
  const head: number[] = [];
  if (elementary) {
    for (let i = 0; i < (spec.stuffing ?? 0); i++) head.push(0xff);
    if (spec.std) head.push(0x60, 0x2e);
    if (spec.pts !== undefined && spec.dts !== undefined) head.push(...stamp(3, spec.pts), ...stamp(1, spec.dts));
    else if (spec.pts !== undefined) head.push(...stamp(2, spec.pts));
    else head.push(0x0f);
  }
  const length = head.length + spec.data.length;
  const out = new Uint8Array(6 + length);
  out.set([0, 0, 1, spec.id, length >> 8, length & 0xff]);
  out.set(head, 6);
  out.set(spec.data, 6 + head.length);
  return out;
}

/** The bytes an elementary packet's header takes before its data. */
export function mpeg1HeaderBytes(spec: Omit<Mpeg1PacketSpec, 'data'>): number {
  return mpeg1Packet({ ...spec, data: new Uint8Array(0) }).length;
}

/**
 * One pack of 2324 bytes: the 12-byte pack header with clock `scr` (90 kHz ticks), the packets, and a padding
 * packet over what is left (zeros when fewer than 7 bytes are).
 */
export function mpeg1Pack(scr: number, packets: readonly Mpeg1PacketSpec[], muxRate = VCD_MUX_RATE): Uint8Array {
  const out = new Uint8Array(2324);
  out.set([0, 0, 1, 0xba, ...stamp(2, scr), 0x80 | ((muxRate >> 15) & 0x7f), (muxRate >> 7) & 0xff, ((muxRate & 0x7f) << 1) | 1]);
  let at = 12;
  for (const spec of packets) {
    const bytes = mpeg1Packet(spec);
    if (at + bytes.length > out.length) throw new Error('the packets do not fit one pack');
    out.set(bytes, at);
    at += bytes.length;
  }
  const left = out.length - at;
  if (left >= 7) out.set(mpeg1Packet({ id: 0xbe, data: new Uint8Array(left - 6).fill(0xff) }), at);
  return out;
}

/** An MPEG-1 sequence header's first bytes: the size, an aspect code and a frame rate code (1: 23.976, 3: 25, 4: 29.97). */
export function sequenceHeader(width: number, height: number, rateCode: number, aspectCode = 12): Uint8Array {
  return new Uint8Array([0, 0, 1, 0xb3, width >> 4, ((width & 0x0f) << 4) | (height >> 8), height & 0xff, (aspectCode << 4) | rateCode, 0x16, 0x76, 0x23, 0x80]);
}

/** A Layer II frame's bytes: 44.1 kHz, 224 kbit/s (731 bytes), stereo or mono, no audio in it. */
export function silentLayer2Frame(mono = false): Uint8Array {
  const out = new Uint8Array(731);
  out.set([0xff, 0xfd, 0xb0, mono ? 0xc0 : 0x00]);
  return out;
}

/** What `stillTrackPacks` writes. */
export interface StillTrackSpec {
  readonly packs: number;
  readonly width?: number;
  readonly height?: number;
  readonly rateCode?: number;
  /** Audio stream ids to carry (every fifth pack, in turn); none by default but 0xC0. */
  readonly audio?: readonly number[];
  /** The clock of the first pack; 36,000 as measured. */
  readonly startScr?: number;
  /** Ticks between packs; 1200 (1/75 s) as measured. */
  readonly scrStep?: number;
}

/**
 * The packs of a track that only looks like one: the pack clocks, the stream ids, a sequence header in the first
 * video packet and audio frame headers are real, the pictures are not. For tests of what reads a track's shape.
 */
export function stillTrackPacks(spec: StillTrackSpec): Uint8Array[] {
  const audio = spec.audio ?? [0xc0];
  const start = spec.startScr ?? 36_000;
  const step = spec.scrStep ?? 1200;
  const out: Uint8Array[] = [];
  let audioTurn = 0;
  for (let i = 0; i < spec.packs; i++) {
    const scr = start + i * step;
    if (i === 0) {
      const data = new Uint8Array(2000);
      data.set(sequenceHeader(spec.width ?? 352, spec.height ?? 240, spec.rateCode ?? 1));
      out.push(mpeg1Pack(scr, [{ id: 0xbb, data: new Uint8Array(12).fill(0x80) }, { id: 0xe0, pts: scr + 27_000, dts: scr + 24_000, data }]));
    } else if (audio.length > 0 && i % 5 === 1) {
      const data = new Uint8Array(731 * 3);
      for (let f = 0; f < 3; f++) data.set(silentLayer2Frame(), f * 731);
      out.push(mpeg1Pack(scr, [{ id: audio[audioTurn++ % audio.length]!, pts: scr + 27_000, data }]));
    } else {
      out.push(mpeg1Pack(scr, [{ id: 0xe0, pts: i % 3 === 0 ? scr + 27_000 : undefined, data: new Uint8Array(2200).fill(0x10) }]));
    }
  }
  return out;
}
