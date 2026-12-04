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

/** One unit of a stream being muxed: a picture with the headers before it, or an audio frame. */
export interface MuxUnit {
  readonly data: Uint8Array;
  /** When it is shown or heard, in 90 kHz ticks from the stream's start. */
  readonly pts: number;
  /** When it is decoded, where that differs (a picture shown after a later one in the stream). */
  readonly dts?: number;
}

/** One elementary stream of a track being muxed. */
export interface MuxStream {
  /** 0xE0 for the video, 0xC0 or 0xC1 for audio. */
  readonly id: number;
  readonly units: readonly MuxUnit[];
}

/** How `muxSystemStream` lays a track out. */
export interface MuxOptions {
  /** The first pack's clock; 36,000 as measured. */
  readonly startScr?: number;
  /** Ticks between sectors: 1200 for a Video CD (75 a second), 600 for a Super Video CD (150 a second). */
  readonly scrStep?: number;
  /** Ticks from the first pack's clock to the streams' start, and how far ahead of its decoding time a unit is sent; 36,000 (0.4 s). */
  readonly delay?: number;
  /** MPEG-2 packs and packets (a Super Video CD) in place of MPEG-1. */
  readonly mpeg2?: boolean;
  /** Write a pack of padding where nothing is due (a Video CD: constant rate); without it the clock jumps. */
  readonly fill?: boolean;
  /** The exact count of packs to write, padding at the end; an error when the streams need more. */
  readonly sectors?: number;
  readonly muxRate?: number;
}

/** What `muxSystemStream` wrote. */
export interface MuxedTrack {
  /** One pack of 2324 bytes per sector. */
  readonly packs: Uint8Array[];
  /** The packs in which a picture with a sequence header starts (it starts the pack's packet): where playback can start. */
  readonly keys: number[];
}

/** An MPEG-2 pack header: 14 bytes, the clock's extension zero, no stuffing. */
function mpeg2PackHeader(scr: number, muxRate: number): number[] {
  const high = Math.floor(scr / 2 ** 30) & 7;
  const low = scr % 2 ** 30;
  return [
    0, 0, 1, 0xba,
    0x40 | (high << 3) | 0x04 | ((low >> 28) & 3), (low >> 20) & 0xff, (((low >> 15) & 0x1f) << 3) | 0x04 | ((low >> 13) & 3), (low >> 5) & 0xff, ((low & 0x1f) << 3) | 0x04, 0x01,
    (muxRate >> 14) & 0xff, (muxRate >> 6) & 0xff, ((muxRate & 0x3f) << 2) | 3, 0xf8,
  ];
}

/** The bytes of an elementary packet's header after its length field. */
function packetHead(mpeg2: boolean, video: boolean, pts: number | undefined, dts: number | undefined): number[] {
  const both = pts !== undefined && dts !== undefined && dts !== pts;
  const times = pts === undefined ? [] : both ? [...stamp(3, pts), ...stamp(1, dts!)] : stamp(2, pts);
  if (mpeg2) return [0x80, pts === undefined ? 0x00 : both ? 0xc0 : 0x80, times.length, ...times];
  const std = video ? [0x60, 0x2e] : [0x40, 0x20];
  return pts === undefined ? [...std, 0x0f] : [...std, ...times];
}

/** An MPEG-1 system header's body for `streams`: the rate bound, the stream counts and a buffer size per stream. */
function systemHeader(streams: readonly MuxStream[], muxRate: number): Uint8Array {
  const audio = streams.filter((s) => s.id < 0xe0).length;
  const out = [0x80 | ((muxRate >> 15) & 0x7f), (muxRate >> 7) & 0xff, ((muxRate & 0x7f) << 1) | 1, audio << 2, 0x20 | (streams.length - audio), 0xff];
  for (const s of streams) out.push(s.id, ...(s.id >= 0xe0 ? [0xe0, 0x2e] : [0xc0, 0x20]));
  return new Uint8Array(out);
}

/**
 * Muxes elementary streams into a track's packs, one per sector, as a Video CD's are: the pack clock advances by one
 * step per sector, a pack carries one packet of the stream whose next unit is decoded soonest (sent no more than
 * `delay` ahead), and a packet's times are those of the first unit that starts in it. A picture with a sequence
 * header always starts a packet. Throws when a unit would arrive after its decoding time ("late").
 */
export function muxSystemStream(streams: readonly MuxStream[], options: MuxOptions = {}): MuxedTrack {
  const start = options.startScr ?? 36_000;
  const step = options.scrStep ?? 1200;
  const delay = options.delay ?? 36_000;
  const mpeg2 = options.mpeg2 ?? false;
  const fill = options.fill ?? true;
  const muxRate = options.muxRate ?? VCD_MUX_RATE;
  const base = start + delay;
  const state = streams.map((stream) => ({ stream, unit: 0, offset: 0 }));
  const due = (s: (typeof state)[number]): number => base + (s.stream.units[s.unit]!.dts ?? s.stream.units[s.unit]!.pts);
  const isKey = (u: MuxUnit): boolean => u.data[0] === 0 && u.data[1] === 0 && u.data[2] === 1 && u.data[3] === 0xb3;
  const end = base + Math.max(0, ...streams.flatMap((s) => s.units.map((u) => u.pts)));
  const packs: Uint8Array[] = [];
  const keys: number[] = [];

  for (let slot = 0; ; slot++) {
    const scr = start + slot * step;
    const waiting = state.filter((s) => s.unit < s.stream.units.length);
    if (waiting.length === 0 && (options.sectors !== undefined ? packs.length >= options.sectors : !fill || scr >= end)) break;
    const next = waiting.filter((s) => due(s) - scr <= delay).sort((a, b) => due(a) - due(b))[0];
    if (!next && !fill) continue;

    const pack = new Uint8Array(2324);
    const head = mpeg2 ? mpeg2PackHeader(scr, muxRate) : [0, 0, 1, 0xba, ...stamp(2, scr), 0x80 | ((muxRate >> 15) & 0x7f), (muxRate >> 7) & 0xff, ((muxRate & 0x7f) << 1) | 1];
    pack.set(head);
    let at = head.length;
    if (packs.length === 0 && !mpeg2) {
      const header = mpeg1Packet({ id: 0xbb, data: systemHeader(streams, muxRate) });
      pack.set(header, at);
      at += header.length;
    }
    if (next) {
      const { stream } = next;
      const video = stream.id >= 0xe0;
      const units = stream.units;
      // the unit whose times the packet states: the one at its start, or the first to start within it
      const stamped = packetHead(mpeg2, video, 0, video ? 1 : undefined).length;
      const room = pack.length - at - 6 - stamped;
      let first = next.offset === 0 ? next.unit : -1;
      if (first < 0 && units[next.unit]!.data.length - next.offset < room && next.unit + 1 < units.length && !isKey(units[next.unit + 1]!)) first = next.unit + 1;
      const unit = first >= 0 ? units[first]! : undefined;
      const packetHeader = packetHead(mpeg2, video, unit && base + unit.pts, unit && video ? base + (unit.dts ?? unit.pts) : undefined);
      // with no unit starting, the packet ends with the unit it continues: no unit starts unstamped
      let left = unit ? pack.length - at - 6 - packetHeader.length : Math.min(pack.length - at - 6 - packetHeader.length, units[next.unit]!.data.length - next.offset);
      const parts: Uint8Array[] = [];
      while (left > 0 && next.unit < units.length) {
        const current = units[next.unit]!;
        if (next.offset === 0 && isKey(current)) {
          if (parts.length > 0) break;
          keys.push(packs.length);
        }
        const take = Math.min(left, current.data.length - next.offset);
        parts.push(current.data.subarray(next.offset, next.offset + take));
        left -= take;
        next.offset += take;
        if (next.offset === current.data.length) {
          if (scr > base + (current.dts ?? current.pts)) throw new Error(`stream 0x${stream.id.toString(16)} unit ${next.unit} arrives late: the sectors cannot carry these streams`);
          next.unit++;
          next.offset = 0;
        }
      }
      const size = parts.reduce((n, p) => n + p.length, 0);
      const length = packetHeader.length + size;
      pack.set([0, 0, 1, stream.id, length >> 8, length & 0xff, ...packetHeader], at);
      at += 6 + packetHeader.length;
      for (const part of parts) {
        pack.set(part, at);
        at += part.length;
      }
    }
    const spare = pack.length - at;
    if (spare >= 7) pack.set(mpeg1Packet({ id: 0xbe, data: new Uint8Array(spare - 6).fill(0xff) }), at);
    packs.push(pack);
    if (options.sectors !== undefined && packs.length > options.sectors) throw new Error(`the streams need more than ${options.sectors} sectors`);
  }
  return { packs, keys };
}

/**
 * An MPEG-1 or MPEG-2 video stream as units, one per picture with the sequence and group headers before it, timed
 * `frameTicks` apart: decoded in stream order, shown in the order the pictures' temporal references give within
 * their group (one picture later than decoded when the stream has B pictures).
 */
export function pictureUnits(stream: Uint8Array, frameTicks: number): MuxUnit[] {
  const starts: Array<{ at: number; picture: number; group: boolean }> = [];
  let headerAt = -1;
  let group = false;
  for (let i = 0; i + 5 < stream.length; i++) {
    if (stream[i] !== 0 || stream[i + 1] !== 0 || stream[i + 2] !== 1) continue;
    const code = stream[i + 3]!;
    if ((code === 0xb3 || code === 0xb8) && headerAt < 0) headerAt = i;
    if (code === 0xb8) group = true;
    if (code === 0x00) {
      starts.push({ at: headerAt >= 0 ? headerAt : i, picture: i, group });
      headerAt = -1;
      group = false;
    }
  }
  const type = (s: { picture: number }): number => (stream[s.picture + 5]! >> 3) & 7;
  const reorder = starts.some((s) => type(s) === 3) ? 1 : 0;
  let groupBase = 0;
  return starts.map((s, n) => {
    if (s.group) groupBase = n;
    const reference = (stream[s.picture + 4]! << 2) | (stream[s.picture + 5]! >> 6);
    return { data: stream.subarray(s.at, n + 1 < starts.length ? starts[n + 1]!.at : stream.length), pts: (groupBase + reference + reorder) * frameTicks, dts: n * frameTicks };
  });
}

const LAYER2_KBIT = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const LAYER2_RATES = [44_100, 48_000, 32_000];

/** An MPEG-1 Layer II stream as units, one per frame of 1152 samples. */
export function layer2Units(stream: Uint8Array): MuxUnit[] {
  const out: MuxUnit[] = [];
  for (let at = 0; at + 4 <= stream.length; ) {
    if (stream[at] !== 0xff || (stream[at + 1]! & 0xfe) !== 0xfc) throw new Error(`no Layer II frame at byte ${at}`);
    const rate = LAYER2_RATES[(stream[at + 2]! >> 2) & 3]!;
    const size = Math.floor((144_000 * LAYER2_KBIT[stream[at + 2]! >> 4]!) / rate) + ((stream[at + 2]! >> 1) & 1);
    out.push({ data: stream.subarray(at, at + size), pts: Math.round((out.length * 1152 * 90_000) / rate) });
    at += size;
  }
  return out;
}
