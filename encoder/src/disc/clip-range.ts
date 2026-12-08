// SPDX-License-Identifier: LGPL-3.0-or-later
/** Reading the part of a clip one segment of an episode plays: the clip as a `ByteSource`, and its packet range. */
import { open } from 'node:fs/promises';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { findEpAfter, findEpBefore, stcSpnRange } from '@seikou/bdmv/clpi-parser';
import type { Segment } from '../plan/episodes';

/** PTS is 33 bits (ISO/IEC 13818-1 §2.4.3.7), so it wraps after 2^33 ticks. */
const PTS_WRAP = 2 ** 33;

/** Byte ranges `[from, to)` of a file, in order and apart, as a NAS mirror's `fetch.json` records them. */
export type ByteRanges = readonly (readonly [number, number])[];

/**
 * The bytes of each clip a read may use, by the clip's path: ranges of it, or undefined to read the clip whole. A
 * preview of a remux's names reads through one, so it uses only the bytes at hand.
 */
export type ClipBytes = (path: string) => ByteRanges | undefined;

/**
 * A `ByteSource` over one open file, all `M2tsReader` needs, and the way to close the file. With `bytes`, only the
 * ranges it gives the file are read: a read gets the bytes from its offset to the end of the range the offset lies in
 * (none when it lies in no range), and the file's size is the end of its last range, so a reader ends where the
 * bytes at hand do.
 */
export async function openClip(path: string, bytes?: ClipBytes): Promise<{ source: ByteSource; close: () => Promise<void> }> {
  const file = await open(path, 'r');
  const { size: whole } = await file.stat();
  const ranges = bytes?.(path);
  const size = ranges === undefined ? whole : Math.min(whole, ranges[ranges.length - 1]?.[1] ?? 0);
  const source: ByteSource = {
    exists: (p) => p === path,
    size: () => size,
    list: () => [],
    read: async (_p, offset, length) => {
      const range = ranges?.find(([from, to]) => offset >= from && offset < to);
      const n = ranges === undefined ? length : range === undefined ? 0 : Math.min(length, range[1] - offset);
      // A fresh buffer per read: the PES assembler keeps views into packets until a PES is complete.
      const buf = new Uint8Array(n);
      if (n === 0) return buf;
      const { bytesRead } = await file.read(buf, 0, n, offset);
      return buf.subarray(0, bytesRead);
    },
  };
  return { source, close: () => file.close() };
}

/**
 * The source packets (half-open, `fromSpn` to `toSpn`) to read for `segment`: from the EP map entry at or before
 * `lead45` ticks (45 kHz) ahead of its first frame to the first entry more than `tail45` ticks after its end, within
 * the play item's STC sequence. When that lead reaches before the sequence's first entry, the range starts at the
 * sequence's start: a clip's first audio and subtitle packets can come before the packet its first entry points at.
 * With no EP map, or no entry after the end, the range runs to the sequence's (or the clip's) start or end. `frame90`
 * is one frame's length in 90 kHz ticks.
 */
export function segmentSpnRange(segment: Segment, frame90: number, lead45: number, tail45: number): { fromSpn: number; toSpn: number } {
  const { item, videoFrames, videoFirstPts90 } = segment;
  const range = stcSpnRange(item.clpi, item.stcId);
  const map = item.clpi.epMaps[0];
  const start45 = ((videoFirstPts90 + videoFrames[0] * frame90) % PTS_WRAP) / 2 - lead45;
  const end45 = ((videoFirstPts90 + videoFrames[1] * frame90) % PTS_WRAP) / 2 + tail45;
  const fromEp = map && findEpBefore(map, start45, range);
  const toEp = map && findEpAfter(map, end45, range);
  // findEpBefore answers the first entry for a time before every entry; the packets before that entry are wanted too.
  const fromSpn = fromEp && fromEp.pts <= start45 ? fromEp.spn : Number.isFinite(range.startSpn) ? range.startSpn : 0;
  const toSpn = toEp?.spn ?? Math.min(range.endSpn, item.clpi.numSourcePackets);
  return { fromSpn, toSpn: Math.max(fromSpn, toSpn) };
}
