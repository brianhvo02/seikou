/*
 * Where and when a playlist's picture-in-picture windows show.
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { Mpls } from '@seikou/bdmv/mpls-parser';
import type { Timeline } from '../nav/timeline';

/** Sub-path type of a secondary video carried in the main clip and shown in step with it (`mpls_sub_path_sync_pip`). */
const SUB_PATH_SYNC_PIP = 7;
/** `pip_timeline_sync_mainpath`: the metadata's times are the play item's clip times. */
const TIMELINE_SYNC_MAIN = 1;

/** A rectangle in pixels. */
export interface PipRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A window's place from `fromUs` on: its top left corner in pixels of the main video, and its `mpls_pip_scaling`. */
export interface PipPlace {
  /** Playlist time from which the place holds. */
  readonly fromUs: number;
  readonly x: number;
  readonly y: number;
  /** 1 unscaled, 2 half, 3 a quarter, 4 one and a half, 5 the main video's size. */
  readonly scale: number;
}

/** One stretch of a playlist over which a secondary video stream has a picture to show. */
export interface PipWindow {
  /** The play item the window lies in. */
  readonly item: number;
  /** The secondary video stream's number in that play item's STN table, from 1. */
  readonly stream: number;
  /** Playlist time the window opens. */
  readonly startUs: number;
  /** Playlist time the window closes. */
  readonly endUs: number;
  /** The window's places in time order; never empty. */
  readonly places: readonly PipPlace[];
  /** The highest luma value that is transparent, or null without a luma key. */
  readonly lumaKey: number | null;
}

/**
 * The picture-in-picture windows of a playlist whose secondary video is carried in the main clip (sub-path type 7): one
 * per sub play item and secondary video stream that names its sub-path. A window opens at the sub play item's
 * synchronisation time in its play item and lasts the sub play item's length, cut to the play item. Its places come
 * from the playlist's picture-in-picture metadata for that play item and stream when that is on the main path's time;
 * without metadata the window sits unscaled at the top left. Asynchronous windows (sub-path type 6) are not listed.
 */
export function pipWindows(mpls: Pick<Mpls, 'playItems' | 'subPaths' | 'pipMetadata'>, timeline: Timeline): PipWindow[] {
  const out: PipWindow[] = [];
  mpls.subPaths.forEach((path, pathIndex) => {
    if (path.type !== SUB_PATH_SYNC_PIP) return;
    for (const sub of path.items) {
      const item = mpls.playItems[sub.syncPlayItemId];
      if (!item) continue;
      const itemStartUs = timeline.itemStartUs(sub.syncPlayItemId);
      const itemEndUs = itemStartUs + ((item.outTime - item.inTime) * 1_000_000) / 45_000;
      const startUs = Math.max(itemStartUs, timeline.toPlaylistUs(sub.syncPlayItemId, sub.syncPts * 2).us);
      const endUs = Math.min(itemEndUs, timeline.toPlaylistUs(sub.syncPlayItemId, sub.syncPts * 2).us + ((sub.outTime - sub.inTime) * 1_000_000) / 45_000);
      if (endUs <= startUs) continue;
      item.stn.secondaryVideo.forEach((entry, n) => {
        if (entry.streamType !== 3 || entry.subPathId !== pathIndex) return;
        const meta = mpls.pipMetadata.find((m) => m.clipRef === sub.syncPlayItemId && m.secondaryVideoRef === n && m.timelineType === TIMELINE_SYNC_MAIN);
        const places = (meta?.positions ?? []).map((p): PipPlace => ({ fromUs: timeline.toPlaylistUs(sub.syncPlayItemId, p.time * 2).us, x: p.x, y: p.y, scale: p.scale }));
        places.sort((a, b) => a.fromUs - b.fromUs);
        out.push({
          item: sub.syncPlayItemId,
          stream: n + 1,
          startUs,
          endUs,
          places: places.length > 0 ? places : [{ fromUs: startUs, x: 0, y: 0, scale: 1 }],
          lumaKey: meta?.lumaKey ? meta.upperLimitLumaKey : null,
        });
      });
    }
  });
  return out.sort((a, b) => a.startUs - b.startUs);
}

/** The window of secondary video stream `stream` open at playlist time `us`, and its place then; null when none is. */
export function pipAt(windows: readonly PipWindow[], stream: number, us: number): { readonly window: PipWindow; readonly place: PipPlace } | null {
  const window = windows.find((w) => w.stream === stream && us >= w.startUs && us < w.endUs);
  if (!window) return null;
  // the first place holds from the window's start, whatever its own time says
  let place = window.places[0]!;
  for (const p of window.places) if (p.fromUs <= us) place = p;
  return { window, place };
}

/**
 * The window's rectangle in pixels of the main video: the secondary picture's coded size times the place's scale, or
 * the whole main picture for scale 5. An unknown scale draws unscaled.
 */
export function pipRect(place: PipPlace, secondary: { readonly width: number; readonly height: number }, main: { readonly width: number; readonly height: number }): PipRect {
  if (place.scale === 5) return { x: 0, y: 0, width: main.width, height: main.height };
  const factor = place.scale === 2 ? 0.5 : place.scale === 3 ? 0.25 : place.scale === 4 ? 1.5 : 1;
  return { x: place.x, y: place.y, width: Math.round(secondary.width * factor), height: Math.round(secondary.height * factor) };
}

/** The picture size of a Blu-ray video format (`bd_video_format_e`); 1920×1080 for one it does not know. */
export function videoFormatSize(format: number | undefined): { readonly width: number; readonly height: number } {
  switch (format) {
    case 1:
    case 3:
      return { width: 720, height: 480 };
    case 2:
    case 7:
      return { width: 720, height: 576 };
    case 5:
      return { width: 1280, height: 720 };
    case 8:
      return { width: 3840, height: 2160 };
    default:
      return { width: 1920, height: 1080 };
  }
}
