// SPDX-License-Identifier: LGPL-3.0-or-later
// Writes what the engine's script kernels make of the calls the engine's own mix and rate converters give them into
// tvos/app/Tests/kernel-fixture.{json,bin}, for the app's C loops to be held to (AudioKernelTests.swift):
// npm run tvos:kernel-fixture. With `--check` it fails when they differ from what it would write.
import { readFileSync, writeFileSync } from 'node:fs';
import { applyMix, mixMatrix, STEREO, SURROUND_51, SURROUND_71, type ChannelLayout } from '@seikou/engine/audio/channel-map';
import { scriptKernels, type AudioKernels } from '@seikou/engine/audio/kernels';
import { Decimator } from '@seikou/engine/decode/decimator';
import { Resampler } from '@seikou/engine/decode/resampler';

/** A run of floats in the .bin: where it starts, in bytes, and how many it has. */
export interface KernelFixtureArray {
  readonly kind: 'f32' | 'f64';
  readonly at: number;
  readonly length: number;
}

/** One call of a kernel: its arguments as they were, and what it left in the arrays it writes. */
export interface KernelFixtureCall {
  /** What the call belongs to. */
  readonly label: string;
  readonly kernel: keyof AudioKernels;
  readonly args: readonly (number | KernelFixtureArray | { readonly planes: readonly KernelFixtureArray[] })[];
  /** The frames `filter` answered. */
  readonly frames?: number;
  /** The arrays written, by the argument's place (and the plane's, among planes), as they are after. */
  readonly written: readonly { readonly arg: number; readonly plane?: number; readonly after: KernelFixtureArray }[];
}

const blocks: Buffer[] = [];
const kept = new Map<string, number>();
let size = 0;

/** `values` in the .bin, once however often they are passed. */
function store(values: Float32Array | Float64Array): KernelFixtureArray {
  const bytes = Buffer.from(new Uint8Array(values.buffer, values.byteOffset, values.byteLength).slice().buffer);
  const key = bytes.toString('base64');
  let at = kept.get(key);
  if (at === undefined) {
    at = size;
    kept.set(key, at);
    // every array starts on a double's boundary
    const block = Buffer.alloc(Math.ceil(bytes.length / 8) * 8);
    bytes.copy(block);
    blocks.push(block);
    size += block.length;
  }
  return { kind: values instanceof Float64Array ? 'f64' : 'f32', at, length: values.length };
}

const calls: KernelFixtureCall[] = [];
let label = '';

type Argument = number | Float32Array | Float64Array | readonly Float32Array[];

/** Runs the script kernel and keeps the call; `outputs` are the places of the arguments it writes. */
function keep(kernel: keyof AudioKernels, args: readonly Argument[], outputs: readonly number[]): number | undefined {
  const given = args.map((a) => (typeof a === 'number' ? a : ArrayBuffer.isView(a) ? store(a) : { planes: a.map(store) }));
  const answer = (scriptKernels[kernel] as (...all: readonly Argument[]) => number | undefined)(...args);
  const written = outputs.flatMap((arg) => {
    const a = args[arg] as Float32Array | readonly Float32Array[];
    return ArrayBuffer.isView(a) ? [{ arg, after: store(a) }] : a.map((plane, p) => ({ arg, plane: p, after: store(plane) }));
  });
  calls.push({ label, kernel, args: given, ...(answer === undefined ? {} : { frames: answer }), written });
  return answer;
}

const recording: AudioKernels = {
  mix: (...a) => void keep('mix', a, [4]),
  filter: (...a) => keep('filter', a, [8])!,
  interleave: (...a) => void keep('interleave', a, [2]),
  deinterleave: (...a) => void keep('deinterleave', a, [2]),
  add: (...a) => void keep('add', a, [0]),
};

let seed = 1;
/** Sound with nothing regular in it, the same at every run: floats from -1 to 1, a negative zero now and then. */
function sound(length: number): Float32Array {
  return Float32Array.from({ length }, (_, i) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return i % 41 === 7 ? -0 : (seed / 2_147_483_647) * 2 - 1;
  });
}

/** 7.1 with its channels in another order, so that into 7.1 they are only placed. */
const SHUFFLED: ChannelLayout = ['FR', 'FL', 'LFE', 'FC', 'SL', 'SR', 'BL', 'BR'];
/** 5.1 as FFmpeg names it, with its surrounds behind. */
const BACK_51: ChannelLayout = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'];

const mixes: readonly (readonly [string, ChannelLayout, ChannelLayout])[] = [
  ['5.1 to stereo', SURROUND_51, STEREO],
  ['5.1 to 7.1', BACK_51, SURROUND_71],
  ['7.1 to 7.1, permuting', SHUFFLED, SURROUND_71],
  ['7.1 to 5.1', SURROUND_71, SURROUND_51],
];
for (const [name, source, output] of mixes) {
  for (const frames of [0, 1, 257]) {
    label = `${name}, ${frames} frames`;
    applyMix(sound(frames * source.length), frames, source.length, mixMatrix(source, output), output.length, recording);
  }
}

/** Chunks a converter is given one after another: its history carries over, past an empty one and one of a frame. */
const CHUNKS = [200, 1, 0, 137];
for (const rate of [96_000, 88_200]) {
  for (const channels of [STEREO, SURROUND_51, SURROUND_71]) {
    const convert = rate === 96_000 ? new Decimator(2, undefined, recording) : new Resampler(rate, recording);
    for (const frames of CHUNKS) {
      label = `${rate} Hz to 48 kHz, ${channels.length} channels, a chunk of ${frames}`;
      convert.process({ ptsUs: 0, sampleRate: rate, frames, channels, samples: sound(frames * channels.length) });
    }
  }
}

for (const channels of [2, 6]) {
  for (const frames of [0, 1, 100]) {
    label = `${channels} planes of ${frames}`;
    const planes = Array.from({ length: channels }, () => sound(frames));
    recording.interleave(planes, frames, new Float32Array(frames * channels));
    recording.deinterleave(sound(frames * channels), frames, Array.from({ length: channels }, () => new Float32Array(frames)));
  }
}

for (const [length, gain] of [[0, 1], [1, 1], [300, 1], [300, 0.7]] as const) {
  label = `${length} samples added at ${gain}`;
  recording.add(sound(length + 5), 3, sound(length + 4), 2, length, gain);
}

const files: readonly (readonly [name: string, bytes: Uint8Array])[] = [
  ['kernel-fixture.json', Buffer.from(`${JSON.stringify({ calls })}\n`)],
  ['kernel-fixture.bin', Buffer.concat(blocks)],
];
const check = process.argv.includes('--check');
for (const [name, bytes] of files) {
  const path = new URL(`../app/Tests/${name}`, import.meta.url);
  if (!check) {
    writeFileSync(path, bytes);
  } else if (!readFileSync(path).equals(bytes)) {
    console.error(`${name} is stale: run npm run tvos:kernel-fixture`);
    process.exitCode = 1;
  }
}
