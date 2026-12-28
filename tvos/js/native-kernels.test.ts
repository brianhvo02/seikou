// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { nativeKernels, type KernelNatives } from './native-kernels';

const answering = (done: boolean, frames: number): KernelNatives => ({
  kernelMix: vi.fn(() => done),
  kernelFilter: vi.fn(() => frames),
  kernelInterleave: vi.fn(() => done),
  kernelDeinterleave: vi.fn(() => done),
  kernelAdd: vi.fn(() => done),
});

describe('the sound kernels on the app', () => {
  it('leave the work to the app where it does it', () => {
    const native = answering(true, 3);
    const log = vi.fn();
    const out = new Float32Array(2);
    const kernels = nativeKernels(native, log);
    kernels.add(out, 0, Float32Array.of(1, 1), 0, 2, 1);
    expect(kernels.filter(out, 1, out, 1, 1, 1, 0, 2, out)).toBe(3);
    expect([...out]).toEqual([0, 0]);
    expect(native.kernelAdd).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it('do in script what the app refuses, and say so once a kernel', () => {
    const log = vi.fn();
    const kernels = nativeKernels(answering(false, -1), log);
    const out = new Float32Array(2);
    kernels.add(out, 0, Float32Array.of(1, 2), 0, 2, 1);
    kernels.add(out, 0, Float32Array.of(1, 2), 0, 2, 1);
    expect([...out]).toEqual([2, 4]);
    const mixed = new Float32Array(1);
    kernels.mix(Float32Array.of(0.5, 0.25), 1, 2, Float64Array.of(1, 1), mixed, 1);
    expect(mixed[0]).toBe(0.75);
    const filtered = new Float32Array(2);
    expect(kernels.filter(Float32Array.of(0.5, 0.25), 1, Float32Array.of(1), 1, 1, 1, 0, 2, filtered)).toBe(2);
    expect([...filtered]).toEqual([0.5, 0.25]);
    const together = new Float32Array(2);
    kernels.interleave([Float32Array.of(1), Float32Array.of(2)], 1, together);
    expect([...together]).toEqual([1, 2]);
    const planes = [new Float32Array(1), new Float32Array(1)];
    kernels.deinterleave(together, 1, planes);
    expect(planes.map((p) => p[0])).toEqual([1, 2]);
    expect(log.mock.calls.map(([line]) => line.split(':')[0])).toEqual(['sound kernel add', 'sound kernel mix', 'sound kernel filter', 'sound kernel interleave', 'sound kernel deinterleave']);
  });
});
