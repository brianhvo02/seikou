// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { FansubBatch, FansubBatchItem } from '@seikou/nas/nas-api';
import { batchFailures, batchSummary, PICK_STEPS, pickStep, pollMs } from './fansub-batch-model';

const item = (episode: number, status: FansubBatchItem['status'], reason?: FansubBatchItem['reason']): FansubBatchItem => ({
  episode,
  discKey: 'd',
  playlistId: '00001',
  status,
  ...(reason ? { reason } : {}),
});

/** 11 episodes: 5 ready, 1 failed (not found), the rest on their way. */
const batch = (state: FansubBatch['state'] = 'running'): FansubBatch => ({
  id: 'b1',
  state,
  items: [
    ...[2, 3, 4, 5, 6].map((e) => item(e, 'ready')),
    item(7, 'failed', 'not-found'),
    item(8, 'downloading'),
    item(9, 'lining-up'),
    ...[10, 11, 12].map((e) => item(e, 'queued')),
  ],
});

describe('fansub batch model', () => {
  it('sums a batch up: how many are ready and failed, as a bar and in words', () => {
    expect(batchSummary(batch())).toEqual({ ready: 5, failed: 1, total: 11, fraction: 5 / 11, title: 'Subtitles for 11 episodes', text: '5 ready · 1 failed' });
  });

  it('leaves out failures when there are none, and says when the batch was stopped', () => {
    const none: FansubBatch = { id: 'b', state: 'running', items: [item(2, 'ready'), item(3, 'queued')] };
    expect(batchSummary(none).text).toBe('1 ready');
    expect(batchSummary({ id: 'b', state: 'running', items: [item(2, 'queued')] }).title).toBe('Subtitles for 1 episode');
    const stopped: FansubBatch = { id: 'b', state: 'stopped', items: [item(2, 'ready'), item(3, 'failed', 'stopped'), item(4, 'failed', 'empty')] };
    expect(batchSummary(stopped)).toMatchObject({ ready: 1, failed: 1, text: '1 ready · 1 failed · stopped' });
  });

  it('lists the failed episodes with why, leaving out those a stop ended', () => {
    const b: FansubBatch = { id: 'b', state: 'stopped', items: [item(3, 'failed', 'unavailable'), item(2, 'failed', 'not-found'), item(4, 'failed', 'stopped'), item(5, 'failed', 'empty')] };
    expect(batchFailures(b)).toEqual(["Episode 2: no file or track for it in the release", "Episode 3: couldn't reach Anime Tosho", 'Episode 5: the track is empty']);
  });

  it('polls every 2 s with the menu open and every 10 s otherwise', () => {
    expect(pollMs(true)).toBe(2000);
    expect(pollMs(false)).toBe(10000);
  });

  it("steps a pick's bar: downloading, then lining up", () => {
    expect(PICK_STEPS).toEqual(['Downloading', 'Lining up']);
    expect(pickStep('downloading', 1)).toBe(1);
    expect(pickStep('lining-up', 1)).toBe(2);
    expect(pickStep('ready', 1)).toBe(2);
    // an older NAS, or not started yet: stays where it was
    expect(pickStep('none', 2)).toBe(2);
  });
});
