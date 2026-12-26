// SPDX-License-Identifier: LGPL-3.0-or-later
// Deinterlacing in the app: the engine's `Deinterlacer` decides what each picture is made of and when it shows, and the
// app, which keeps the decoded pictures, measures and draws them as it is told. The script holds no picture: it names
// each by its time.

import { LOOKAHEAD, type FrameMetrics } from '@seikou/engine/deinterlace/cadence';
import { Deinterlacer, type DeinterlaceBackend, type DeinterlaceStats, type Picture } from '@seikou/engine/deinterlace/deinterlacer';
import { drawPlan } from '@seikou/engine/deinterlace/draw-plan';
import type { FieldFlags, PlaneMatrix, YuvPlanes } from '@seikou/engine/deinterlace/field-input';
import { metricsFromCounts } from '@seikou/engine/deinterlace/gl-backend';
import { PACING_GAP_MS, PacingMonitor } from '@seikou/engine/deinterlace/pacing-monitor';
import type { DeinterlaceNatives, MeasureAnswer } from './engine-parts';

/** Units held back so that a later one with an earlier time can still pass them: what the app's decoder holds. */
export const REORDER = 6;
/** Slots in the ring. */
export const DEINTERLACE_RING = 10;
/**
 * Units that may wait for a slot before the feed gives up. The engine stops feeding a decoder with eight units queued, so
 * this is reached only if it goes on all the same: each unit's picture is kept in the app, about 3 MB at 1080i.
 */
export const MAX_WAITING = 30;
/** Pictures an interlaced stream is decoded further ahead: those the feed and the cadence detector hold back. */
export const DEINTERLACE_DELAY = REORDER + LOOKAHEAD + 1;
/** Evenly spaced pictures in a row before the television is asked for their rate. */
export const RATE_PICTURES = 30;
/** How long another rate must last before the television is asked for it, in microseconds. */
export const RATE_HOLD_US = 10_000_000;
/** Pictures later than this, in microseconds, that do not become less late for `BEHIND_MS` are too slow to go on with. */
export const BEHIND_US = 2_000_000;
/** How long pictures may stay more than `BEHIND_US` late with none less late than those before, in milliseconds. */
export const BEHIND_MS = 1000;
/** A step between pictures' times within this much of a rate's own is of that rate, in microseconds. */
const SAME_STEP_US = 500;
/** How long a film picture lasts, 23.976 a second, in microseconds. */
const FILM_US = 1_001_000 / 24;

/** Whether pictures `stepUs` apart are of the rate of those `us` apart. */
const sameStep = (stepUs: number, us: number): boolean => Math.abs(stepUs - us) <= SAME_STEP_US;

/** The picture length of the television's mode for a stream nothing more is known of: its field's, or film's where its frames are film's. */
export function streamPictureUs(frameDurationUs: number): number {
  return sameStep(frameDurationUs, FILM_US) ? FILM_US : frameDurationUs / 2;
}

/** A picture the app keeps, as the deinterlacer's planes: no bytes, and the time the app knows it by. */
export interface KeptPlanes extends YuvPlanes {
  readonly us: number;
}

/** The planes of the picture the app keeps under `us`. */
export function keptPlanes(us: number, matrix: PlaneMatrix): KeptPlanes {
  return { format: 'NV12', width: 0, height: 0, data: new Uint8Array(0), layout: [], matrix, us };
}

/** The deinterlacer's backend over the app. */
export interface NativeBackend extends DeinterlaceBackend {
  /** Settles the measurements the app has answered; one that failed rejects. */
  settle(answers: readonly MeasureAnswer[]): void;
  /** Rejects every measurement still out: the app has dropped them. */
  abandon(reason: string): void;
}

/** A measurement the app has not answered. */
interface Asked {
  readonly have: Parameters<typeof metricsFromCounts>[1];
  resolve(metrics: FrameMetrics): void;
  reject(err: Error): void;
}

/** The backend whose pictures are bound, measured and drawn by `native`. */
export function nativeBackend(native: Pick<DeinterlaceNatives, 'vtBind' | 'vtMeasure' | 'vtDrawRows' | 'vtDrawField'>): NativeBackend {
  const asked = new Map<number, Asked>();
  let last = 0;
  // the picture drawn stays in the app, which shows it: there is no canvas to hand back
  const drawn = {} as OffscreenCanvas;
  return {
    gpuMs: null,
    upload: (slot, planes) => native.vtBind(slot, (planes as KeptPlanes).us),
    measure(prev, cur, next, fieldOrder) {
      const id = ++last;
      return new Promise((resolve, reject) => {
        asked.set(id, { have: { prev: prev !== null, next: next !== null, fieldOrder }, resolve, reject });
        native.vtMeasure(id, prev ?? cur, cur, next ?? cur);
      });
    },
    render(op, slots, fieldOrder, _matrix, cheap) {
      const plan = drawPlan(op, slots, fieldOrder);
      if (plan.kind === 'rows') native.vtDrawRows(plan.even, plan.odd);
      else native.vtDrawField(plan.prev, plan.cur, plan.next, plan.parity, plan.dspParity, plan.intra, cheap);
      return drawn;
    },
    settle(answers) {
      for (const [id, counts, pixels] of answers) {
        const one = asked.get(id);
        if (!one) continue;
        asked.delete(id);
        if (counts) one.resolve(metricsFromCounts(counts, one.have, pixels));
        else one.reject(new Error('the app could not measure a picture'));
      }
    },
    abandon(reason) {
      const dropped = [...asked.values()];
      asked.clear();
      for (const one of dropped) one.reject(new Error(reason));
    },
    dispose: () => undefined,
  };
}

/** What an `InterlacedFeed` is built with. */
export interface FeedDeps {
  readonly native: DeinterlaceNatives;
  /** The stream's frame duration in microseconds. */
  readonly frameDurationUs: number;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
  /** `nativeBackend(native)` unless a test measures for itself. */
  readonly backend?: NativeBackend;
}

/** A unit whose picture the app keeps. */
interface Entry {
  readonly us: number;
  readonly flags: FieldFlags;
  readonly matrix: PlaneMatrix;
}

/** A unit in its turn for a slot, or the end of a stream behind the units that wait for one. */
type Parked = { readonly entry: Entry } | { readonly ended: () => void };

/** Pictures in a row that a television in one mode shows evenly. */
interface EvenRun {
  /** The mode's picture length. */
  readonly pictureUs: number;
  /** The first picture's time. */
  readonly fromUs: number;
  steps: number;
}

/** Pictures more than `BEHIND_US` late. */
interface Behind {
  /** The least late of them so far. */
  leastUs: number;
  /** How long there has been none less late. */
  forMs: number;
}

/** One interlaced stream's way from units to pictures on the screen. */
export class InterlacedFeed {
  private readonly native: DeinterlaceNatives;
  private readonly log: (line: string) => void;
  private readonly backend: NativeBackend;
  private readonly deinterlacer: Deinterlacer;
  private readonly nowMs: () => number;
  private readonly frameDurationUs: number;
  private readonly pacing = new PacingMonitor();
  /** The pictures the app has shown since the last tick, and how late the one furthest behind was. */
  private shown = 0;
  private lateUs = 0;
  private behind: Behind | null = null;
  /** When the last tick was. */
  private tickedMs: number | null = null;
  /** How long the picture shown last lasts. */
  private durationUs: number;
  /** Units a later one may still pass, by time. */
  private readonly held: Entry[] = [];
  /** The time of the unit that left `held` last. */
  private enteredUs = -Infinity;
  private parked: Parked[] = [];
  /** Ends the deinterlacer has begun and not finished. */
  private readonly ending = new Set<() => void>();
  private why: string | null = null;
  private said = '';
  private shownUs: number | null = null;
  private run: EvenRun | null = null;
  /** The picture length of the rate the television was asked for. */
  private askedUs: number | null = null;

  constructor(deps: FeedDeps) {
    this.native = deps.native;
    this.log = deps.log;
    this.nowMs = deps.nowMs;
    this.frameDurationUs = deps.frameDurationUs;
    this.durationUs = deps.frameDurationUs / 2;
    this.backend = deps.backend ?? nativeBackend(deps.native);
    this.deinterlacer = new Deinterlacer({
      backend: this.backend,
      ringSize: DEINTERLACE_RING,
      frameDurationUs: deps.frameDurationUs,
      onPictures: (pictures) => this.show(pictures),
    });
  }

  /** Why it stopped, or null while it works. Once set, `add` does nothing. */
  get failure(): string | null {
    return this.why;
  }

  /** The picture length of the rate the television was asked for last; null before any. */
  get askedPictureUs(): number | null {
    return this.askedUs;
  }

  /** Units that wait for a slot. */
  get waiting(): number {
    return this.parked.filter((p) => 'entry' in p).length;
  }

  /** What the deinterlacer is doing. */
  get stats(): DeinterlaceStats {
    return this.deinterlacer.stats;
  }

  /** A unit that was given to `vtKeep`, in decode order. */
  add(us: number, flags: FieldFlags, matrix: PlaneMatrix): void {
    if (this.why !== null) return;
    let at = this.held.length;
    while (at > 0 && this.held[at - 1]!.us > us) at--;
    this.held.splice(at, 0, { us, flags, matrix });
    while (this.held.length > REORDER) this.enter(this.held.shift()!);
    this.pushParked();
    if (this.waiting > MAX_WAITING) this.fail('pictures are not drawn as fast as they come');
  }

  /**
   * The stream ends here: every unit added becomes pictures. Settles once they are shown, or it has failed or been
   * reset. Units added after it start a new stream.
   */
  flush(): Promise<void> {
    if (this.why !== null) return Promise.resolve();
    for (const entry of this.held.splice(0)) this.enter(entry);
    this.enteredUs = -Infinity;
    return new Promise((ended) => {
      this.parked.push({ ended });
      this.pushParked();
    });
  }

  /** A seek: nothing added so far is shown. */
  reset(): void {
    if (this.why === null) this.drop('reset');
  }

  /** Takes what the app has to tell, and pushes what waited for a slot. Each frame and between frames. */
  pump(): void {
    if (this.why !== null) return;
    const [answers, failure, shown, lateUs] = this.native.vtDeinterlaceTake();
    this.shown += shown;
    this.lateUs = Math.max(this.lateUs, lateUs);
    if (failure !== '') {
      this.fail(failure);
      return;
    }
    this.backend.settle(answers);
    this.pushParked();
  }

  /** One frame of the app's loop: what the pictures shown since the last one say of the pacing. */
  tick(playing: boolean): void {
    if (this.why !== null) return;
    const { shown, lateUs, durationUs, deinterlacer } = this;
    this.shown = 0;
    this.lateUs = 0;
    const nowMs = this.nowMs();
    if (this.fallenBehind(nowMs, playing, shown > 0 ? lateUs : null)) {
      this.fail('the pictures are too late, and do not catch up');
      return;
    }
    const verdict = this.pacing.observe({ nowMs, playing, shownLateUs: shown > 0 ? lateUs : null, durationUs, dropped: 0 });
    if (verdict === 'restart') deinterlacer.restartPacing();
    else if (verdict !== 'skip') deinterlacer.notePacing(verdict === 'late');
  }

  /**
   * Whether the pictures are so late, and stay so, that the stream must go on without the deinterlacer. The engine feeds
   * no more units than are drawn and reads the sound with them, so the sound would run out next. Pictures that catch up,
   * as those before a seek's target do, are waited for. `lateUs` is null when none was shown since the last tick.
   */
  private fallenBehind(nowMs: number, playing: boolean, lateUs: number | null): boolean {
    // a script that stood still says little of the drawing
    const passed = Math.min(nowMs - (this.tickedMs ?? nowMs), PACING_GAP_MS);
    this.tickedMs = nowMs;
    if (!playing || (lateUs !== null && lateUs <= BEHIND_US)) this.behind = null;
    if (!playing) return false;
    if (this.behind) this.behind.forMs += passed;
    if (lateUs === null || lateUs <= BEHIND_US) return false;
    if (!this.behind || lateUs < this.behind.leastUs) this.behind = { leastUs: lateUs, forMs: 0 };
    return this.behind.forMs >= BEHIND_MS;
  }

  /** The viewer seeked or skipped a chapter: video goes back to a picture a field. */
  userSeek(): void {
    this.deinterlacer.returnToFieldRate();
  }

  /** `entry` takes its turn for a slot, unless a later picture has gone before it. */
  private enter(entry: Entry): void {
    if (entry.us <= this.enteredUs) {
      this.native.vtForget(entry.us);
      return;
    }
    this.enteredUs = entry.us;
    this.parked.push({ entry });
  }

  /** Gives the deinterlacer what waits, as far as there are slots. Never from `show`, inside the deinterlacer's own loop. */
  private pushParked(): void {
    const { deinterlacer } = this;
    while (this.why === null) {
      if (deinterlacer.error) {
        this.fail(deinterlacer.error.message);
        return;
      }
      const head = this.parked[0];
      if (!head || ('entry' in head && deinterlacer.freeSlots() === 0)) return;
      this.parked.shift();
      if ('entry' in head) {
        const { us, flags, matrix } = head.entry;
        deinterlacer.push({ planes: keptPlanes(us, matrix), timestampUs: us, durationUs: 0, flags, displayWidth: 0, displayHeight: 0 });
      } else {
        this.end(head.ended);
      }
    }
  }

  private end(ended: () => void): void {
    this.ending.add(ended);
    this.deinterlacer.flush().then(
      () => {
        if (!this.ending.delete(ended)) return;
        this.pacing.settle();
        ended();
      },
      (err: Error) => this.fail(err.message),
    );
  }

  private show(pictures: readonly Picture[]): void {
    for (const picture of pictures) {
      this.deinterlacer.render(picture);
      this.native.vtShow(picture.timestamp, picture.duration);
      picture.close();
      this.durationUs = picture.duration;
      this.noteStep(picture.timestamp);
    }
    const { mode, fieldOrder } = this.deinterlacer.stats;
    const line = `deinterlace: ${mode}, ${fieldOrder === 'tff' ? 'top' : 'bottom'} field first`;
    if (line !== this.said) this.log(line);
    this.said = line;
  }

  /**
   * The picture length of the television's mode for pictures `stepUs` apart: film's, or a field's. A picture a frame is
   * shown in the fields' mode, each for two refreshes, so live video that stands still, or is stepped down under load,
   * leaves the television as it is. Null for a step of neither.
   */
  private pictureLength(stepUs: number): number | null {
    if (sameStep(stepUs, FILM_US)) return FILM_US;
    const fieldUs = this.frameDurationUs / 2;
    return sameStep(stepUs, fieldUs) || sameStep(stepUs, this.frameDurationUs) ? fieldUs : null;
  }

  /**
   * Asks the television for the pictures' rate. Film is found only after some of its frames have gone out as video, so
   * the first even run says the rate; after that the television changes its mode only for a rate that lasts, not for
   * every insert in a film.
   */
  private noteStep(us: number): void {
    const before = this.shownUs;
    this.shownUs = us;
    if (before === null) return;
    const pictureUs = this.pictureLength(us - before);
    if (pictureUs === null) this.run = null;
    else if (this.run?.pictureUs === pictureUs) this.run.steps++;
    else this.run = { pictureUs, fromUs: before, steps: 1 };
    if (!this.run || this.run.pictureUs === this.askedUs) return;
    const due = this.askedUs === null ? this.run.steps >= RATE_PICTURES : us - this.run.fromUs >= RATE_HOLD_US;
    if (due) this.askRate(this.run.pictureUs);
  }

  private askRate(pictureUs: number): void {
    this.askedUs = pictureUs;
    this.native.vtRate(1e6 / pictureUs);
  }

  /** Forgets every unit and picture, here and in the app, and settles whoever waits for an end. */
  private drop(reason: string): void {
    const ends = [...this.ending, ...this.parked.flatMap((p) => ('ended' in p ? [p.ended] : []))];
    this.ending.clear();
    this.parked = [];
    this.held.length = 0;
    this.enteredUs = -Infinity;
    this.shownUs = null;
    this.run = null;
    this.shown = 0;
    this.lateUs = 0;
    this.behind = null;
    this.pacing.settle();
    this.deinterlacer.reset();
    this.backend.abandon(reason);
    this.native.vtDeinterlaceReset();
    for (const ended of ends) ended();
  }

  private fail(why: string): void {
    if (this.why !== null) return;
    this.why = why;
    this.log(`Deinterlacing off for this stream: ${why}`);
    // the units after kept ones ask for no rate themselves, and the television may still be in another film's mode
    if (this.askedUs === null) this.askRate(streamPictureUs(this.frameDurationUs));
    this.drop(why);
  }
}
