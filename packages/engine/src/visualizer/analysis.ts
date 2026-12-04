// SPDX-License-Identifier: LGPL-3.0-or-later
import { outputLayout, type OutputChannels } from '../audio/channel-map';

/** Pitch bands of a result: from C2 (band 0, MIDI 36) to C7 (band 95, MIDI 96), each centred on its pitch. */
export const BANDS = 96;
/** The MIDI note of band 0 (C2). */
export const LOW_MIDI = 36;
/** The MIDI note of the last band (C7). */
export const HIGH_MIDI = 96;
/** Results a second of sound gives (one every hop of `sampleRate / 60` frames). */
export const RESULTS_PER_SECOND = 60;
/** Seconds of results kept: older ones are dropped as new ones come, asked for or not. */
export const HISTORY_SECONDS = 4;
/** A band's strength (0 to 1) below which it counts as silent: a result whose strongest band is under it has no peak. */
export const SILENT_BAND = 0.02;

/** Semitones from one band's centre to the next. */
const BAND_STEP = (HIGH_MIDI - LOW_MIDI) / (BANDS - 1);
/** Samples around a result's stamp its level is measured over. */
const LEVEL_SAMPLES = 2048;
/** How far each band moves toward a louder result (attack) or a quieter one (release), per sixtieth of a second. */
const ATTACK = 0.55;
const RELEASE = 0.16;
const LEVEL_EASE = 0.12;

/**
 * What a picture is drawn from: the sound around one ring frame. Bands and level are smoothed over the results before
 * (a quick rise, a slower fall), on the sound's own time.
 */
export interface VisualFrame {
  /** The ring frame at the centre of the window analysed. */
  readonly stamp: number;
  /** Strength of each of the `BANDS` pitch bands, C2 to C7, from 0 to 1 on a loudness-like scale. */
  readonly bands: Float32Array;
  /** The overall level, 0 (silence) to 1, from the RMS of the samples about the stamp. */
  readonly level: number;
  /** The strongest band of this window alone (unsmoothed), or -1 when even it is silent. */
  readonly peak: number;
}

/** The band whose centre is nearest MIDI note `midi` (fractional notes allowed), clamped to the bands. */
export function bandOfMidi(midi: number): number {
  return Math.max(0, Math.min(BANDS - 1, Math.round((midi - LOW_MIDI) / BAND_STEP)));
}

/**
 * The spectrum of the sound going to the ring, about sixty times a second of it: the PCM is mixed to one channel
 * (leaving out the low-frequency channels of a 5.1 or 7.1 ring), a Hann-windowed FFT long enough to tell C2's band
 * from its neighbours (8192 at 48 kHz) is taken every hop, and folded into `BANDS` pitch bands from C2 to C7 on a
 * loudness-like scale (60 dB of range, tilted up toward the treble), with the overall level beside it.
 *
 * Each result is stamped with the ring frame at its window's centre, so a picture can be drawn for the frame being
 * heard (`at`). Results are kept for `HISTORY_SECONDS`. Pure: no canvas, no clock.
 */
export class SpectrumAnalysis {
  /** FFT length. */
  readonly size: number;
  /** Frames between results. */
  readonly hop: number;
  private readonly window: Float32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;
  private readonly reverse: Uint32Array;
  /** The last `size` mono samples, circular; `write` is where the next goes. */
  private readonly mono: Float32Array;
  private write = 0;
  /** Samples since the last result. */
  private sinceResult = 0;
  /** The ring frame the next sample taken belongs at; null before the first push and after `clear`. */
  private pos: number | null = null;
  /** Each band's range of FFT bins, [from, to); an empty range is read at the band's centre between two bins. */
  private readonly binFrom: Int32Array;
  private readonly binTo: Int32Array;
  private readonly binCentre: Float32Array;
  private readonly smooth = new Float32Array(BANDS);
  private level = 0;
  private readonly attack: number;
  private readonly release: number;
  private readonly levelEase: number;
  /** Results, oldest first, from `first` (a circular buffer of `results.length`). */
  private readonly results: Array<VisualFrame | null>;
  private first = 0;
  private count = 0;
  /** Lowest-frequency channels left out of the mix, by ring channel count. */
  private skip: { channels: number; lfe: boolean[] } | null = null;

  constructor(readonly sampleRate: number) {
    // bins of under 6 Hz (8192 points at 48 kHz): fine enough that a bass note's strongest band is its own, though
    // the bands of the lowest two octaves (narrower than a bin) share bins, so a bass note spreads over its neighbours
    let n = 1024;
    while (sampleRate / n > 6) n *= 2;
    this.size = n;
    this.hop = Math.max(1, Math.round(sampleRate / RESULTS_PER_SECOND));
    this.window = new Float32Array(n);
    for (let i = 0; i < n; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    this.re = new Float32Array(n);
    this.im = new Float32Array(n);
    this.cos = new Float32Array(n / 2);
    this.sin = new Float32Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      this.cos[k] = Math.cos((-2 * Math.PI * k) / n);
      this.sin[k] = Math.sin((-2 * Math.PI * k) / n);
    }
    this.reverse = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.reverse[i] = r;
    }
    this.mono = new Float32Array(n);
    const hz = sampleRate / n;
    this.binFrom = new Int32Array(BANDS);
    this.binTo = new Int32Array(BANDS);
    this.binCentre = new Float32Array(BANDS);
    for (let i = 0; i < BANDS; i++) {
      const m = LOW_MIDI + i * BAND_STEP;
      const f0 = 440 * 2 ** ((m - BAND_STEP / 2 - 69) / 12);
      const f1 = 440 * 2 ** ((m + BAND_STEP / 2 - 69) / 12);
      this.binFrom[i] = Math.ceil(f0 / hz);
      this.binTo[i] = Math.min(n / 2, Math.ceil(f1 / hz));
      this.binCentre[i] = (440 * 2 ** ((m - 69) / 12)) / hz;
    }
    // the smoothing is per sixtieth of a second of sound, whatever the hop really is
    const per = this.hop / sampleRate / (1 / RESULTS_PER_SECOND);
    this.attack = 1 - (1 - ATTACK) ** per;
    this.release = 1 - (1 - RELEASE) ** per;
    this.levelEase = 1 - (1 - LEVEL_EASE) ** per;
    this.results = new Array<VisualFrame | null>(Math.ceil(HISTORY_SECONDS * (sampleRate / this.hop))).fill(null);
  }

  /** Results held now (at most `HISTORY_SECONDS` of them). */
  get held(): number {
    return this.count;
  }

  /** The stamps of the results held, oldest first. */
  stamps(): number[] {
    const out: number[] = [];
    for (let k = 0; k < this.count; k++) out.push(this.result(k).stamp);
    return out;
  }

  /**
   * PCM on its way to the ring: `interleaved` frames of `channels` samples, the first at ring frame `ringFrame`. Frames
   * before those already pushed are left out (the ring keeps what it has); a gap after them is silence.
   */
  push(interleaved: Float32Array, channels: number, ringFrame: number): void {
    const frames = Math.floor(interleaved.length / channels);
    let from = 0;
    if (this.pos === null) this.pos = ringFrame;
    else if (ringFrame < this.pos) from = this.pos - ringFrame;
    else if (ringFrame > this.pos) this.silence(ringFrame);
    if (from >= frames) return;
    const lfe = this.lfeOf(channels);
    let speakers = 0;
    for (let c = 0; c < channels; c++) if (!lfe[c]) speakers++;
    const scale = 1 / Math.max(1, speakers);
    for (let f = from; f < frames; f++) {
      let v = 0;
      const base = f * channels;
      for (let c = 0; c < channels; c++) if (!lfe[c]) v += interleaved[base + c]!;
      this.sample(v * scale);
    }
  }

  /** The result stamped latest at or before ring frame `ringFrame`; null when there is none. */
  at(ringFrame: number): VisualFrame | null {
    let lo = 0;
    let hi = this.count - 1;
    let found: VisualFrame | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = this.result(mid);
      if (r.stamp <= ringFrame) {
        found = r;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  /** Forgets the sound and every result (a seek, an area switch): the next push starts afresh at its frame. */
  clear(): void {
    this.results.fill(null);
    this.first = 0;
    this.count = 0;
    this.pos = null;
    this.mono.fill(0);
    this.write = 0;
    this.sinceResult = 0;
    this.smooth.fill(0);
    this.level = 0;
  }

  private result(k: number): VisualFrame {
    return this.results[(this.first + k) % this.results.length]!;
  }

  /** Which of `channels` ring channels are low-frequency ones. */
  private lfeOf(channels: number): boolean[] {
    if (this.skip?.channels !== channels) {
      const layout = channels === 6 || channels === 8 ? outputLayout(channels as OutputChannels) : null;
      this.skip = { channels, lfe: Array.from({ length: channels }, (_, c) => layout?.[c] === 'LFE' || layout?.[c] === 'LFE2') };
    }
    return this.skip.lfe;
  }

  /** Silence up to ring frame `to`: once a whole window of it has gone by, the rest is skipped after one silent result. */
  private silence(to: number): void {
    const fed = Math.min(to - this.pos!, this.size);
    for (let i = 0; i < fed; i++) this.sample(0);
    if (this.pos! < to) {
      this.analyse(this.pos!);
      this.sinceResult = 0;
      this.pos = to;
    }
  }

  private sample(v: number): void {
    this.mono[this.write] = v;
    this.write = (this.write + 1) % this.size;
    this.pos!++;
    if (++this.sinceResult < this.hop) return;
    this.sinceResult = 0;
    this.analyse(this.pos!);
  }

  /** The window ending just before ring frame `end`: a result stamped at its centre. */
  private analyse(end: number): void {
    const n = this.size;
    const { re, im, window, mono } = this;
    let sum = 0;
    const half = n / 2;
    for (let i = 0; i < n; i++) {
      const v = mono[(this.write + i) % n]!;
      re[this.reverse[i]!] = v * window[i]!;
      if (i >= half - LEVEL_SAMPLES / 2 && i < half + LEVEL_SAMPLES / 2) sum += v * v;
    }
    im.fill(0);
    this.fft();
    const raw = new Float32Array(BANDS);
    let peak = -1;
    let peakDb = -Infinity;
    let peakRaw = 0;
    const norm = n / 4;
    for (let i = 0; i < BANDS; i++) {
      const from = this.binFrom[i]!;
      const to = this.binTo[i]!;
      let energy: number;
      if (to > from) {
        let e = 0;
        for (let b = from; b < to; b++) e += re[b]! * re[b]! + im[b]! * im[b]!;
        energy = e / (to - from);
      } else {
        const c = this.binCentre[i]!;
        const b = Math.floor(c);
        const u = c - b;
        const m0 = Math.hypot(re[b]!, im[b]!);
        const m1 = Math.hypot(re[b + 1]!, im[b + 1]!);
        energy = (m0 * (1 - u) + m1 * u) ** 2;
      }
      const db = 20 * Math.log10(Math.sqrt(energy) / norm + 1e-9) + i * BAND_STEP * 0.22;
      const x = Math.max(0, Math.min(1, (db + 62) / 50));
      raw[i] = x * x * 0.9;
      if (db > peakDb) {
        peakDb = db;
        peak = i;
        peakRaw = raw[i]!;
      }
    }
    const bands = new Float32Array(BANDS);
    for (let i = 0; i < BANDS; i++) {
      const s = this.smooth[i]!;
      const r = raw[i]!;
      this.smooth[i] = s + (r - s) * (r > s ? this.attack : this.release);
      bands[i] = this.smooth[i]!;
    }
    const rms = Math.sqrt(sum / LEVEL_SAMPLES);
    const lv = Math.max(0, Math.min(1, (20 * Math.log10(rms + 1e-9) + 50) / 40));
    this.level += (lv - this.level) * this.levelEase;
    this.store({ stamp: end - half, bands, level: this.level, peak: peakRaw < SILENT_BAND ? -1 : peak });
  }

  private store(frame: VisualFrame): void {
    const cap = this.results.length;
    if (this.count === cap) {
      this.results[this.first] = frame;
      this.first = (this.first + 1) % cap;
    } else {
      this.results[(this.first + this.count) % cap] = frame;
      this.count++;
    }
  }

  /** In-place radix-2 FFT of `re`/`im` (already in bit-reversed order). */
  private fft(): void {
    const { re, im, cos, sin } = this;
    const n = this.size;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const stride = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * stride]!;
          const s = sin[k * stride]!;
          const a = start + k;
          const b = a + half;
          const tr = re[b]! * c - im[b]! * s;
          const ti = re[b]! * s + im[b]! * c;
          re[b] = re[a]! - tr;
          im[b] = im[a]! - ti;
          re[a] = re[a]! + tr;
          im[a] = im[a]! + ti;
        }
      }
    }
  }
}
