// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { FansubBatch } from '@seikou/nas/nas-api';
import { NasHttpError } from './nas-client';
import { useFansubBatch } from './use-fansub-batch';

const batch = (state: FansubBatch['state'], ready = 0): FansubBatch => ({
  id: 'b1',
  state,
  items: [2, 3, 4].map((episode, i) => ({ episode, discKey: 'd', playlistId: '00001', status: i < ready ? 'ready' : 'queued' })),
});

const tick = (ms = 0): Promise<void> => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useFansubBatch', () => {
  it('asks every 2 s with the menu open, every 10 s with it closed, and stops once the batch ends', async () => {
    const ask = vi.fn<(id: string) => Promise<FansubBatch>>().mockResolvedValue(batch('running', 1));
    const nas = { batch: ask };
    const { result, rerender } = renderHook(({ open }) => useFansubBatch(nas, 'b1', open), { initialProps: { open: true } });
    await tick();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(result.current.batch?.state).toBe('running');
    await tick(2000);
    expect(ask).toHaveBeenCalledTimes(2);
    rerender({ open: false });
    await tick();
    const closedAt = ask.mock.calls.length;
    await tick(9000);
    expect(ask).toHaveBeenCalledTimes(closedAt);
    ask.mockResolvedValue(batch('done', 3));
    await tick(1000);
    expect(ask).toHaveBeenCalledTimes(closedAt + 1);
    expect(result.current.batch?.state).toBe('done');
    await tick(60_000);
    expect(ask).toHaveBeenCalledTimes(closedAt + 1);
  });

  it('asks nothing without a batch, and stops asking when unmounted', async () => {
    const ask = vi.fn(async () => batch('running'));
    const nas = { batch: ask };
    const none = renderHook(() => useFansubBatch(nas, null, true));
    await tick(10_000);
    expect(ask).not.toHaveBeenCalled();
    expect(none.result.current.batch).toBeNull();
    const some = renderHook(() => useFansubBatch(nas, 'b1', true));
    await tick();
    some.unmount();
    await tick(10_000);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('forgets a batch the NAS no longer knows, and takes the answer of a stop', async () => {
    const ask = vi.fn<(id: string) => Promise<FansubBatch>>().mockResolvedValueOnce(batch('running')).mockRejectedValue(new NasHttpError(404, null));
    const nas = { batch: ask };
    const { result } = renderHook(() => useFansubBatch(nas, 'b1', true));
    await tick();
    act(() => result.current.replace(batch('stopped', 1)));
    expect(result.current.batch?.state).toBe('stopped');
    await tick(10_000);
    expect(ask).toHaveBeenCalledTimes(1);

    const forgotten = { batch: vi.fn(async (): Promise<FansubBatch> => { throw new NasHttpError(404, null); }) };
    const gone = renderHook(() => useFansubBatch(forgotten, 'b2', true));
    await tick();
    expect(gone.result.current.batch).toBeNull();
    expect(gone.result.current.gone).toBe(true);
  });
});
