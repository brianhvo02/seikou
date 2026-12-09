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
 * The bytes of each clip a read may use: `held` gives a clip's ranges by its path, or undefined to read it whole, and
 * `ranOut` hears of each read that wanted bytes of the file outside them. A preview of a remux's names reads through
 * one, so it uses only the bytes at hand and can tell a stream it could not read for want of bytes from a refusal.
 */
export interface ClipBytes {
  held(path: string): ByteRanges | undefined;
  ranOut?(path: string): void;
}

/**
 * A `ByteSource` over one open file, all `M2tsReader` needs, and the way to close the file. With `bytes`, only the
 * ranges it holds of the file are read: a read gets its bytes up to the end of the last range, with zeros (which no
 * reader takes for a packet) where the ranges leave gaps, and nothing past that end; when a read wanted bytes of the
 * file it was not given, `bytes.ranOut` hears of it. A reader that scans from the start (`probeClip`'s first PTS)
 * walks a gap's zeros a chunk at a time: on a large NAS mirror clip with its head and a far window held, that is
 * bounded by the last range's end but slow, since every chunk of zeros up to the window is read and parsed.
 */
export async function openClip(path: string, bytes?: ClipBytes): Promise<{ source: ByteSource; close: () => Promise<void> }> {
  const file = await open(path, 'r');
  const { size } = await file.stat();
  const ranges = bytes?.held(path);
  const last = ranges?.[ranges.length - 1]?.[1] ?? 0;
  const source: ByteSource = {
    exists: (p) => p === path,
    size: () => size,
    list: () => [],
    read: async (_p, offset, length) => {
      if (ranges === undefined) {
        // A fresh buffer per read: the PES assembler keeps views into packets until a PES is complete.
        const buf = new Uint8Array(length);
        const { bytesRead } = await file.read(buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      }
      const wanted = Math.max(0, Math.min(offset + length, size) - offset);
      const buf = new Uint8Array(Math.max(0, Math.min(offset + wanted, last) - offset));
      let got = 0;
      for (const [from, to] of ranges) {
        const a = Math.max(from, offset);
        const b = Math.min(to, offset + buf.length);
        if (b <= a) continue;
        const { bytesRead } = await file.read(buf, a - offset, b - a, a);
        got += bytesRead;
      }
      if (got < wanted) bytes?.ranOut?.(path);
      return buf;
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
