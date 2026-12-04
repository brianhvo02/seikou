// SPDX-License-Identifier: LGPL-3.0-or-later
// The sound sectors of a Super Audio CD area: packets, frame starts and frames put back together. Original code,
// written from the measurements in FORMAT.md.
import { SacdParseError } from './error';
import { SECTOR } from './image';

/** Plain DSD fills fourteen sectors with three frames. */
export const DSD_SECTORS_PER_3_FRAMES = 14;

/** The size in bytes of one frame of plain DSD (1/75 s) with `channels` channels. */
export const DSD_FRAME_BYTES = (channels: number): number => channels * 4704;

/**
 * The largest a DST frame can be with `channels` channels: a frame stored not coded, one byte of flags and then the
 * frame's plain DSD. A frame under assembly past this is damaged or crafted, and the reader refuses it.
 */
export const DST_FRAME_MAX_BYTES = (channels: number): number => DSD_FRAME_BYTES(channels) + 1;

/** One frame of sound as an area stores it: DSD bytes, or a DST frame. */
export interface SacdFrame {
  /** The frame's time as a count of 1/75 s. */
  readonly frame: number;
  /** The frame's bytes. */
  readonly data: Uint8Array;
}

const KIND_SOUND = 2;

interface Packet {
  readonly start: boolean;
  readonly kind: number;
  readonly from: number;
  readonly end: number;
}

interface Entry {
  readonly time: number;
  readonly span: number;
}

interface ParsedSector {
  readonly packets: Packet[];
  /** One entry per packet that starts a frame, in order. */
  readonly entries: Entry[];
}

function parseSector(sector: Uint8Array, dst: boolean): ParsedSector {
  if (sector.length !== SECTOR) throw new SacdParseError(`A sound sector is ${sector.length} bytes, not ${SECTOR}.`);
  const head = sector[0];
  const count = head >> 5;
  const starts = (head >> 2) & 7;
  if (((head & 1) === 1) !== dst) {
    throw new SacdParseError(`A sound sector says ${dst ? 'plain DSD' : 'DST'} in a ${dst ? 'DST' : 'plain DSD'} area.`);
  }
  if (count === 0) throw new SacdParseError('A sound sector holds no packets.');
  const entrySize = dst ? 4 : 3;
  const dataStart = 1 + 2 * count + entrySize * starts;
  if (dataStart > sector.length) throw new SacdParseError('A sound sector ends inside its header.');
  const meta: { start: boolean; kind: number; length: number }[] = [];
  for (let i = 0; i < count; i++) {
    const word = (sector[1 + 2 * i] << 8) | sector[2 + 2 * i];
    meta.push({ start: (word & 0x8000) !== 0, kind: (word >> 11) & 7, length: word & 0x7ff });
  }
  if (meta.filter((m) => m.start).length !== starts) {
    throw new SacdParseError('A sound sector counts frame starts that its packets do not flag.');
  }
  const packets: Packet[] = [];
  let at = dataStart;
  for (const m of meta) {
    if (at + m.length > sector.length) throw new SacdParseError('A packet runs past the end of its sector.');
    packets.push({ start: m.start, kind: m.kind, from: at, end: at + m.length });
    at += m.length;
  }
  const entries: Entry[] = [];
  for (let i = 0; i < starts; i++) {
    const e = 1 + 2 * count + entrySize * i;
    const time = (sector[e] * 60 + sector[e + 1]) * 75 + sector[e + 2];
    entries.push({ time, span: dst ? (sector[e + 3] >> 2) & 0x1f : 0 });
  }
  return { packets, entries };
}

/** The sound packets' flagged entries of a sector: those of frame starts that begin a sound frame. */
function soundStarts(parsed: ParsedSector): Entry[] {
  const out: Entry[] = [];
  let e = 0;
  for (const p of parsed.packets) {
    if (!p.start) continue;
    const entry = parsed.entries[e++];
    if (p.kind === KIND_SOUND) out.push(entry);
  }
  return out;
}

/**
 * The times, as counts of 1/75 s, of the sound frames that start in one sector, in order; empty when none does.
 * @throws {SacdParseError} when the sector does not parse.
 */
export function frameTimes(sector: Uint8Array, dst: boolean): number[] {
  return soundStarts(parseSector(sector, dst)).map((e) => e.time);
}

/**
 * For each sound frame that starts in a DST sector, the number of sectors it spans (from the one holding its first
 * byte to the one holding its last). Empty for plain DSD, whose entries carry no span.
 * @throws {SacdParseError} when the sector does not parse.
 */
export function frameSpan(sector: Uint8Array, dst: boolean): number[] {
  if (!dst) return [];
  return soundStarts(parseSector(sector, dst)).map((e) => e.span);
}

/**
 * Puts the frames of an area back together from its sound sectors, pushed in order.
 *
 * DST: a frame ends where the next frame start begins, so a frame is returned by the push that holds the next start,
 * or by `flush` at the end. A frame under assembly that passes `DST_FRAME_MAX_BYTES` throws, so a damaged image whose
 * frame never ends cannot make the reader hold the whole area.
 *
 * Plain DSD: a frame is a fixed `channels * 4704` bytes and a start's place inside its sector is not recorded. It is
 * worked out from the first flagged start's time T (in 1/75 s): the frame begins `(T * frameBytes) mod S` bytes into
 * the sector's sound, S being that sector's own sound byte count. That rests on two assumptions: frame 0 begins at
 * byte 0 of the area's first sound sector (measured), and every sector of a plain DSD area carries the same number of
 * sound bytes (measured for stereo; untried for other channel counts). The frames after the first are cut by size,
 * each stamped one more than the last, and a frame is returned as soon as it is full.
 *
 * @throws {SacdParseError} from the constructor unless `channels` is an integer from 1 to 6.
 */
export class SoundReader {
  private time = 0;
  private chunks: Uint8Array[] | null = null;
  private held = 0;

  constructor(
    private readonly dst: boolean,
    private readonly channels = 2,
  ) {
    if (!Number.isInteger(channels) || channels < 1 || channels > 6) {
      throw new SacdParseError(`A plain DSD frame cannot have ${channels} channels.`);
    }
  }

  /**
   * Reads one sector and returns the frames it completes. Sound before the first frame start is dropped.
   * @throws {SacdParseError} when the sector does not parse, or a DST frame passes `DST_FRAME_MAX_BYTES` (the frame
   * under way is dropped).
   */
  push(sector: Uint8Array): SacdFrame[] {
    const parsed = parseSector(sector, this.dst);
    const done: SacdFrame[] = [];
    let e = 0;
    let skip = 0;
    const soundBytes = parsed.packets.reduce((n, p) => (p.kind === KIND_SOUND ? n + p.end - p.from : n), 0);
    for (const p of parsed.packets) {
      const entry = p.start ? parsed.entries[e++] : null;
      if (this.dst) {
        if (entry !== null) {
          done.push(...this.flush());
          if (p.kind === KIND_SOUND) {
            this.time = entry.time;
            this.chunks = [];
            this.held = 0;
          }
        }
        if (p.kind === KIND_SOUND && this.chunks !== null) {
          this.held += p.end - p.from;
          if (this.held > DST_FRAME_MAX_BYTES(this.channels)) {
            this.reset();
            throw new SacdParseError(`A DST frame runs past ${DST_FRAME_MAX_BYTES(this.channels)} bytes, the most a frame can hold.`);
          }
          this.chunks.push(sector.slice(p.from, p.end));
        }
      } else if (p.kind === KIND_SOUND) {
        if (this.chunks === null) {
          if (entry === null) continue;
          this.time = entry.time;
          this.chunks = [];
          this.held = 0;
          skip = soundBytes > 0 ? (entry.time * DSD_FRAME_BYTES(this.channels)) % soundBytes : 0;
        }
        const from = p.from + Math.min(skip, p.end - p.from);
        skip -= from - p.from;
        this.chunks.push(sector.slice(from, p.end));
        this.held += p.end - from;
        this.cut(done);
      }
    }
    return done;
  }

  /** Cuts whole plain DSD frames from what is held. */
  private cut(done: SacdFrame[]): void {
    const size = DSD_FRAME_BYTES(this.channels);
    if (this.chunks === null || this.held < size) return;
    const all = join(this.chunks);
    let at = 0;
    for (; all.length - at >= size; at += size) done.push({ frame: this.time++, data: all.slice(at, at + size) });
    this.chunks = [all.slice(at)];
    this.held = all.length - at;
  }

  /**
   * Returns the DST frame under way, whole as far as it was pushed (at the end of an area), and starts none. Plain
   * DSD never holds a whole frame short of its size, so it returns none.
   */
  flush(): SacdFrame[] {
    const chunks = this.chunks;
    this.chunks = null;
    this.held = 0;
    if (chunks === null || !this.dst) return [];
    return [{ frame: this.time, data: join(chunks) }];
  }

  /** Drops the frame under way, for a seek: the next sector pushed need not follow the last. */
  reset(): void {
    this.chunks = null;
    this.held = 0;
  }
}

function join(chunks: readonly Uint8Array[]): Uint8Array {
  const data = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.length;
  }
  return data;
}
