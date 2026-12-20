// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The parts of a disc's stream files that hold one episode's pictures: for a playlist, or a stretch of a play-all,
 * each play item's clip from an entry point before the pictures wanted to one after them.
 */
import { findEpAfter, findEpBefore, stcSpnRange } from '@seikou/bdmv/clpi-parser';
import type { ReleaseSide } from '@seikou/nas/nas-api';
import { SOURCE_PACKET_BYTES, videoEpMap } from '../levels/levels';
import type { DiscInfo } from '../levels/level-version';

/** One clip's share of an episode. */
export interface StretchPiece {
  /** The stream file, disc-relative and upper-case. */
  readonly clipPath: string;
  /** Where to start reading: an entry point at or before the first picture wanted, or the clip's start. */
  readonly fromByte: number;
  /** Where to stop (exclusive): an entry point past the last picture wanted, or null for the clip's end. */
  readonly toByte: number | null;
  /** The first picture wanted, as the clip's own PTS in 90 kHz. */
  readonly inPts90: number;
  /** The PTS the pictures stop before. */
  readonly outPts90: number;
  /** The video's PID in the clip. */
  readonly videoPid: number;
  /** The video's coding type (`CodingType`). */
  readonly codingType: number;
}

/** An episode's pieces, with its frame rate and length. */
export interface Stretch {
  readonly pieces: readonly StretchPiece[];
  readonly fpsNum: number;
  readonly fpsDen: number;
  /** The episode's length in seconds of playlist time. */
  readonly durationS: number;
}

/** CLPI frame-rate code to an exact rate. */
const RATES: Readonly<Record<number, readonly [number, number]>> = {
  1: [24000, 1001],
  2: [24, 1],
  3: [25, 1],
  4: [30000, 1001],
  6: [50, 1],
  7: [60000, 1001],
};

const TICKS45 = 45_000;

/**
 * The pieces of `side` on `disc`: every play item the episode overlaps (all of them without `startS`), read from the
 * entry point at or before its first picture (the clip's start when that is the clip's first entry) to the second
 * entry point after its last, so pictures shown before the out time but stored after the next key picture are read
 * too. Throws an `Error` when the disc has no such playlist, when the stretch lies outside it, when a clip has no
 * entry points for its video, and when the items' frame rates differ.
 */
export function stretchPieces(disc: DiscInfo, side: ReleaseSide): Stretch {
  const playlist = disc.playlists.find((p) => p.path === `BDMV/PLAYLIST/${side.playlistId}.MPLS`);
  if (!playlist) throw new Error(`line-up: disc ${disc.id} has no playlist ${side.playlistId}`);
  let length = 0;
  for (const item of playlist.items) length += Math.max(0, item.outTime - item.inTime);
  const from = side.startS === undefined ? 0 : Math.round(side.startS * TICKS45);
  const to = side.endS === undefined ? length : Math.min(length, Math.round(side.endS * TICKS45));
  if (!(from >= 0 && from < to)) throw new Error(`line-up: the stretch asked for is outside playlist ${side.playlistId} of disc ${disc.id}`);

  const pieces: StretchPiece[] = [];
  let rate: readonly [number, number] | null = null;
  let start = 0;
  for (const item of playlist.items) {
    const itemLength = Math.max(0, item.outTime - item.inTime);
    const a = Math.max(from, start);
    const b = Math.min(to, start + itemLength);
    start += itemLength;
    if (a >= b) continue;
    const clip = disc.clips.get(item.clipId);
    const map = clip && videoEpMap(clip.clpi);
    if (!clip || !map) throw new Error(`line-up: clip ${item.clipId} of disc ${disc.id} has no video entry points`);
    const itsRate = RATES[clip.video.rate];
    if (!itsRate) throw new Error(`line-up: clip ${item.clipId} of disc ${disc.id} has an unknown frame rate`);
    if (rate && (rate[0] !== itsRate[0] || rate[1] !== itsRate[1])) throw new Error(`line-up: the frame rate changes inside playlist ${side.playlistId} of disc ${disc.id}`);
    rate = itsRate;
    const in45 = item.inTime + (a - (start - itemLength));
    const out45 = item.inTime + (b - (start - itemLength));
    const range = stcSpnRange(clip.clpi, item.stcId);
    const before = findEpBefore(map, in45, range);
    const first = findEpBefore(map, -Infinity, range);
    const fromSpn = !before || before === first ? range.startSpn : before.spn;
    const after = findEpAfter(map, out45, range);
    const past = after && findEpAfter(map, after.pts, range);
    const toSpn = past ? past.spn : Number.isFinite(range.endSpn) ? range.endSpn : null;
    pieces.push({
      clipPath: clip.m2tsPath,
      fromByte: fromSpn * SOURCE_PACKET_BYTES,
      toByte: toSpn === null ? null : toSpn * SOURCE_PACKET_BYTES,
      inPts90: in45 * 2,
      outPts90: out45 * 2,
      videoPid: clip.video.pid,
      codingType: clip.video.codingType,
    });
  }
  if (pieces.length === 0 || !rate) throw new Error(`line-up: the stretch asked for is outside playlist ${side.playlistId} of disc ${disc.id}`);
  return { pieces, fpsNum: rate[0], fpsDen: rate[1], durationS: (to - from) / TICKS45 };
}
