// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Lines a second release's episode up with the first's by their pictures: the frame offset between them, found from
 * their scene-change signals and checked window by window through the episode.
 */
import { FINGERPRINT_SCALE, type Fingerprints } from './fingerprint';

/**
 * The line-up's version, part of every cache key a caller keeps: raise it whenever the fingerprints, the search or a
 * threshold changes, so a line-up made the old way is never reused.
 */
export const LINE_UP_VERSION = 2;

/** The first and last this many milliseconds of an episode may disagree: logo cards and credits sit there. */
export const EXCUSED_EDGE_MS = 120_000;
/** Episodes longer than this are not lined up: their fingerprints would take more memory than the app should hold. */
export const MAX_LINE_UP_MS = 3 * 60 * 60 * 1000;
/** Windows are about this long. */
const WINDOW_MS = 60_000;
/** The coarse search looks this far for a second episode that starts later than the first. */
const COARSE_BEFORE_MS = 30_000;
/** The coarse search looks this far for a second episode that starts earlier (logos and intros before it). */
const COARSE_AFTER_MS = 300_000;
/** Each window searches this far either side of the coarse offset. */
const WINDOW_SEARCH_MS = 2_000;

/** The matcher's thresholds. */
export interface LineUpThresholds {
  /**
   * Under this peak correlation of the scene-change signals, the pictures don't match. Unrelated episodes peak near
   * 0.1; an episode with one piece cut out peaks at the larger piece's share, never under about 0.5, and must reach
   * the window check to be refused as differing.
   */
  minPeakCorrelation: number;
  /** A window agrees only when its own peak is at least this high: a window that holds a cut correlates about as much as the share of it before the cut. */
  minWindowCorrelation: number;
  /** ...and within this many frames of the coarse offset. */
  windowLagTolerance: number;
  /**
   * A window whose first-episode signal never reaches this (a mean change of this many standard deviations between
   * two frames) has no scene change to line up and agrees: a still held for a minute says nothing about the offset.
   */
  sceneEvidence: number;
}

/** The thresholds `lineUp` uses unless told otherwise. */
export const DEFAULT_LINE_UP_THRESHOLDS: LineUpThresholds = {
  minPeakCorrelation: 0.3,
  minWindowCorrelation: 0.7,
  windowLagTolerance: 1,
  sceneEvidence: 0.3,
};

/** Why a second episode could not be lined up with the first. *
 * @example ../examples/line-up-error.ts
 */
export class LineUpError extends Error {
  /**
   * `frame-rate`: the episodes run at different rates. `no-match`: the second's picture matches the first's nowhere
   * in the search. `differs`: they match, but not through the episode; `atMs` is where in the first episode.
   * `too-long`: an episode is too long to fingerprint.
   */
  constructor(
    public code: 'frame-rate' | 'no-match' | 'differs' | 'too-long',
    message: string,
    public atMs?: number,
  ) {
    super(message);
    this.name = 'LineUpError';
  }
}

/**
 * Throws `LineUpError` (`too-long`) when an episode of `frameCount` frames at `video`'s rate runs over
 * `MAX_LINE_UP_MS`; called before anything is decoded, since its fingerprints would take more memory than the app should hold.
 *
 * @example ../examples/check-line-up-length.ts
 */
export function checkLineUpLength(plan: { frameCount: number; video: { fpsNum: number; fpsDen: number } }): void {
  const maxFrames = Math.floor((MAX_LINE_UP_MS * plan.video.fpsNum) / (plan.video.fpsDen * 1000));
  if (plan.frameCount > maxFrames) throw new LineUpError('too-long', 'The episode is too long to line up (over 3 hours).');
}

/** One stretch of the first episode checked on its own. */
export interface LineUpWindow {
  /** First frame of the stretch in the first episode. */
  fromFrame: number;
  /** Frame after its last. */
  toFrame: number;
  /** Whether its own best offset is the episode's. Windows in excused stretches are checked too, but never refuse. */
  agrees: boolean;
  /**
   * Mean absolute difference of the two episodes' fingerprints over the window at the episode's offset (0 the same
   * picture, about 1.1 unrelated ones); -1 when the second episode has none of the window's frames. Recorded only.
   */
  closeness: number;
}

/** Where the second episode sits against the first. */
export interface LineUpResult {
  /** The second episode's frame index that shows the first episode's frame 0; negative when the second starts later. */
  offsetFrames: number;
  /** The first episode in order, whole, split into windows. */
  windows: LineUpWindow[];
}

/** A half-open range of the first episode's frames. */
export interface FrameRange {
  fromFrame: number;
  toFrame: number;
}

/**
 * The scene-change signal: per frame, the mean absolute difference of its fingerprint from the previous frame's, in
 * standard deviations (0 for frame 0).
 *
 * @internal
 */
export function sceneSignal(f: Fingerprints): Float64Array {
  const out = new Float64Array(f.frames.length);
  for (let i = 1; i < f.frames.length; i++) {
    const a = f.frames[i]!;
    const b = f.frames[i - 1]!;
    let sum = 0;
    for (let k = 0; k < a.length; k++) sum += Math.abs(a[k]! - b[k]!);
    out[i] = a.length === 0 ? 0 : sum / (a.length * FINGERPRINT_SCALE);
  }
  return out;
}

/** How many lags the searches try between turns given back to the event loop, so a server stays responsive. */
const LAGS_PER_TURN = 64;

/** Resolves on the event loop's next turn. */
function nextTurn(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

/** Prefix sums of `x` and of its squares, for the overlap's mean and variance at every lag. */
function prefixSums(x: Float64Array): { sum: Float64Array; squares: Float64Array } {
  const sum = new Float64Array(x.length + 1);
  const squares = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) {
    sum[i + 1] = sum[i]! + x[i]!;
    squares[i + 1] = squares[i]! + x[i]! * x[i]!;
  }
  return { sum, squares };
}

type Sums = ReturnType<typeof prefixSums>;

/**
 * The normalised (Pearson) correlation of `a[from..to)` with `b[from+lag..to+lag)`; 0 when either side is constant.
 * The caller keeps both ranges inside the signals.
 */
function correlationAt(a: Float64Array, as: Sums, b: Float64Array, bs: Sums, from: number, to: number, lag: number): number {
  const n = to - from;
  if (n <= 1) return 0;
  let dot = 0;
  for (let i = from; i < to; i++) dot += a[i]! * b[i + lag]!;
  const sa = as.sum[to]! - as.sum[from]!;
  const sb = bs.sum[to + lag]! - bs.sum[from + lag]!;
  const va = as.squares[to]! - as.squares[from]! - (sa * sa) / n;
  const vb = bs.squares[to + lag]! - bs.squares[from + lag]! - (sb * sb) / n;
  if (va <= 1e-12 || vb <= 1e-12) return 0;
  return (dot - (sa * sb) / n) / Math.sqrt(va * vb);
}

/**
 * The lag in `[minLag, maxLag]` at which `b` best matches `a` over `a[from..to)` (the overlap with `b` only), and
 * its correlation. Lags whose overlap is under `minOverlap` frames are passed over; with none left the correlation is
 * -Infinity. Gives the event loop a turn every `LAGS_PER_TURN` lags.
 */
async function bestLag(
  a: Float64Array,
  as: Sums,
  b: Float64Array,
  bs: Sums,
  range: { from: number; to: number; minLag: number; maxLag: number; minOverlap: number },
): Promise<{ lag: number; correlation: number }> {
  let best = { lag: range.minLag, correlation: -Infinity };
  for (let lag = range.minLag; lag <= range.maxLag; lag++) {
    if ((lag - range.minLag) % LAGS_PER_TURN === LAGS_PER_TURN - 1) await nextTurn();
    const lo = Math.max(range.from, -lag);
    const hi = Math.min(range.to, b.length - lag);
    if (hi - lo < Math.max(2, range.minOverlap)) continue;
    const r = correlationAt(a, as, b, bs, lo, hi, lag);
    if (r > best.correlation) best = { lag, correlation: r };
  }
  return best;
}

/**
 * The coarse offset of `second` against `first` (the second's frame that shows the first's frame 0) and the peak's
 * correlation: the lag between 30 s before and 5 minutes after that maximises the normalised cross-correlation of
 * their scene-change signals over at least half the shorter episode.
 *
 * @internal
 */
export async function coarseOffset(first: Fingerprints, second: Fingerprints): Promise<{ offsetFrames: number; correlation: number }> {
  const a = sceneSignal(first);
  const b = sceneSignal(second);
  const { lag, correlation } = await coarseLag(a, prefixSums(a), b, prefixSums(b), first);
  return { offsetFrames: lag, correlation };
}

/** `coarseOffset` on signals already made; `rate` is the first episode's. */
function coarseLag(a: Float64Array, as: Sums, b: Float64Array, bs: Sums, rate: Pick<Fingerprints, 'fpsNum' | 'fpsDen'>): Promise<{ lag: number; correlation: number }> {
  return bestLag(a, as, b, bs, {
    from: 0,
    to: a.length,
    minLag: -framesIn(COARSE_BEFORE_MS, rate),
    maxLag: framesIn(COARSE_AFTER_MS, rate),
    minOverlap: Math.ceil(Math.min(a.length, b.length) / 2),
  });
}

function framesIn(ms: number, f: Pick<Fingerprints, 'fpsNum' | 'fpsDen'>): number {
  return Math.round((ms * f.fpsNum) / (f.fpsDen * 1000));
}

function msAt(frame: number, f: Pick<Fingerprints, 'fpsNum' | 'fpsDen'>): number {
  return Math.round((frame * 1000 * f.fpsDen) / f.fpsNum);
}

/** `m:ss`, or `h:mm:ss` from an hour. */
function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const two = (n: number): string => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** `[0, n)` cut into alternating stretches at the edges of the merged `excused` ranges. */
function stretches(n: number, excused: readonly FrameRange[]): { from: number; to: number; excused: boolean }[] {
  const ranges = excused
    .map((r) => ({ from: Math.max(0, r.fromFrame), to: Math.min(n, r.toFrame) }))
    .filter((r) => r.to > r.from)
    .sort((x, y) => x.from - y.from);
  const merged: { from: number; to: number }[] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }
  const out: { from: number; to: number; excused: boolean }[] = [];
  let at = 0;
  for (const r of merged) {
    if (r.from > at) out.push({ from: at, to: r.from, excused: false });
    out.push({ from: r.from, to: r.to, excused: true });
    at = r.to;
  }
  if (at < n) out.push({ from: at, to: n, excused: false });
  return out;
}

/**
 * Mean absolute fingerprint difference, in standard deviations, over `[from, to)` of `first` against `second` at
 * `offset`; -1 with no overlap.
 */
function closenessOf(first: Fingerprints, second: Fingerprints, from: number, to: number, offset: number): number {
  let sum = 0;
  let values = 0;
  for (let i = Math.max(from, -offset); i < Math.min(to, second.frames.length - offset); i++) {
    const a = first.frames[i]!;
    const b = second.frames[i + offset]!;
    for (let k = 0; k < a.length; k++) sum += Math.abs(a[k]! - b[k]!);
    values += a.length;
  }
  return values === 0 ? -1 : sum / (values * FINGERPRINT_SCALE);
}

/**
 * The frame to name in a refusal: where the pictures part. The coarse offset follows the larger piece of a cut
 * episode, so the windows on the cut's other side all disagree; what's named is the edge between a refusable window
 * and an agreeing neighbour (excused or not): its start when the window before agrees, its end when the window after
 * does. With no such window, the first refusable window's start; null when none is refusable.
 */
function partingFrame(windows: readonly LineUpWindow[], refusable: readonly boolean[]): number | null {
  let first: number | null = null;
  for (let i = 0; i < windows.length; i++) {
    if (!refusable[i]) continue;
    const w = windows[i]!;
    first ??= w.fromFrame;
    if (windows[i - 1]?.agrees === true) return w.fromFrame;
    if (windows[i + 1]?.agrees === true) return w.toFrame;
  }
  return first;
}

/**
 * Lines `second` up with `first`. The coarse offset comes from `coarseOffset`; then the first episode is cut into
 * windows of about 60 s (never across the edge of an excused stretch), and each window's scene-change signal is
 * lined up again within 2 s of the coarse offset: it agrees when its own peak is within a frame of it and correlates
 * at least 0.7, or when the window holds no scene change. The first and last `EXCUSED_EDGE_MS` and the `excused`
 * ranges (the opening and ending chapters' frames, in the first episode) may disagree. Throws `LineUpError`:
 * `frame-rate` when the rates differ, `no-match` when the peak correlation is under 0.3, and `differs`, when any other window disagrees, with
 * the edge where the pictures part (`partingFrame`) as `atMs`. `labels` name the discs in messages; `thresholds`
 * replace any of `DEFAULT_LINE_UP_THRESHOLDS`. The searches
 * give the event loop a turn now and then, so a server running this goes on answering.
 *
 * @example ../examples/line-up.ts
 */
export async function lineUp(
  first: Fingerprints,
  second: Fingerprints,
  o: { excused: readonly FrameRange[]; labels: { first: string; second: string }; thresholds?: Partial<LineUpThresholds> },
): Promise<LineUpResult> {
  const { labels } = o;
  const t = { ...DEFAULT_LINE_UP_THRESHOLDS, ...o.thresholds };
  if (first.fpsNum * second.fpsDen !== second.fpsNum * first.fpsDen) {
    const rate = (f: Fingerprints): string => (f.fpsNum / f.fpsDen).toFixed(3);
    throw new LineUpError(
      'frame-rate',
      `The ${labels.second} episode runs at ${rate(second)} frames a second and the ${labels.first} one at ${rate(first)}, so they can't be lined up.`,
    );
  }
  const a = sceneSignal(first);
  const b = sceneSignal(second);
  const as = prefixSums(a);
  const bs = prefixSums(b);
  const n = a.length;
  const coarse = await coarseLag(a, as, b, bs, first);
  if (!(coarse.correlation >= t.minPeakCorrelation)) {
    throw new LineUpError('no-match', `The ${labels.second} episode's picture doesn't match the ${labels.first} one's.`);
  }
  const offset = coarse.lag;

  const edge = framesIn(EXCUSED_EDGE_MS, first);
  const windowFrames = Math.max(1, framesIn(WINDOW_MS, first));
  const search = framesIn(WINDOW_SEARCH_MS, first);
  const windows: LineUpWindow[] = [];
  const refusable: boolean[] = [];
  for (const stretch of stretches(n, [{ fromFrame: 0, toFrame: edge }, { fromFrame: n - edge, toFrame: n }, ...o.excused])) {
    const count = Math.max(1, Math.round((stretch.to - stretch.from) / windowFrames));
    for (let w = 0; w < count; w++) {
      const from = stretch.from + Math.round(((stretch.to - stretch.from) * w) / count);
      const to = stretch.from + Math.round(((stretch.to - stretch.from) * (w + 1)) / count);
      let evidence = 0;
      for (let i = from; i < to; i++) evidence = Math.max(evidence, a[i]!);
      let agrees = true;
      if (evidence >= t.sceneEvidence) {
        const own = await bestLag(a, as, b, bs, { from, to, minLag: offset - search, maxLag: offset + search, minOverlap: Math.ceil((to - from) / 2) });
        agrees = Math.abs(own.lag - offset) <= t.windowLagTolerance && own.correlation >= t.minWindowCorrelation;
      }
      const window = { fromFrame: from, toFrame: to, agrees, closeness: closenessOf(first, second, from, to, offset) };
      windows.push(window);
      refusable.push(!agrees && !stretch.excused);
      await nextTurn();
    }
  }
  const parting = partingFrame(windows, refusable);
  if (parting !== null) {
    const atMs = msAt(parting, first);
    throw new LineUpError('differs', `The ${labels.second} episode differs from the ${labels.first} one around ${clock(atMs)}.`, atMs);
  }
  return { offsetFrames: offset, windows };
}
