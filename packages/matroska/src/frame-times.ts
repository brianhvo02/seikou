// SPDX-License-Identifier: LGPL-3.0-or-later
import { readElementHeader } from './ebml-reader';
import { MkvReadError } from './errors';
import { Id } from './ids';
import type { RangeReader } from './io';
import { MAX_CLUSTER_BYTES, readAt } from './parse';

// The time and key-frame flag of every block of one track, read from the block headers alone. A
// block's header is a few bytes at its start (RFC 9559 §10.1: track number, relative timestamp,
// flags). What a read costs is mostly the read itself, not its length: a browser takes about a
// tenth of a millisecond for each read of a File, however small. So frames of an ordinary size
// are read through, 64 KiB at a time, which is many frames a read; only where frames are larger
// than that is the frame data skipped, with a small read at each frame's start. An editor needs
// this list to step through a video frame by frame before it has decoded anything.

/** Bytes read at a time where elements are small: many frames of an ordinary video. */
const WINDOW_BYTES = 64 * 1024;
/** Bytes read at each element where elements are larger than the window: a block's header, and the small blocks (audio, subtitles) that follow a large frame. */
const SMALL_WINDOW_BYTES = 2048;
/** How many elements after one larger than the window are still read with the small window. */
const LARGE_MEMORY = 16;
/** The most an element header plus a block header can take: id 4, size 8, track number 8, timestamp 2, flags 1. */
const HEAD_BYTES = 32;

/** What `MatroskaFile.frameTimes` returns: one entry per block of the track, in file order. */
export interface MkvFrameTimes {
  /** Each block's time in milliseconds, with the same arithmetic as `MkvBlock.timeMs`. Not sorted: video with B-frames is stored in decoding order. */
  readonly timesMs: Float64Array;
  /** 1 where the block is a key frame (a SimpleBlock with the key flag, or a BlockGroup without a ReferenceBlock), else 0. */
  readonly keyframes: Uint8Array;
}

/** Options of `MatroskaFile.frameTimes`. */
export interface FrameTimesOptions {
  /** Aborts the read; the returned promise rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Called after each cluster with the position reached and the file's size; the last call has both equal. */
  onProgress?: (readBytes: number, totalBytes: number) => void;
}

/**
 * The frame times of track `track` over `clusters`, `scale` being the Segment's TimestampScale.
 * @internal
 */
export async function clusterFrameTimes(
  reader: RangeReader,
  clusters: readonly { dataPos: number; size: number }[],
  scale: number,
  track: number,
  options: FrameTimesOptions = {},
): Promise<MkvFrameTimes> {
  const { signal, onProgress } = options;
  const times: number[] = [];
  const keys: number[] = [];
  const total = reader.size;
  let winStart = 0;
  let win: Uint8Array = new Uint8Array(0);
  // Above zero while elements larger than the window have been passed lately.
  let sinceLarge = 0;
  // Makes bytes [pos, pos + need) available in the window, `limit` being the end of the enclosing element.
  const ensure = async (pos: number, need: number, limit: number): Promise<void> => {
    if (pos >= winStart && pos + need <= winStart + win.length) return;
    win = await readAt(reader, pos, Math.min(limit - pos, Math.max(need, sinceLarge > 0 ? SMALL_WINDOW_BYTES : WINDOW_BYTES)), signal);
    winStart = pos;
    if (win.length < need) throw new MkvReadError('the file ends inside a cluster (truncated?)');
  };
  // The header of the element at `pos`, which must end by `limit`.
  const header = async (pos: number, limit: number): Promise<{ id: number; dataPos: number; end: number }> => {
    await ensure(pos, Math.min(HEAD_BYTES, limit - pos), limit);
    const h = readElementHeader(win.subarray(0, Math.min(win.length, limit - winStart)), pos - winStart);
    if (h === null || h.size === null) throw new MkvReadError(`a cluster has a malformed element at byte ${pos}`);
    const end = pos + h.headerLength + h.size;
    if (end > limit) throw new MkvReadError(`an element at byte ${pos} runs past its cluster`);
    return { id: h.id, dataPos: pos + h.headerLength, end };
  };
  // Track number, relative timestamp and flags of the block whose data is [pos, end).
  const blockHead = async (pos: number, end: number): Promise<{ track: number; rel: number; flags: number }> => {
    await ensure(pos, Math.min(11, end - pos), end);
    const at = pos - winStart;
    const first = win[at];
    if (first === undefined || first === 0) throw new MkvReadError('a block has a bad track number');
    const length = Math.clz32(first) - 23;
    if (end - pos < length + 3) throw new MkvReadError('a block is shorter than its header');
    let number = first & ((1 << (8 - length)) - 1);
    for (let i = 1; i < length; i++) number = number * 256 + win[at + i]!;
    const rel = ((win[at + length]! << 8) | win[at + length + 1]!) << 16 >> 16;
    return { track: number, rel, flags: win[at + length + 2]! };
  };
  const uint = async (pos: number, end: number): Promise<number> => {
    if (end - pos > 8) throw new MkvReadError(`a cluster has a malformed Timestamp at byte ${pos}`);
    await ensure(pos, end - pos, end);
    let v = 0;
    for (let i = pos; i < end; i++) v = v * 256 + win[i - winStart]!;
    return v;
  };

  for (const c of clusters) {
    signal?.throwIfAborted();
    if (c.size > MAX_CLUSTER_BYTES) throw new MkvReadError(`a cluster of ${c.size} bytes is too large to read`);
    const clusterEnd = c.dataPos + c.size;
    let ticks: number | null = null;
    const add = (rel: number, key: boolean): void => {
      if (ticks === null) throw new MkvReadError('a cluster has no Timestamp');
      times.push(((ticks + rel) * scale) / 1e6);
      keys.push(key ? 1 : 0);
    };
    for (let pos = c.dataPos; pos < clusterEnd; ) {
      const el = await header(pos, clusterEnd);
      if (el.id === Id.Timestamp) ticks = await uint(el.dataPos, el.end);
      else if (el.id === Id.SimpleBlock) {
        const b = await blockHead(el.dataPos, el.end);
        if (b.track === track) add(b.rel, (b.flags & 0x80) !== 0);
      } else if (el.id === Id.BlockGroup) {
        let block: { track: number; rel: number } | null = null;
        let referenced = false;
        for (let p = el.dataPos; p < el.end; ) {
          const child = await header(p, el.end);
          if (child.id === Id.Block) block = await blockHead(child.dataPos, child.end);
          else if (child.id === Id.ReferenceBlock) referenced = true;
          p = child.end;
        }
        if (block !== null && block.track === track) add(block.rel, !referenced);
      }
      sinceLarge = el.end - pos > WINDOW_BYTES ? LARGE_MEMORY : Math.max(0, sinceLarge - 1);
      pos = el.end;
    }
    onProgress?.(Math.min(clusterEnd, total), total);
  }
  onProgress?.(total, total);
  return { timesMs: Float64Array.from(times), keyframes: Uint8Array.from(keys) };
}
