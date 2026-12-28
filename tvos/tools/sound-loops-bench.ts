// SPDX-License-Identifier: LGPL-3.0-or-later
// What the script's own part of the sound costs, over the engine's functions as the app runs them: a stream's chunks
// through the rate converter, the writer (mix and ring write) and the push to the output. Run by sound-loops-bench.sh
// in JavaScriptCore's shell with its JIT off, as the app's script runs.
import { AudioWriter } from '@seikou/engine/audio/audio-writer';
import { SURROUND_51, SURROUND_71, STEREO, type ChannelLayout, type OutputChannels } from '@seikou/engine/audio/channel-map';
import { Control, createRing, RingWriter, ringViews } from '@seikou/engine/audio/ring';
import { Decimator } from '@seikou/engine/decode/decimator';
import { Resampler } from '@seikou/engine/decode/resampler';
import { pushFromRing } from '../js/engine-parts';

declare function print(line: string): void;
declare function preciseTime(): number;

/** Seconds of sound each case plays. */
const SECONDS = 10;

/** Milliseconds per second of sound to play `SECONDS` of a `source` stream at `rate` into a ring of `out` channels. */
function time(source: ChannelLayout, out: OutputChannels, rate: number): number {
  const views = ringViews(createRing(48_000, 2, out));
  const ring = new RingWriter(views, () => preciseTime() * 1000);
  const writer = new AudioWriter(ring);
  writer.start(0);
  Atomics.store(views.control, Control.Playing, 1);
  const convert = rate === 48_000 ? null : rate === 96_000 ? new Decimator(2) : new Resampler(rate);
  // a DTS-HD frame's 512 samples at 48 kHz, twice as many at twice the rate
  const frames = rate > 48_000 ? 1024 : 512;
  const samples = new Float32Array(frames * source.length).map((_, i) => Math.sin(i * 0.01) * 0.3);
  const chunks = Math.ceil((SECONDS * rate) / frames);
  const from = preciseTime();
  for (let n = 0; n < chunks; n++) {
    let chunk = { ptsUs: (n * frames * 1e6) / rate, sampleRate: rate, frames, channels: source, samples };
    if (convert) chunk = convert.process(chunk) as typeof chunk;
    writer.enqueue(chunk);
    pushFromRing(views, () => 0, ring.buffered());
  }
  return ((preciseTime() - from) * 1000) / SECONDS;
}

const cases: readonly (readonly [string, ChannelLayout, OutputChannels, number])[] = [
  ['5.1 to stereo, 48 kHz', SURROUND_51, 2, 48_000],
  ['5.1 to a 7.1 ring, 48 kHz', SURROUND_51, 8, 48_000],
  ['7.1 to a 7.1 ring, 48 kHz', SURROUND_71, 8, 48_000],
  ['7.1 to a 5.1 ring, 48 kHz', SURROUND_71, 6, 48_000],
  ['stereo to stereo, 96 kHz', STEREO, 2, 96_000],
  ['5.1 to a 5.1 ring, 96 kHz', SURROUND_51, 6, 96_000],
  ['7.1 to a 7.1 ring, 96 kHz', SURROUND_71, 8, 96_000],
  ['7.1 to a 7.1 ring, 88.2 kHz', SURROUND_71, 8, 88_200],
];
for (const [name, source, out, rate] of cases) print(`${name}: ${time(source, out, rate).toFixed(1)} ms per second of sound`);
