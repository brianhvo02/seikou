// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { Decimator } from '../decode/decimator';
import { Resampler } from '../decode/resampler';
import { AudioWriter } from './audio-writer';
import { SURROUND_51 } from './channel-map';
import { scriptKernels } from './kernels';
import { RingWriter, createRing, ringViews } from './ring';

/** The script kernels, watched. */
function watched() {
  return { ...scriptKernels, mix: vi.fn(scriptKernels.mix), filter: vi.fn(scriptKernels.filter), add: vi.fn(scriptKernels.add) };
}

describe('the sound kernels a host brings', () => {
  const chunk = (sampleRate: number, frames: number) => ({ ptsUs: 0, sampleRate, frames, channels: SURROUND_51, samples: new Float32Array(frames * 6).fill(0.25) });

  it('are what the writer mixes and adds with', () => {
    const kernels = watched();
    const writer = new AudioWriter(new RingWriter(ringViews(createRing(48_000, 1))), kernels);
    writer.start(0);
    writer.setSecondary(true);
    writer.enqueueSecondary(chunk(48_000, 100));
    writer.enqueue(chunk(48_000, 100));
    expect(kernels.mix).toHaveBeenCalledTimes(2);
    expect(kernels.add).toHaveBeenCalledOnce();
  });

  it('are what the rate converters filter with', () => {
    const kernels = watched();
    expect(new Decimator(2, undefined, kernels).process(chunk(96_000, 100)).frames).toBe(50);
    expect(new Resampler(44_100, kernels).process(chunk(44_100, 147)).frames).toBe(160);
    expect(kernels.filter).toHaveBeenCalledTimes(2);
  });

  it('leave the writer\'s measure told of its mix and its writes', () => {
    const parts: string[] = [];
    const writer = new AudioWriter(new RingWriter(ringViews(createRing(48_000, 1))), undefined, (part, run) => {
      parts.push(part);
      return run();
    });
    writer.start(0);
    writer.enqueue(chunk(48_000, 100));
    writer.fillSilenceTo(10_000);
    expect(parts).toEqual(['mix', 'write', 'write']);
  });
});
