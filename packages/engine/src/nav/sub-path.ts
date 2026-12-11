/*
 * Original code for Seikou: where a sub-path's stream plays at a playlist time (the SubPlayItem's sync fields and
 * clip entries), which libbluray does not resolve.
 *
 * Copyright (C) 2026  Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { SubPath } from '@seikou/bdmv/mpls-parser';
import type { TimelineItem } from './timeline';

/**
 * A sub-path stream's place at a playlist time: the clip to read and the time in it.
 * @internal
 */
export interface SubPathPlace {
  /** The clip entry the stream's `subClipId` names in the SubPlayItem playing. */
  readonly clipId: string;
  /** That clip's STC sequence. */
  readonly stcId: number;
  /** The index of the SubPlayItem in its sub-path. */
  readonly item: number;
  /** The clip time (45 kHz) that plays at the playlist time asked for. */
  readonly clip45: number;
  /** The SubPlayItem's IN and OUT times (45 kHz clip time). */
  readonly in45: number;
  readonly out45: number;
}

/**
 * Resolves a stream entry's `subPathId` and `subClipId` at `playlist45` (45 kHz playlist time) as a player does: the
 * sub-path, then the SubPlayItem that has started there (each starts where its `syncPts` lies in the play item
 * `syncPlayItemId`; the latest to have started is the one playing), then the clip entry `subClipId` of that item (a
 * multi-clip item has one per id). The clip time is the item's IN time plus the time since its start.
 *
 * Null when the sub-path has no item that has started, and when an item's sync fields can't be read as a place (the
 * play item is not there, or `syncPts` lies outside it): the caller then falls back to the first clip on the main
 * clip's own times, as before.
 * @internal
 */
export function subPathPlace(subPaths: readonly SubPath[], items: readonly TimelineItem[], subPathId: number, subClipId: number, playlist45: number): SubPathPlace | null {
  const path = subPaths[subPathId];
  if (!path) return null;
  let best: { readonly index: number; readonly start: number } | null = null;
  for (const [index, sub] of path.items.entries()) {
    const item = items[sub.syncPlayItemId];
    if (!item || sub.syncPts < item.inTime || sub.syncPts > item.outTime) return null;
    const start = item.start + (sub.syncPts - item.inTime);
    if (start <= playlist45 && (best === null || start >= best.start)) best = { index, start };
  }
  if (!best) return null;
  const sub = path.items[best.index]!;
  const clip = sub.clips[subClipId] ?? sub.clips[0]!;
  return { clipId: clip.clipId, stcId: clip.stcId, item: best.index, clip45: sub.inTime + (playlist45 - best.start), in45: sub.inTime, out45: sub.outTime };
}
