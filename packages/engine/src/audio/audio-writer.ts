import type { PcmChunk } from '../decode/lpcm';
import { applyMix, mixMatrix, outputLayout, sameLayout, type ChannelLayout, type OutputChannels } from './channel-map';
import { scriptKernels, type AudioKernels } from './kernels';
import { NIGHT_CENTRE_DB, NIGHT_LFE_DB, NightMode } from './night-mode';
import type { RingWriter } from './ring';

/** How far reading must be past a primary chunk (0.5 s of frames at 48 kHz) before it stops waiting for secondary audio. */
const SECONDARY_WAIT_FRAMES = 24_000;
/** Secondary chunks kept for primary audio still to come. */
const MAX_SECONDARY_CHUNKS = 256;
/** Time over which night mode's centre lift comes in or goes out when switched, in seconds. */
const LIFT_SWITCH_S = 0.05;
/** Frames of silence handed to a tap at a time. */
const TAP_SILENCE_FRAMES = 4096;

/**
 * Sees the PCM the ring takes, as it takes it: `interleaved` frames of the ring's `channels` (mixed, with night mode
 * and secondary audio in), the first at ring frame `ringFrame`. The samples are only valid during the call.
 */
export type AudioTap = (interleaved: Float32Array, channels: number, ringFrame: number) => void;


/**
 * Runs `run`, counting its time to the mix (and what else is done to the sound before the ring: night mode, secondary
 * audio, rate conversion) or to the ring's write: a host's measure of what sound costs it (`PlayerDeps.audioMeter`).
 * @internal
 */
export type AudioMeter = <T>(part: 'mix' | 'write', run: () => T) => T;

/** No measure: the loop is run, and nothing else. @internal */
export const unmetered: AudioMeter = (_part, run) => run();

/**
 * Places decoded PCM into the ring at the frame position implied by its PTS, mixed to the ring's channels
 * (`outputLayout` of its count; `channel-map.ts` has the rules). It runs on the engine worker; the audio thread plays
 * what it writes. Chunks that cannot fit yet wait in a queue and are written by `drain`.
 *
 * Secondary audio (a Blu-ray's second stream, mixed into the first) is added here, before the ring: the ring only
 * takes what comes after what it has. While secondary audio is on, a primary chunk is held until the secondary PCM
 * that belongs over it has come, or until reading has gone far enough past it that none will.
 *
 * Night mode (`setNightMode`) raises the centre and lowers the low-frequency channels as a chunk is mixed, and runs
 * each chunk through `NightMode` once, in order, as it is written, after the secondary audio is in it.
 */
export class AudioWriter {
  private baseUs = 0;
  private baseFrame = 0;
  /** Frame just after the last chunk written; chunks landing within one frame of it are butted against it. */
  private nextFrame: number | null = null;
  private readonly queue: PcmChunk[] = [];
  /** Primary chunks waiting for their secondary audio, in order (mixed to the output's channels). */
  private readonly held: PcmChunk[] = [];
  /** Secondary PCM not yet mixed in, in order, each at its ring frame. */
  private secondary: Array<{ at: number; readonly frames: number; readonly samples: Float32Array }> = [];
  private secondaryOn = false;
  /** Between `stop` and `start`: chunks and silence are dropped. */
  private stopped = false;
  /** Ring frame just after the last secondary chunk taken. */
  private secondaryEnd: number | null = null;
  /** The last secondary source layout and its matrix into `layout`. */
  private secondaryMix: { source: ChannelLayout; matrix: Float64Array } | null = null;
  /** Media time up to which no audio will come: silence is written there once the queue is empty (fillSilenceTo). */
  private silenceUntilUs = -Infinity;
  private readonly layout: ChannelLayout;
  /** The last source layout and its matrix into `layout`. */
  private mix: { source: ChannelLayout; matrix: Float64Array; lifted: Float64Array | null } | null = null;
  private night = false;
  /** How much of night mode's centre lift is applied, from 0 to 1: it eases over 50 ms of the chunks mixed after a switch. */
  private lift = 0;
  private readonly nightMode = new NightMode();
  /** Queued chunks that have been through `nightMode` and wait only for room in the ring. */
  private readonly processed = new WeakSet<PcmChunk>();
  /** Called with every run of frames written to the ring while set (setTap). */
  private tap: AudioTap | null = null;
  /** Zeros handed to the tap for padded silence; made at the first padding. */
  private tapZeros: Float32Array | null = null;

  constructor(
    private readonly ring: RingWriter,
    private readonly kernels: AudioKernels = scriptKernels,
    private readonly meter: AudioMeter = unmetered,
  ) {
    this.layout = outputLayout(ring.channels as OutputChannels);
  }

  /** From now on `tap` sees every run of frames written to the ring, the silence padded after the sound included (null: none). */
  setTap(tap: AudioTap | null): void {
    this.tap = tap;
  }

  /** Whether a tap is set. */
  get hasTap(): boolean {
    return this.tap !== null;
  }

  /** The speakers of the ring this writer fills. */
  get outputLayout(): ChannelLayout {
    return this.layout;
  }

  /**
   * Call before asking the ring to discard (a seek): what is queued or waiting belongs to the old position and is
   * dropped, and nothing is written until `start`. Without this, a `drain` while the discard is awaited would put the
   * old position's audio into the emptied ring.
   */
  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
    this.held.length = 0;
    this.secondary = [];
    this.secondaryEnd = null;
    this.silenceUntilUs = -Infinity;
  }

  /** Call after a discard: media time `baseUs` maps to the current read head. */
  start(baseUs: number): void {
    this.stopped = false;
    this.baseUs = baseUs;
    this.baseFrame = this.ring.readFrames();
    this.queue.length = 0;
    this.held.length = 0;
    this.secondary = [];
    this.secondaryEnd = null;
    this.nextFrame = null;
    this.silenceUntilUs = -Infinity;
    this.nightMode.reset();
    this.lift = this.night ? 1 : 0;
  }

  /**
   * Night mode is on or off from the next chunk mixed (the centre lift) and the next chunk written (the compressor):
   * louder speech and quieter effects for low volume. Both ease in or out over 50 ms of sound, so a switch while
   * playing has no step; after `start` they are fully on or off at once. Off, once eased out, leaves every sample as
   * it was decoded and mixed.
   */
  setNightMode(on: boolean): void {
    this.night = on;
    this.nightMode.setOn(on);
  }

  /**
   * Secondary audio is on or off from here: while on, primary chunks wait for the secondary PCM over them
   * (`enqueueSecondary`). Turning it off writes what was waiting as it is.
   */
  setSecondary(on: boolean): void {
    if (on === this.secondaryOn) return;
    this.secondaryOn = on;
    if (!on) {
      this.secondary = [];
      this.secondaryEnd = null;
    }
    this.release(true);
    this.drain();
  }

  /** Secondary PCM (48 kHz) to mix over the primary audio at its time; ignored while secondary audio is off. */
  enqueueSecondary(chunk: PcmChunk): void {
    if (this.stopped || !this.secondaryOn || chunk.sampleRate !== this.ring.sampleRate) return;
    let samples = chunk.samples;
    if (!sameLayout(chunk.channels, this.layout)) {
      if (!this.secondaryMix || !sameLayout(this.secondaryMix.source, chunk.channels)) this.secondaryMix = { source: chunk.channels, matrix: mixMatrix(chunk.channels, this.layout) };
      const { matrix } = this.secondaryMix;
      samples = this.meter('mix', () => applyMix(chunk.samples, chunk.frames, chunk.channels.length, matrix, this.layout.length, this.kernels));
    }
    let at = this.frameAt(chunk.ptsUs);
    if (this.secondaryEnd !== null && Math.abs(at - this.secondaryEnd) <= 1) at = this.secondaryEnd;
    this.secondary.push({ at, frames: chunk.frames, samples });
    if (this.secondary.length > MAX_SECONDARY_CHUNKS) this.secondary.shift(); // no primary audio came to take them
    this.secondaryEnd = at + chunk.frames;
    this.release(false);
    this.drain();
  }

  /** No more audio will be read for now (the playlist's end): what waits for secondary audio is written as it is. */
  flushHeld(): void {
    this.release(true);
    this.drain();
  }

  /**
   * Moves held primary chunks to the write queue, with the secondary PCM over them added: those the secondary audio
   * has reached the end of, those reading has gone `SECONDARY_WAIT_FRAMES` past (no secondary audio lies over them:
   * the streams are multiplexed close together), or all of them with `all`.
   */
  private release(all: boolean): void {
    const newest = this.held.at(-1);
    const readTo = newest ? this.frameAt(newest.ptsUs) + newest.frames : 0;
    while (this.held.length > 0) {
      const chunk = this.held[0]!;
      const start = this.frameAt(chunk.ptsUs);
      const end = start + chunk.frames;
      const covered = this.secondaryEnd !== null && this.secondaryEnd >= end;
      if (!all && !covered && readTo < end + SECONDARY_WAIT_FRAMES) return;
      this.held.shift();
      this.queue.push(this.meter('mix', () => this.withSecondary(chunk, start, end)));
    }
  }

  /** The chunk with the secondary PCM over its frames added; secondary PCM wholly before its end is dropped. */
  private withSecondary(chunk: PcmChunk, start: number, end: number): PcmChunk {
    const n = this.layout.length;
    let samples: Float32Array | null = null;
    for (const s of this.secondary) {
      const from = Math.max(start, s.at);
      const to = Math.min(end, s.at + s.frames);
      if (to <= from) continue;
      samples ??= chunk.samples.slice(0, chunk.frames * n);
      const src = (from - s.at) * n;
      const dst = (from - start) * n;
      this.kernels.add(samples, dst, s.samples, src, (to - from) * n, 1);
    }
    this.secondary = this.secondary.filter((s) => s.at + s.frames > end);
    return samples ? { ...chunk, samples } : chunk;
  }

  /** Chunks accepted but not yet written because the ring has no room. */
  get queuedChunks(): number {
    return this.queue.length;
  }

  /** The absolute ring frame where media time `us` (microseconds) belongs, from the base set by `start`. */
  frameAt(us: number): number {
    return this.baseFrame + Math.round(((us - this.baseUs) * this.ring.sampleRate) / 1e6);
  }

  /**
   * Queues a chunk and writes what fits. Throws when the chunk's sample rate is not the ring's. `mixed` says the
   * chunk came from `mixToOutput` already (a caller that folds channels before resampling), so it is not mixed again.
   */
  enqueue(chunk: PcmChunk, mixed = false): void {
    if (chunk.sampleRate !== this.ring.sampleRate) {
      throw new Error(`chunk sample rate ${chunk.sampleRate} does not match output ${this.ring.sampleRate}`);
    }
    if (this.stopped) return;
    const out = mixed ? chunk : this.mixToOutput(chunk);
    if (this.secondaryOn) {
      this.held.push(out);
      this.release(false);
    } else {
      this.queue.push(out);
    }
    this.drain();
  }

  /**
   * The chunk mixed to the ring's channels (the same chunk when it already has them and night mode doesn't change
   * it). Night mode raises a centre channel that has others beside it and lowers the low-frequency channels here.
   */
  mixToOutput(chunk: PcmChunk): PcmChunk {
    return this.meter('mix', () => this.mixed(chunk));
  }

  /** `mixToOutput`'s work. */
  private mixed(chunk: PcmChunk): PcmChunk {
    const same = sameLayout(chunk.channels, this.layout);
    const speakers = chunk.channels.filter((s) => s !== 'LFE' && s !== 'LFE2').length;
    const liftable = speakers > 1 && chunk.channels.some((s) => s === 'FC' || s === 'LFE' || s === 'LFE2');
    const target = this.night ? 1 : 0;
    if (same && (!liftable || (this.lift === 0 && target === 0))) return chunk;
    const n = chunk.channels.length;
    if (!this.mix || !sameLayout(this.mix.source, chunk.channels)) this.mix = { source: chunk.channels, matrix: mixMatrix(chunk.channels, this.layout), lifted: null };
    const mix = this.mix;
    const plain = (): Float32Array => (same ? chunk.samples.subarray(0, chunk.frames * n) : applyMix(chunk.samples, chunk.frames, n, mix.matrix, this.layout.length, this.kernels));
    if (!liftable || (this.lift === 0 && target === 0)) return { ...chunk, channels: this.layout, samples: plain() };
    if (!mix.lifted) {
      mix.lifted = mix.matrix.slice();
      chunk.channels.forEach((speaker, column) => {
        const db = speaker === 'FC' ? NIGHT_CENTRE_DB : speaker === 'LFE' || speaker === 'LFE2' ? NIGHT_LFE_DB : 0;
        if (db !== 0) for (let row = 0; row < this.layout.length; row++) mix.lifted![row * n + column]! *= 10 ** (db / 20);
      });
    }
    const lifted = applyMix(chunk.samples, chunk.frames, n, mix.lifted, this.layout.length, this.kernels);
    if (this.lift !== 1 || target !== 1) {
      // a switch: cross from one mix to the other over 50 ms
      const from = plain();
      const step = 1 / (LIFT_SWITCH_S * chunk.sampleRate);
      const out = this.layout.length;
      for (let f = 0; f < chunk.frames; f++) {
        this.lift = target === 1 ? Math.min(1, this.lift + step) : Math.max(0, this.lift - step);
        for (let c = 0; c < out; c++) lifted[f * out + c] = from[f * out + c]! + (lifted[f * out + c]! - from[f * out + c]!) * this.lift;
      }
    }
    return { ...chunk, channels: this.layout, samples: lifted };
  }

  /**
   * No audio will come before media time `us` (a play item without the selected stream, or a stream whose packets are
   * missing): the ring is filled with silence up to there, so the output and the clock on it run on as through any
   * audio. Written as the ring has room, after any queued chunks; it never counts as queued (reading never waits on it).
   */
  fillSilenceTo(us: number): void {
    if (this.stopped) return;
    if (us > this.silenceUntilUs) this.silenceUntilUs = us;
    this.drain();
  }

  /** Writes queued chunks in order until one does not fit; once the queue is empty it pads any requested silence. Call again as the ring frees. */
  drain(): void {
    while (this.queue.length > 0) {
      let chunk = this.queue[0]!;
      if (this.nightMode.active && !this.processed.has(chunk)) {
        const { samples: before, frames, sampleRate } = chunk;
        chunk = { ...chunk, samples: this.meter('mix', () => this.nightMode.process(before, frames, this.layout, sampleRate)) };
        this.processed.add(chunk);
        this.queue[0] = chunk;
      }
      let at = this.frameAt(chunk.ptsUs);
      if (this.nextFrame !== null && Math.abs(at - this.nextFrame) <= 1) at = this.nextFrame; // rounding, not a real gap
      const samples = chunk.samples.subarray(0, chunk.frames * this.layout.length);
      if (!this.meter('write', () => this.ring.writeAt(at, samples))) return;
      this.tap?.(samples, this.layout.length, at);
      this.nextFrame = at + chunk.frames;
      this.queue.shift();
    }
    if (this.held.length === 0 && this.silenceUntilUs > -Infinity) {
      const from = this.tap ? Math.max(this.ring.writtenFrames(), this.ring.readFrames()) : 0;
      const end = this.meter('write', () => this.ring.padTo(this.frameAt(this.silenceUntilUs)));
      if (this.tap) this.tapSilence(from, end);
    }
  }

  /** Hands the tap the silence padded from ring frame `from` to `to`, a run at a time. */
  private tapSilence(from: number, to: number): void {
    const n = this.layout.length;
    for (let f = from; f < to; f += TAP_SILENCE_FRAMES) {
      const frames = Math.min(TAP_SILENCE_FRAMES, to - f);
      this.tapZeros ??= new Float32Array(TAP_SILENCE_FRAMES * n);
      this.tap!(this.tapZeros.subarray(0, frames * n), n, f);
    }
  }
}
