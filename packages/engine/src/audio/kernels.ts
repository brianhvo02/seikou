// SPDX-License-Identifier: LGPL-3.0-or-later

/**
 * The sound's loops over every sample, apart from the rules that decide what they are given: a host whose script runs
 * without a JIT can put its own in their place (`PlayerDeps.audioKernels`). Each writes only into the arrays it is
 * handed as outputs, and gives the script kernels' samples.
 * @internal
 */
export interface AudioKernels {
  /**
   * Mixes `frames` interleaved frames of `sourceCount` channels through `matrix` (`outCount` rows of `sourceCount`
   * gains) into `out`, frames of `outCount` channels, silent to begin with.
   */
  mix(samples: Float32Array, frames: number, sourceCount: number, matrix: Float64Array, out: Float32Array, outCount: number): void;
  /**
   * A polyphase filter over interleaved frames of `channels` samples. `input` holds `taps - 1` frames of history and
   * then the chunk; `coeffs` holds `up` phases of `taps` gains, phase p's k-th for the frame k before the newest. Output
   * frames stand at positions `pos`, `pos + down`, … below `limit`, in 1/`up` of an input frame from the chunk's first.
   * Writes them to `out` and answers how many.
   */
  filter(input: Float32Array, channels: number, coeffs: Float32Array, taps: number, up: number, down: number, pos: number, limit: number, out: Float32Array): number;
  /** Writes the first `frames` samples of each plane into `out` as interleaved frames, a channel a plane. */
  interleave(planes: readonly Float32Array[], frames: number, out: Float32Array): void;
  /** Writes `frames` interleaved frames of `samples` into the planes, a channel a plane. */
  deinterleave(samples: Float32Array, frames: number, planes: readonly Float32Array[]): void;
  /** Adds `length` samples of `samples` from `from`, times `gain`, to `out` from `at`. */
  add(out: Float32Array, at: number, samples: Float32Array, from: number, length: number, gain: number): void;
}

/**
 * The source channel each output channel takes as it is (-1: silence), when `matrix` only places channels: no row has
 * more than one gain, and that one is 1. Else null.
 */
function placement(matrix: Float64Array, sourceCount: number, outCount: number): number[] | null {
  const places: number[] = [];
  for (let i = 0; i < outCount; i++) {
    let from = -1;
    for (let j = 0; j < sourceCount; j++) {
      const g = matrix[i * sourceCount + j];
      if (g === 0) continue;
      if (g !== 1 || from >= 0) return null;
      from = j;
    }
    places.push(from);
  }
  return places;
}

/** The filter's sums, one a channel, kept from call to call. */
let sums = new Float64Array(8);

/** The kernels in script: what every host gets that brings none of its own. @internal */
export const scriptKernels: AudioKernels = {
  mix(samples, frames, sourceCount, matrix, out, outCount) {
    const places = placement(matrix, sourceCount, outCount);
    if (places) {
      for (let i = 0; i < outCount; i++) {
        const j = places[i]!;
        // the sum of one term, so that a negative zero comes out as the sum makes it
        if (j >= 0) for (let f = 0; f < frames; f++) out[f * outCount + i] = samples[f * sourceCount + j]! + 0;
      }
      return;
    }
    for (let f = 0; f < frames; f++) {
      const src = f * sourceCount;
      const dst = f * outCount;
      for (let i = 0; i < outCount; i++) {
        const row = i * sourceCount;
        let v = 0;
        for (let j = 0; j < sourceCount; j++) {
          const g = matrix[row + j];
          if (g !== 0) v += samples[src + j] * g;
        }
        out[dst + i] = v;
      }
    }
  },

  filter(input, channels, coeffs, taps, up, down, pos, limit, out) {
    if (sums.length < channels) sums = new Float64Array(channels);
    const acc = sums;
    let frames = 0;
    for (; pos < limit; pos += down) {
      const newest = taps - 1 + Math.floor(pos / up);
      const phase = (pos % up) * taps;
      acc.fill(0);
      for (let k = 0; k < taps; k++) {
        const idx = (newest - k) * channels;
        const c = coeffs[phase + k];
        for (let j = 0; j < channels; j++) acc[j] += input[idx + j] * c;
      }
      for (let j = 0; j < channels; j++) out[frames * channels + j] = acc[j];
      frames++;
    }
    return frames;
  },

  interleave(planes, frames, out) {
    const channels = planes.length;
    for (let c = 0; c < channels; c++) {
      const p = planes[c]!;
      for (let i = 0; i < frames; i++) out[i * channels + c] = p[i];
    }
  },

  deinterleave(samples, frames, planes) {
    const channels = planes.length;
    for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) planes[c]![i] = samples[i * channels + c];
  },

  add(out, at, samples, from, length, gain) {
    for (let i = 0; i < length; i++) out[at + i] = out[at + i]! + samples[from + i]! * gain;
  },
};
