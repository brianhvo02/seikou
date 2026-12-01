// SPDX-License-Identifier: LGPL-3.0-or-later
// The MPEG-2 program stream of a DVD's VOB files, read in 2048-byte packs. Original code, from the MPEG-2 Systems
// pack and PES layouts and the DVD-Video private stream conventions.

import { SECTOR } from '../ifo/reader';
import { vobRunOf, type VobFile } from './vob-files';

/**
 * Reads `length` bytes at `offset` of the file `path`. It may answer fewer bytes at a file's end; the reader stops
 * there.
 * @internal
 */
export type PsRead = (path: string, offset: number, length: number, signal?: AbortSignal) => Promise<Uint8Array>;

/** What a unit carries. @internal */
export type PsUnitKind = 'video' | 'audio' | 'subpicture' | 'nav';

/** The header of a DVD LPCM packet, which precedes its samples. @internal */
export interface DvdLpcmHeader {
  /** The count of audio frames that start in this packet. */
  readonly frames: number;
  /**
   * The first access unit pointer: where the first frame starting in this packet begins, counted in bytes from the
   * pointer field's own last byte (header byte 3), so that frame starts `firstAccessUnit - 4` bytes into the unit's
   * `data` (0 when no frame starts here).
   */
  readonly firstAccessUnit: number;
  /** Bits per sample: 16, 20 or 24 (null for the reserved value). */
  readonly quantization: 16 | 20 | 24 | null;
  /** Samples a second: 48000 or 96000 (44100 and 32000 for the values DVD-Video leaves unused). */
  readonly sampleRate: number;
  /** The channel count, 1 to 8. */
  readonly channels: number;
}

/**
 * One piece of a stream from the program stream:
 * - `video`: an MPEG video PES payload (stream 0xE0-0xEF), joined with the PES packets after it that carry no PTS,
 *   so it begins at a PES with a PTS and runs to the next one (or the next NAV pack). Its PTS belongs to the first
 *   picture that starts in it, and it normally begins with the tail of the picture before: its edges are not picture
 *   edges, which a decoder's elementary stream parser finds. Only the first unit of a range that starts mid-VOBU can
 *   lack a PTS.
 * - `audio`: one PES payload of an audio stream, the private stream 1 substream header removed (AC-3 0x80-0x87 and
 *   DTS 0x88-0x8F: 4 bytes; LPCM 0xA0-0xA7: 7 bytes, read into `lpcm`); MPEG audio (0xC0-0xDF) as it is.
 * - `subpicture`: a whole subpicture unit (substream 0x20-0x3F, its 1-byte header removed), joined across packets by
 *   the size its first two bytes give, always with its PTS. Pieces of a unit whose start was not read (a range that
 *   begins inside it) and a unit cut short (by the range's end, or by the next unit's start) are dropped.
 * - `nav`: a NAV pack's PCI (`substream` 0) or DSI (`substream` 1), the byte that names it removed.
 *
 * `pts` and `dts` are 90 kHz ticks (33 bits); `sector` is the logical sector of the pack the unit starts in.
 * @internal
 */
export interface PsUnit {
  /** What the unit carries. */
  readonly kind: PsUnitKind;
  /** The PES stream id: 0xE0 for video, 0xBD for private stream 1, 0xBF for NAV, 0xC0-0xDF for MPEG audio. */
  readonly streamId: number;
  /** The private stream's substream id (0x80 AC-3, 0xA0 LPCM, 0x20 subpicture, 0 PCI, 1 DSI, …). */
  readonly substream?: number;
  /** The presentation time stamp of the unit's first PES, in 90 kHz ticks. */
  readonly pts?: number;
  /** The decoding time stamp, when the PES has one. */
  readonly dts?: number;
  /** The payload. */
  readonly data: Uint8Array;
  /** The logical sector of the pack the unit starts in. */
  readonly sector: number;
  /** The LPCM packet header, for LPCM audio. */
  readonly lpcm?: DvdLpcmHeader;
}

/**
 * A VOB file that ends before its listed size: the read of `sector` came back short (a damaged or partly copied
 * disc). `PsReader.units` throws it after yielding every unit of the sectors it did read.
 * @internal
 */
export class PsShortReadError extends Error {
  constructor(
    /** The first logical sector that could not be read. */
    readonly sector: number,
    /** The file whose read came back short. */
    readonly path: string,
  ) {
    super(`VOB read came back short at sector ${sector} (${path})`);
    this.name = 'PsShortReadError';
  }
}

/** Options for a `PsReader`. @internal */
export interface PsReaderOptions {
  /** Sectors read per call of `read` (default 512, 1 MiB). */
  readonly chunkSectors?: number;
}

/** A unit being joined from several PES packets. */
interface Pending {
  readonly kind: 'video' | 'subpicture';
  readonly streamId: number;
  readonly substream?: number;
  readonly pts?: number;
  readonly dts?: number;
  readonly sector: number;
  readonly parts: Uint8Array[];
  size: number;
  /** For a subpicture unit, its total size from its first two bytes (0 until they arrive). */
  want: number;
}

const DEFAULT_CHUNK_SECTORS = 512;
const LPCM_RATES = [48000, 96000, 44100, 32000] as const;
const LPCM_BITS = [16, 20, 24, null] as const;

/**
 * Reads the packs of a sector range of one domain's VOB files (a title set's `VTS_nn_1..9.VOB`, or a menu VOB) and
 * yields the streams' units in pack order, joining video and subpicture PES across packs. It reads many sectors per
 * call, never across a file's end, and stops with the signal's reason when it is aborted.
 * @internal
 */
export class PsReader {
  private readonly chunkSectors: number;

  constructor(
    private readonly read: PsRead,
    private readonly files: readonly VobFile[],
    options: PsReaderOptions = {},
  ) {
    this.chunkSectors = Math.max(1, Math.floor(options.chunkSectors ?? DEFAULT_CHUNK_SECTORS));
  }

  /**
   * The units of logical sectors `first` to `last` (inclusive). A sector that is not an MPEG-2 pack is skipped. A
   * range past the last file's end, or a read that comes back short, yields what was read and then throws
   * `PsShortReadError` naming the first sector missing.
   */
  async *units(first: number, last: number, signal?: AbortSignal): AsyncGenerator<PsUnit> {
    const pending = new Map<number, Pending>();
    let sector = first;
    while (sector <= last) {
      signal?.throwIfAborted();
      const run = vobRunOf(this.files, sector);
      if (!run || run.sectors === 0) {
        yield* flushAll(pending);
        throw new PsShortReadError(sector, this.files.at(-1)?.path ?? '');
      }
      const count = Math.min(this.chunkSectors, run.sectors, last - sector + 1);
      const bytes = await this.read(run.path, run.offset, count * SECTOR, signal);
      signal?.throwIfAborted();
      const whole = Math.min(count, Math.floor(bytes.length / SECTOR));
      for (let i = 0; i < whole; i++) {
        yield* packUnits(bytes.subarray(i * SECTOR, (i + 1) * SECTOR), sector + i, pending);
      }
      if (whole < count) {
        yield* flushAll(pending);
        throw new PsShortReadError(sector + whole, run.path);
      }
      sector += count;
    }
    yield* flushAll(pending);
  }
}

/** The units one pack completes, in order. */
function* packUnits(pack: Uint8Array, sector: number, pending: Map<number, Pending>): Generator<PsUnit> {
  if (pack[0] !== 0 || pack[1] !== 0 || pack[2] !== 1 || pack[3] !== 0xba) return;
  // An MPEG-2 pack header is 14 bytes plus its stuffing; MPEG-1 packs ('0010' in the top bits) are not DVD-Video.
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
    if (id === 0xbf) {
      if (end <= body) continue;
      // A NAV pack starts a VOBU: the video before it is complete.
      const video = flushKind(pending, 'video');
      if (video) yield video;
      yield { kind: 'nav', streamId: id, substream: pack[body]!, data: pack.slice(body + 1, end), sector };
      continue;
    }
    if (id !== 0xbd && (id < 0xc0 || id > 0xef)) continue; // system header, padding, others
    if (body + 3 > end || (pack[body]! & 0xc0) !== 0x80) continue; // not an MPEG-2 PES header
    const flags = pack[body + 1]!;
    const payload = body + 3 + pack[body + 2]!;
    if (payload > end) continue;
    const pts = flags & 0x80 && body + 8 <= end ? timeStamp(pack, body + 3) : undefined;
    const dts = (flags & 0xc0) === 0xc0 && body + 13 <= end ? timeStamp(pack, body + 8) : undefined;
    if (id >= 0xe0) {
      yield* join(pending, { kind: 'video', streamId: id, pts, dts, sector }, pack.subarray(payload, end));
      continue;
    }
    if (id >= 0xc0) {
      yield { kind: 'audio', streamId: id, pts, dts, data: pack.slice(payload, end), sector };
      continue;
    }
    if (payload >= end) continue;
    const sub = pack[payload]!;
    if (sub >= 0x20 && sub <= 0x3f) {
      yield* join(pending, { kind: 'subpicture', streamId: id, substream: sub, pts, dts, sector }, pack.subarray(payload + 1, end));
    } else if (sub >= 0x80 && sub <= 0x8f) {
      if (payload + 4 <= end) yield { kind: 'audio', streamId: id, substream: sub, pts, dts, data: pack.slice(payload + 4, end), sector };
    } else if (sub >= 0xa0 && sub <= 0xa7) {
      if (payload + 7 <= end) {
        const b5 = pack[payload + 5]!;
        const lpcm: DvdLpcmHeader = {
          frames: pack[payload + 1]!,
          firstAccessUnit: (pack[payload + 2]! << 8) | pack[payload + 3]!,
          quantization: LPCM_BITS[(b5 >> 6) & 3]!,
          sampleRate: LPCM_RATES[(b5 >> 4) & 3]!,
          channels: (b5 & 7) + 1,
        };
        yield { kind: 'audio', streamId: id, substream: sub, pts, dts, data: pack.slice(payload + 7, end), sector, lpcm };
      }
    }
  }
}

/** A 5-byte PES time stamp (33 bits with marker bits) at `at`. */
function timeStamp(b: Uint8Array, at: number): number {
  const high = (b[at]! >> 1) & 7;
  const low = ((b[at + 1]! << 22) | ((b[at + 2]! >> 1) << 15) | (b[at + 3]! << 7) | (b[at + 4]! >> 1)) >>> 0;
  return high * 0x4000_0000 + low;
}

/** Adds one PES payload to its stream's pending unit, yielding what it completes. */
function* join(
  pending: Map<number, Pending>,
  head: { kind: 'video' | 'subpicture'; streamId: number; substream?: number; pts?: number; dts?: number; sector: number },
  payload: Uint8Array,
): Generator<PsUnit> {
  const key = (head.streamId << 8) | (head.substream ?? 0);
  let unit = pending.get(key);
  if (unit && head.pts !== undefined) {
    // A new time stamp starts a new unit.
    pending.delete(key);
    const done = finish(unit);
    if (done) yield done;
    unit = undefined;
  }
  if (!unit) {
    // A subpicture unit always starts in a PES with a PTS: a piece without one belongs to a unit whose start was
    // not read, and its first bytes are no size.
    if (head.kind === 'subpicture' && head.pts === undefined) return;
    unit = { ...head, parts: [], size: 0, want: 0 };
    pending.set(key, unit);
  }
  // Copied, since the read buffer may be reused; `finish` then copies only to join several parts.
  unit.parts.push(payload.slice());
  unit.size += payload.length;
  if (unit.kind === 'subpicture') {
    if (unit.want === 0 && unit.size >= 2) {
      const first = unit.parts[0]!.length >= 2 ? unit.parts[0]! : concat(unit.parts, unit.size);
      unit.want = (first[0]! << 8) | first[1]!;
    }
    if (unit.want > 0 && unit.size >= unit.want) {
      pending.delete(key);
      const done = finish(unit);
      if (done) yield done;
    }
  }
}

/** Removes and finishes the pending unit of the given kind, if there is one (one video stream on a DVD). */
function flushKind(pending: Map<number, Pending>, kind: Pending['kind']): PsUnit | null {
  for (const [key, p] of pending) {
    if (p.kind === kind) {
      pending.delete(key);
      return finish(p);
    }
  }
  return null;
}

/** Finishes every pending unit, at the end of a range. */
function* flushAll(pending: Map<number, Pending>): Generator<PsUnit> {
  for (const p of pending.values()) {
    const done = finish(p);
    if (done) yield done;
  }
  pending.clear();
}

/**
 * A pending unit as a `PsUnit`; null for a subpicture unit short of its size,
 * which is dropped. A subpicture unit's data is cut to its size.
 */
function finish(p: Pending): PsUnit | null {
  if (p.kind === 'subpicture' && (p.want === 0 || p.size < p.want)) return null;
  const joined = p.parts.length === 1 ? p.parts[0]! : concat(p.parts, p.size);
  const data = p.kind === 'subpicture' ? joined.subarray(0, p.want) : joined;
  const unit: { -readonly [K in keyof PsUnit]: PsUnit[K] } = { kind: p.kind, streamId: p.streamId, data, sector: p.sector };
  if (p.substream !== undefined) unit.substream = p.substream;
  if (p.pts !== undefined) unit.pts = p.pts;
  if (p.dts !== undefined) unit.dts = p.dts;
  return unit;
}

function concat(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
