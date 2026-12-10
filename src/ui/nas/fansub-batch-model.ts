// SPDX-License-Identifier: LGPL-3.0-or-later
import type { FansubBatch, FansubBatchItem, FansubPickStatus } from '@seikou/nas/nas-api';

/**
 * The Subtitles menu's progress for Anime Tosho picks, pure: a pick's stepped bar, and the row of a season batch (the
 * same track for the season's other episodes) with its counts, its failures and how often it is asked for.
 */

/** A pick's steps, in order: its bar is at the first while the NAS fetches the track, at the second while it lines it up. */
export const PICK_STEPS = ['Downloading', 'Lining up'] as const;

/** How often a pick's stage is asked for while its bar shows. */
export const PICK_POLL_MS = 1000;

/** The step (1-based, of PICK_STEPS) a pick's stage puts its bar at; `none` (not started yet, or an older NAS) keeps `at`. */
export function pickStep(stage: FansubPickStatus['stage'], at: number): number {
  if (stage === 'downloading') return 1;
  if (stage === 'lining-up' || stage === 'ready') return 2;
  return at;
}

/** A batch's row: episodes ready and failed (a stop's leftovers not counted) of all, the bar's share, and its words. */
export interface BatchSummary {
  readonly ready: number;
  readonly failed: number;
  readonly total: number;
  /** ready / total, for the bar. */
  readonly fraction: number;
  /** "Subtitles for 11 episodes". */
  readonly title: string;
  /** "5 ready · 1 failed", with "· stopped" once stopped. */
  readonly text: string;
}

const failedOnItsOwn = (i: FansubBatchItem): boolean => i.status === 'failed' && i.reason !== 'stopped';

/** Sums a batch up for its row in the Subtitles menu. */
export function batchSummary(b: FansubBatch): BatchSummary {
  const total = b.items.length;
  const ready = b.items.filter((i) => i.status === 'ready').length;
  const failed = b.items.filter(failedOnItsOwn).length;
  const words = [`${ready} ready`];
  if (failed > 0) words.push(`${failed} failed`);
  if (b.state === 'stopped') words.push('stopped');
  return {
    ready,
    failed,
    total,
    fraction: total === 0 ? 0 : ready / total,
    title: `Subtitles for ${total} episode${total === 1 ? '' : 's'}`,
    text: words.join(' · '),
  };
}

const REASONS: Record<NonNullable<FansubBatchItem['reason']>, string> = {
  stopped: 'stopped',
  unavailable: "couldn't reach Anime Tosho",
  'not-found': 'no file or track for it in the release',
  empty: 'the track is empty',
};

/** The row's detail: each episode that failed on its own (not by a stop), in episode order, with why. */
export function batchFailures(b: FansubBatch): string[] {
  return b.items
    .filter(failedOnItsOwn)
    .sort((x, y) => x.episode - y.episode)
    .map((i) => `Episode ${i.episode}: ${i.reason ? REASONS[i.reason] : "couldn't get it"}`);
}

/** How often a running batch is asked for: every 2 s while the Subtitles menu is open, else every 10 s. */
export function pollMs(menuOpen: boolean): number {
  return menuOpen ? 2000 : 10000;
}
