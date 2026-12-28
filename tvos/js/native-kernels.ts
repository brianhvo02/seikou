// SPDX-License-Identifier: LGPL-3.0-or-later
// The engine's sound kernels on the app's C loops (Sources/Player/audio-kernels.c), since the script runs without a JIT.
// The script decides everything that is mixed and converted; C only does the arithmetic it is handed. A call the app
// refuses (an array too short for its counts) is done by the engine's script loop.
import { scriptKernels, type AudioKernels } from '@seikou/engine/audio/kernels';

/** The app's loops (AudioKernelNatives.swift): `AudioKernels`' functions, each answering whether C did it. */
export interface KernelNatives {
  kernelMix(samples: Float32Array, frames: number, sourceCount: number, matrix: Float64Array, out: Float32Array, outCount: number): boolean;
  /** The frames written, or -1 where C did nothing. */
  kernelFilter(input: Float32Array, channels: number, coeffs: Float32Array, taps: number, up: number, down: number, pos: number, limit: number, out: Float32Array): number;
  kernelInterleave(planes: readonly Float32Array[], frames: number, out: Float32Array): boolean;
  kernelDeinterleave(samples: Float32Array, frames: number, planes: readonly Float32Array[]): boolean;
  kernelAdd(out: Float32Array, at: number, samples: Float32Array, from: number, length: number, gain: number): boolean;
}

/** The kernels on `native`; `log` is told of the first call of each the app refuses. */
export function nativeKernels(native: KernelNatives, log: (line: string) => void): AudioKernels {
  const told = new Set<keyof AudioKernels>();
  const refused = (which: keyof AudioKernels): void => {
    if (!told.has(which)) log(`sound kernel ${which}: not done by the app, so by the script`);
    told.add(which);
  };
  return {
    mix(samples, frames, sourceCount, matrix, out, outCount) {
      if (native.kernelMix(samples, frames, sourceCount, matrix, out, outCount)) return;
      refused('mix');
      scriptKernels.mix(samples, frames, sourceCount, matrix, out, outCount);
    },
    filter(input, channels, coeffs, taps, up, down, pos, limit, out) {
      const frames = native.kernelFilter(input, channels, coeffs, taps, up, down, pos, limit, out);
      if (frames >= 0) return frames;
      refused('filter');
      return scriptKernels.filter(input, channels, coeffs, taps, up, down, pos, limit, out);
    },
    interleave(planes, frames, out) {
      if (native.kernelInterleave(planes, frames, out)) return;
      refused('interleave');
      scriptKernels.interleave(planes, frames, out);
    },
    deinterleave(samples, frames, planes) {
      if (native.kernelDeinterleave(samples, frames, planes)) return;
      refused('deinterleave');
      scriptKernels.deinterleave(samples, frames, planes);
    },
    add(out, at, samples, from, length, gain) {
      if (native.kernelAdd(out, at, samples, from, length, gain)) return;
      refused('add');
      scriptKernels.add(out, at, samples, from, length, gain);
    },
  };
}
