// SPDX-License-Identifier: LGPL-3.0-or-later
// What the sound costs the script's thread, which the video shares: the time in the decoders' calls, in mixing and rate
// conversion, in the ring's write and in the push to the output, said in the app's log against the sound played
// meanwhile. The clock is read around whole calls, never around a sample.
import { OUTPUT_SAMPLE_RATE } from '@seikou/engine/audio/ring';
import type { AudioDecodeResult, AudioDecoder, AudioDecoderFactory } from '@seikou/engine/decode/audio-decoder';

/** The parts the time is told in. */
export type SoundPart = 'decode' | 'mix' | 'write' | 'push';

/** The frames of sound after which a disc's first line is said: 10 s. */
const FIRST_AFTER = 10 * OUTPUT_SAMPLE_RATE;

/** The sound's times since the last line, and the frames of it handed to the output meanwhile. */
export class SoundTime {
  private ms: Record<SoundPart, number> = { decode: 0, mix: 0, write: 0, push: 0 };
  private frames = 0;
  /** Whether this disc's first line has been said. */
  private said = false;

  constructor(
    private readonly now: () => number,
    private readonly log: (line: string) => void,
    private readonly channels: () => number,
  ) {}

  /** What `run` answers, its time counted to `part`. */
  time = <T>(part: SoundPart, run: () => T): T => {
    const from = this.now();
    try {
      return run();
    } finally {
      this.ms[part] += this.now() - from;
    }
  };

  /** `frames` of sound were handed to the output: a disc's first line is said once it has had 10 s of them. */
  played(frames: number): void {
    this.frames += frames;
    if (!this.said && this.frames >= FIRST_AFTER) {
      this.said = true;
      this.say();
    }
  }

  /**
   * The disc stops: says what its sound cost since the first line (or from its start), and starts over. Less than a
   * second of sound is not said: a rate worked out of so little says nothing.
   */
  stop(): void {
    if (this.frames >= OUTPUT_SAMPLE_RATE) this.say();
    this.clear();
    this.said = false;
  }

  private say(): void {
    const seconds = this.frames / OUTPUT_SAMPLE_RATE;
    const each = (part: SoundPart): string => (this.ms[part] / seconds).toFixed(1);
    const all = (this.ms.decode + this.ms.mix + this.ms.write + this.ms.push) / seconds;
    this.log(`sound time: ${all.toFixed(1)} ms of script per second played (decode ${each('decode')}, mix ${each('mix')}, write ${each('write')}, push ${each('push')}), ${this.channels()} channels`);
    this.clear();
  }

  private clear(): void {
    this.ms = { decode: 0, mix: 0, write: 0, push: 0 };
    this.frames = 0;
  }
}

/** `make`'s decoders, the time in their calls counted to `decode`. */
export function timedDecoders(make: AudioDecoderFactory, time: SoundTime['time']): AudioDecoderFactory {
  return async (codingType, options) => {
    const decoder = await make(codingType, options);
    const timed = (run: () => AudioDecodeResult): AudioDecodeResult => time('decode', run);
    const wrapped: AudioDecoder = {
      decode: (unit) => timed(() => decoder.decode(unit)),
      reset: () => decoder.reset(),
      close: () => decoder.close(),
    };
    // what a decoder may lack stays lacking
    if (decoder.end) wrapped.end = () => timed(() => decoder.end!());
    if (decoder.takeOutput) wrapped.takeOutput = () => timed(() => decoder.takeOutput!());
    if (decoder.flush) wrapped.flush = () => decoder.flush!();
    if (decoder.pendingFromUs) wrapped.pendingFromUs = () => decoder.pendingFromUs!();
    if (decoder.decoding) wrapped.decoding = () => decoder.decoding!();
    return wrapped;
  };
}
