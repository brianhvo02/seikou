// SPDX-License-Identifier: LGPL-3.0-or-later
import type { VisualizerMode, VisualizerTelemetry } from '../protocol';
import { SpectrumAnalysis, type VisualFrame } from './analysis';

/**
 * The display's frame interval assumed until the pacer has seen the display's own, in milliseconds (a sixtieth of a
 * second).
 */
export const VISUALIZER_FRAME_MS = 1000 / 60;
/** The intervals between presented pictures the display's own frame interval is taken from (their lower quartile). */
const INTERVAL_HISTORY = 30;
/** The shortest and the longest frame interval the estimate takes: a 120 Hz and a 24 Hz display. */
const MIN_FRAME_MS = 1000 / 120;
const MAX_FRAME_MS = 1000 / 24;
/** An interval between presented pictures longer than this many frame intervals makes the later picture late. */
export const LATE_FACTOR = 1.5;
/** The lowest quality step: half the filaments and Score's history across, at half the drawing resolution. */
export const MAX_VISUALIZER_STEP = 2;
/** Late pictures in a row that take the drawing a step down. */
const LATE_IN_ROW = 3;
/** Milliseconds of pictures on time that take it a step back up. */
const ON_TIME_MS = 1000;

/**
 * How far the visualizer's drawing has stepped down under load (`step`, 0 for full quality), from the intervals
 * between presented pictures: three late ones in a row (an interval over `LATE_FACTOR` frame intervals) go a step
 * down, a second of pictures on time a step back up. The frame interval is the display's own, the lower quartile of
 * the last 30 intervals seen (between a 120 Hz and a 24 Hz display's), so a display that ticks at 30 Hz is not late at every
 * picture; until one is seen, a 60 Hz display's. Times come from the caller's clock; the caller leaves out the
 * interval across a pause, a hidden page, a seek or a mode change, and calls `resetInterval` at a seek, an area switch
 * or a mode change.
 */
export class VisualizerPacer {
  private current: number;
  private lateRun = 0;
  /** When the run of pictures on time began; null after a late one. */
  private onTimeSince: number | null = null;
  /** The last intervals seen, oldest first. */
  private intervals: number[] = [];

  /** Starts at `start` (a step down on a phone), never going past `max`. */
  constructor(start: number, private readonly max = MAX_VISUALIZER_STEP) {
    this.current = Math.min(max, Math.max(0, start));
  }

  /** The step now: 0 full quality, up to `max`. */
  get step(): number {
    return this.current;
  }

  /** The display's frame interval the pictures are judged against, in milliseconds. */
  get frameMs(): number {
    if (this.intervals.length === 0) return VISUALIZER_FRAME_MS;
    // the lower quartile: the display's steady interval, which late pictures (longer ones) leave alone even when
    // only a few intervals have been seen
    const sorted = [...this.intervals].sort((a, b) => a - b);
    const steady = sorted[(sorted.length - 1) >> 2]!;
    return Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, steady));
  }

  /** Forgets the intervals seen (a seek, an area switch, a mode change): what follows is judged afresh. */
  resetInterval(): void {
    this.intervals = [];
  }

  /** A picture was presented at `nowMs`, `intervalMs` after the one before it. */
  note(intervalMs: number, nowMs: number): void {
    const late = intervalMs > this.frameMs * LATE_FACTOR;
    this.intervals.push(intervalMs);
    if (this.intervals.length > INTERVAL_HISTORY) this.intervals.shift();
    if (late) {
      this.onTimeSince = null;
      if (++this.lateRun >= LATE_IN_ROW) {
        this.lateRun = 0;
        this.current = Math.min(this.max, this.current + 1);
      }
      return;
    }
    this.lateRun = 0;
    this.onTimeSince ??= nowMs;
    if (nowMs - this.onTimeSince >= ON_TIME_MS) {
      this.current = Math.max(0, this.current - 1);
      this.onTimeSince = nowMs;
    }
  }
}

/**
 * The visualizer of one playing album: the analysis of its sound, the pacer of its drawing, and the result last drawn,
 * for telemetry. The sound is analysed while the mode is `off` too (it costs little), so a switch back draws at once
 * rather than after the sound already in the ring has played.
 */
export class AlbumVisualizer {
  /** The sound's spectrum, stamped with ring frames. */
  readonly analysis: SpectrumAnalysis;
  /** The drawing's step down under load. */
  readonly pacer: VisualizerPacer;
  private shown: VisualFrame | null = null;

  /** For a ring at `sampleRate`, drawn as `mode`, starting at step `step`. */
  constructor(sampleRate: number, public mode: VisualizerMode, step: number) {
    this.analysis = new SpectrumAnalysis(sampleRate);
    this.pacer = new VisualizerPacer(step);
  }

  /** PCM on its way to the ring, its first frame at `ringFrame`. */
  push(interleaved: Float32Array, channels: number, ringFrame: number): void {
    this.analysis.push(interleaved, channels, ringFrame);
  }

  /** The result to draw for ring frame `ringFrame` (the one heard now), remembered as the one shown. */
  frameAt(ringFrame: number): VisualFrame | null {
    this.shown = this.analysis.at(ringFrame);
    return this.shown;
  }

  /** Forgets the sound analysed and the result shown (a seek, an area switch). */
  clear(): void {
    this.analysis.clear();
    this.shown = null;
  }

  /** The mode, the step, and the level and strongest band of the result last shown (0 and -1 with none, and while off). */
  telemetry(): VisualizerTelemetry {
    const shown = this.mode === 'off' ? null : this.shown;
    return { mode: this.mode, step: this.pacer.step, level: shown?.level ?? 0, peakBand: shown?.peak ?? -1 };
  }
}
