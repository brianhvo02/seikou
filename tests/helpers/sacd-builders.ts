// SPDX-License-Identifier: LGPL-3.0-or-later
// Builders for the Super Audio CD structures `@seikou/sacd` reads, written to the layouts in
// `packages/sacd/FORMAT.md`: the master table, the master text and an area table, each as bytes, `buildImage` to
// place sectors into an image, and the sound sectors. Original code. `dstPlainFrame` writes a DST frame in its
// not-coded form; that layout (a first byte whose top bit is clear and whose low six bits are zero, then the DSD
// bytes) was learned by reading FFmpeg's DST decoder (`libavcodec/dstdec.c`, LGPL-2.1-or-later); no code was copied.

/** A sector's size in bytes. */
export const SACD_SECTOR = 2048;

/** Where an area's table and its copy lie, and how many sectors the table fills. */
export interface AreaRefSpec {
  /** The table's first sector. */
  readonly table: number;
  /** The copy's first sector. */
  readonly copy: number;
  /** The table's length in sectors. */
  readonly sectors: number;
}

/** What `buildMaster` writes. */
export interface MasterSpec {
  /** The stereo area; omitted for none (its fields are zero). */
  readonly stereo?: AreaRefSpec | null;
  /** The multichannel area; omitted for none. */
  readonly multichannel?: AreaRefSpec | null;
  /** The catalogue number, at bytes 24 to 39 and again at 88 to 103; omitted for a blank one. */
  readonly catalogueNumber?: string;
  /** The first text channel's character set code (default 1). */
  readonly charset?: number;
  /** The signature at the start (default `SACDMTOC`). */
  readonly signature?: string;
}

/** What `buildText` writes: the master text sector. */
export interface TextSpec {
  /** The album title, at the offset in byte 16; omitted for no offset there. */
  readonly albumTitle?: string | null;
  /** The disc title, at the offset in byte 32; omitted for no offset there. */
  readonly discTitle?: string | null;
  /** The signature at the start (default `SACDText`). */
  readonly signature?: string;
}

/** One track of an area table. */
export interface TrackSpec {
  /** The track's start as a frame count (75 to a second), written to the second track list. */
  readonly startFrame: number;
  /** The track's own duration in frames, written to the second track list. */
  readonly frames: number;
  /** The image sector holding the track's first frame, written to the first track list. */
  readonly startSector: number;
  /** The title (an item of type 1); null or omitted writes no text for the track (offset 0). */
  readonly title?: string | null;
  /** Items written before the title, so that the title is not the first item. */
  readonly itemsBefore?: readonly { readonly type: number; readonly text: string }[];
  /** Further items written after the title, as the discs carry (types 2 and 4). */
  readonly otherItems?: readonly { readonly type: number; readonly text: string }[];
}

/** What `buildArea` writes. */
export interface AreaSpec {
  /** Stereo (`TWOCHTOC`) or multichannel (`MULCHTOC`). */
  readonly kind: 'stereo' | 'multichannel';
  /** The frame format at byte 21. */
  readonly frameFormat: number;
  /** The channel count at byte 32. */
  readonly channels: number;
  /** The area's playing time in frames, written at bytes 64 to 66. */
  readonly frames: number;
  /** The first sound sector. */
  readonly soundStart: number;
  /** The last sound sector. */
  readonly soundEnd: number;
  /** The tracks, in order (at most 255). */
  readonly tracks: readonly TrackSpec[];
  /** The sampling rate code at byte 20 (default 4). */
  readonly sampleRateCode?: number;
  /** The text channel's character set code at byte 90 (default 1). */
  readonly charset?: number;
  /** The table's length in sectors (default: as many as the track texts need, at least 8). */
  readonly sectors?: number;
  /** The signature of the first sector (default by kind). */
  readonly signature?: string;
  /** The signature of the first track list's sector (default `SACDTRL1`). */
  readonly trackListSignature?: string;
  /**
   * A DST area's access list: entry i the sector holding the first byte of frame `i * 60`. Written as `SACD_ACC` at
   * +5, which moves the track text index to the sector after the list's sectors and one zero sector.
   */
  readonly accessList?: readonly number[];
}

/** A time of `frames` frames as minutes, seconds and frames. */
export function timeBytes(frames: number): [number, number, number] {
  const seconds = Math.floor(frames / 75);
  return [Math.floor(seconds / 60), seconds % 60, frames % 75];
}

function put(bytes: Uint8Array, at: number, text: string): void {
  for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
}

function u16(bytes: Uint8Array, at: number, v: number): void {
  bytes[at] = (v >>> 8) & 0xff;
  bytes[at + 1] = v & 0xff;
}

function u32(bytes: Uint8Array, at: number, v: number): void {
  u16(bytes, at, Math.floor(v / 0x10000) & 0xffff);
  u16(bytes, at + 2, v & 0xffff);
}

/** The master table: one sector. */
export function buildMaster(spec: MasterSpec): Uint8Array {
  const out = new Uint8Array(SACD_SECTOR);
  put(out, 0, spec.signature ?? 'SACDMTOC');
  out[8] = 1;
  out[9] = 0x14;
  u16(out, 16, 1);
  u16(out, 18, 1);
  if (spec.catalogueNumber !== undefined) {
    put(out, 24, spec.catalogueNumber.padEnd(16, ' ').slice(0, 16));
    put(out, 88, spec.catalogueNumber.padEnd(16, ' ').slice(0, 16));
  }
  if (spec.stereo) {
    u32(out, 64, spec.stereo.table);
    u32(out, 68, spec.stereo.copy);
    u16(out, 84, spec.stereo.sectors);
  }
  if (spec.multichannel) {
    u32(out, 72, spec.multichannel.table);
    u32(out, 76, spec.multichannel.copy);
    u16(out, 86, spec.multichannel.sectors);
  }
  out[80] = 0x80;
  out[128] = 1;
  put(out, 136, 'en');
  out[138] = spec.charset ?? 1;
  return out;
}

/** The master text: one sector, texts packed from byte 64 each ending in a zero byte. */
export function buildText(spec: TextSpec): Uint8Array {
  const out = new Uint8Array(SACD_SECTOR);
  put(out, 0, spec.signature ?? 'SACDText');
  let at = 64;
  const place = (offsetAt: number, text: string | null | undefined): void => {
    if (text === undefined || text === null) return;
    u16(out, offsetAt, at);
    put(out, at, text);
    at += text.length + 1;
  };
  place(16, spec.albumTitle);
  place(32, spec.discTitle);
  return out;
}

/** One track's text items: a count, then each as a type byte, its text and a zero, padded to a multiple of four. */
function trackItems(track: TrackSpec): Uint8Array {
  const items: { type: number; text: string }[] = [];
  items.push(...(track.itemsBefore ?? []));
  items.push({ type: 1, text: track.title ?? '' });
  for (const o of track.otherItems ?? []) items.push(o);
  const out: number[] = [items.length, 0, 0, 0];
  for (const item of items) {
    out.push(item.type);
    for (const ch of item.text) out.push(ch.charCodeAt(0));
    out.push(0);
    while (out.length % 4 !== 0) out.push(0);
  }
  return Uint8Array.from(out);
}

/**
 * An area table, laid out as measured on the plain-DSD discs: the header, the two track lists, the codes sector,
 * a spare sector, the track text index (`SACDTTxt`) at +5, a zero sector and the track texts from +7. With an access
 * list, the list is at +5 and the text index follows it after a zero sector.
 */
export function buildArea(spec: AreaSpec): Uint8Array {
  const texts = spec.tracks.map((t) => (t.title === undefined || t.title === null ? null : trackItems(t)));
  const textBytes = texts.reduce((n, t) => n + (t?.length ?? 0), 0);
  const accessSectors = spec.accessList ? Math.ceil((16 + 5 * spec.accessList.length) / SACD_SECTOR) : 0;
  const ttxtSector = spec.accessList ? 5 + accessSectors + 1 : 5;
  const sectors = spec.sectors ?? Math.max(ttxtSector + 3, ttxtSector + 2 + Math.ceil(textBytes / SACD_SECTOR));
  const out = new Uint8Array(sectors * SACD_SECTOR);
  put(out, 0, spec.signature ?? (spec.kind === 'stereo' ? 'TWOCHTOC' : 'MULCHTOC'));
  out[8] = 1;
  out[9] = 0x14;
  u16(out, 10, sectors);
  u32(out, 16, 296960);
  out[20] = spec.sampleRateCode ?? 4;
  out[21] = spec.frameFormat;
  out[32] = spec.channels;
  const time = timeBytes(spec.frames);
  out.set(time, 64);
  out[69] = spec.tracks.length;
  u32(out, 72, spec.soundStart);
  u32(out, 76, spec.soundEnd);
  out[80] = 1;
  put(out, 88, 'en');
  out[90] = spec.charset ?? 1;
  u16(out, 128, ttxtSector);
  u16(out, 132, spec.accessList ? 5 : 0);
  if (spec.accessList) {
    const acc = 5 * SACD_SECTOR;
    put(out, acc, 'SACD_ACC');
    u16(out, acc + 8, spec.accessList.length);
    out[acc + 10] = 60;
    spec.accessList.forEach((sector, i) => {
      const e = acc + 16 + 5 * i;
      out[e + 2] = (sector >>> 16) & 0xff;
      out[e + 3] = (sector >>> 8) & 0xff;
      out[e + 4] = sector & 0xff;
    });
  }

  const trl1 = SACD_SECTOR;
  put(out, trl1, spec.trackListSignature ?? 'SACDTRL1');
  const trl2 = 2 * SACD_SECTOR;
  put(out, trl2, 'SACDTRL2');
  spec.tracks.forEach((t, i) => {
    u32(out, trl1 + 8 + 4 * i, t.startSector);
    u32(out, trl2 + 8 + 4 * i, 0);
    out.set(timeBytes(t.startFrame), trl2 + 8 + 4 * i);
    out.set(timeBytes(t.frames), trl2 + 1028 + 4 * i);
  });
  put(out, 3 * SACD_SECTOR, 'SACD_IGL');
  const ttxt = ttxtSector * SACD_SECTOR;
  put(out, ttxt, 'SACDTTxt');
  let at = 0x1000;
  texts.forEach((t, i) => {
    if (t === null) return;
    u16(out, ttxt + 8 + 2 * i, at);
    out.set(t, ttxt + at);
    at += t.length;
  });
  return out;
}

/** An image of `sectors` sectors with each of `parts` (sector number to bytes) written at its sector. */
export function buildImage(sectors: number, parts: ReadonlyMap<number, Uint8Array>): Uint8Array {
  const out = new Uint8Array(sectors * SACD_SECTOR);
  for (const [sector, bytes] of parts) out.set(bytes, sector * SACD_SECTOR);
  return out;
}

/** What `buildSoundSectors` takes besides the frames. */
export interface SoundSectorsSpec {
  /** Write a DST area's sectors (varying frames, four-byte entries) rather than plain DSD's. */
  readonly dst: boolean;
  /** The time of the first frame, as a count of 1/75 s; each next frame's is one more. */
  readonly firstFrame: number;
}

interface SoundPacket {
  /** The frame whose start this packet carries (when `start`) or continues. */
  readonly frame: number;
  /** Where the packet's bytes start in the frames laid end to end. */
  readonly from: number;
  readonly length: number;
  readonly start: boolean;
}

/**
 * The sound sectors of `frames`, written to the shapes measured in `FORMAT.md`: plain DSD as 24 bytes of padding and
 * 2016 of sound in every sector, a frame start flagged on the sound packet that holds it; DST as sound packets that
 * fill each sector, frames running across sectors and several frames starting in one sector when they are short.
 * The last sector is left zero after its packets.
 */
export function buildSoundSectors(frames: readonly Uint8Array[], opts: SoundSectorsSpec): Uint8Array {
  const stream = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  const offsets: number[] = [];
  let total = 0;
  for (const f of frames) {
    if (f.length === 0) throw new Error('a frame has no bytes');
    offsets.push(total);
    stream.set(f, total);
    total += f.length;
  }
  const layout = opts.dst ? layoutDst(frames, offsets) : layoutDsd(frames, offsets, total);
  const last = lastSectors(layout);
  const out = new Uint8Array(layout.length * SACD_SECTOR);
  layout.forEach((packets, s) => {
    const starts = packets.filter((p) => p.start);
    const padding = opts.dst ? 0 : 1;
    let at = s * SACD_SECTOR;
    out[at++] = ((packets.length + padding) << 5) | (starts.length << 2) | (opts.dst ? 1 : 0);
    if (padding) {
      u16(out, at, (3 << 11) | 24);
      at += 2;
    }
    for (const p of packets) {
      u16(out, at, (p.start ? 0x8000 : 0) | (2 << 11) | p.length);
      at += 2;
    }
    for (const p of starts) {
      out.set(timeBytes(opts.firstFrame + p.frame), at);
      at += 3;
      if (opts.dst) out[at++] = (spanOf(last, p.frame, s) << 2) & 0x7c;
    }
    at += padding * 24;
    for (const p of packets) {
      out.set(stream.subarray(p.from, p.from + p.length), at);
      at += p.length;
    }
  });
  return out;
}

function lastSectors(layout: readonly SoundPacket[][]): Map<number, number> {
  const last = new Map<number, number>();
  layout.forEach((packets, s) => {
    for (const p of packets) last.set(p.frame, s);
  });
  return last;
}

function spanOf(last: ReadonlyMap<number, number>, frame: number, first: number): number {
  const span = (last.get(frame) ?? first) - first + 1;
  if (span > 31) throw new Error(`frame ${frame} spans ${span} sectors`);
  return span;
}

function layoutDsd(frames: readonly Uint8Array[], offsets: readonly number[], total: number): SoundPacket[][] {
  if (frames.some((f) => f.length < 2016)) throw new Error('a plain DSD frame is shorter than a sector of sound');
  const sectors: SoundPacket[][] = [];
  for (let from = 0; from < total; from += 2016) {
    const length = Math.min(2016, total - from);
    const starting = offsets.findIndex((a) => a >= from && a < from + length);
    const frame = starting >= 0 ? starting : offsets.findLastIndex((a) => a <= from);
    sectors.push([{ frame, from, length, start: starting >= 0 }]);
  }
  return sectors;
}

function layoutDst(frames: readonly Uint8Array[], offsets: readonly number[]): SoundPacket[][] {
  const sectors: SoundPacket[][] = [];
  let frame = 0;
  let done = 0;
  while (frame < frames.length) {
    const packets: SoundPacket[] = [];
    let used = 1;
    let starts = 0;
    while (frame < frames.length && packets.length < 7) {
      const starting = done === 0;
      const cost = starting ? 6 : 2;
      if ((starting && starts === 7) || 2048 - used < cost + 1) break;
      const length = Math.min(frames[frame].length - done, 2048 - used - cost);
      packets.push({ frame, from: offsets[frame] + done, length, start: starting });
      used += cost + length;
      if (starting) starts++;
      done += length;
      if (done === frames[frame].length) {
        frame++;
        done = 0;
      }
    }
    sectors.push(packets);
  }
  return sectors;
}

/**
 * Interleaves channels of DSD byte by byte (channel 0's first byte, channel 1's first byte, ...), as a plain DSD
 * frame and a not-coded DST frame hold them. Every channel must be as long as the first.
 */
export function interleaveDsd(channels: readonly Uint8Array[]): Uint8Array {
  const length = channels[0]?.length ?? 0;
  if (channels.some((c) => c.length !== length)) throw new Error('the channels differ in length');
  const out = new Uint8Array(length * channels.length);
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < channels.length; c++) out[i * channels.length + c] = channels[c][i];
  }
  return out;
}

/**
 * A DST frame in its not-coded form: one byte of zero (the top bit clear says the frame is not DST-coded, the next
 * bit is unused and the low six must be zero), then the frame's DSD bytes, interleaved as `interleaveDsd` makes them.
 */
export function dstPlainFrame(dsd: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + dsd.length);
  out.set(dsd, 1);
  return out;
}
