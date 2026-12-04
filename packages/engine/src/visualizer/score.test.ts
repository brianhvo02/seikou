// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { BANDS, type VisualFrame } from './analysis';
import { asContext, inPalette, RecordingContext, type RecordedGradient, type RecordedOp } from './recording-context';
import { HISTORY_SECONDS_SHOWN, ScoreView } from './score';

const W = 1920;
const H = 1080;

function frame(band: number | null, strength = 0.8, level = 0.6): VisualFrame {
  const bands = new Float32Array(BANDS);
  if (band !== null) bands[band] = strength;
  return { stamp: 0, bands, level, peak: band ?? -1 };
}

/** A ScoreView whose history canvases record what is drawn on them. */
function view() {
  const made: Array<{ canvas: { width: number; height: number }; ctx: RecordingContext }> = [];
  const score = new ScoreView((width, height) => {
    const canvas = { width, height, getContext: () => ctx };
    const ctx = new RecordingContext(canvas);
    made.push({ canvas, ctx });
    return canvas as unknown as OffscreenCanvas;
  });
  return { score, made };
}

const strokes = (ctx: RecordingContext): RecordedOp[] => ctx.ops.filter((o) => o.op === 'stroke');
const nowX = Math.round(W * 0.86);
const top = H * 0.08;
const bottom = H * 0.92;

describe('ScoreView', () => {
  it('draws its octave lines and the now line only, with no sound', () => {
    const { score } = view();
    const ctx = new RecordingContext();
    score.draw(asContext(ctx), W, H, null, 0, 0);
    score.draw(asContext(ctx), W, H, null, 0.5, 0);
    ctx.ops.length = 0;
    score.draw(asContext(ctx), W, H, null, 1, 0);
    const s = strokes(ctx);
    const horizontal = s.filter((o) => o.path[0]![1] === o.path[1]![1]);
    const vertical = s.filter((o) => o.path[0]![0] === o.path[1]![0]);
    // C2 to C7: six octave lines, and the bright line where now is written
    expect(horizontal).toHaveLength(6);
    expect(horizontal.map((o) => o.path[0]![1])).toEqual([0, 1, 2, 3, 4, 5].map((o) => Math.round(bottom - (o / 5) * (bottom - top)) + 0.5));
    expect(vertical).toHaveLength(1);
    expect(vertical[0]!.path[0]![0]).toBeCloseTo(nowX + 0.5);
    expect(s).toHaveLength(7);
    expect(ctx.ops.filter((o) => o.op === 'drawImage')).toEqual([]);
    // the fills are the background (and its veil at the left edge)
    for (const o of ctx.ops.filter((o) => o.op === 'fillRect')) {
      const style = o.fillStyle;
      const cs = typeof style === 'string' ? [style] : style.stops.map(([, c]) => c);
      for (const c of cs) expect(c === '#070e26' || c.startsWith('rgba(7, 14, 38,')).toBe(true);
    }
  });

  it("writes a streak at the band's height at the now line, which drifts left twelve seconds across", () => {
    const { score, made } = view();
    const ctx = new RecordingContext();
    score.draw(asContext(ctx), W, H, frame(52), 10, 0);
    score.draw(asContext(ctx), W, H, frame(52), 10.1, 0);
    expect(made).toHaveLength(1);
    const hist = made[0]!;
    expect(hist.canvas.width).toBe(nowX);
    const streaks = hist.ctx.ops.filter((o) => o.op === 'fillRect');
    expect(streaks).toHaveLength(1);
    const [x, y, w, h] = streaks[0]!.args as number[];
    const dx = Math.floor((0.1 * nowX) / HISTORY_SECONDS_SHOWN);
    expect(x).toBe(nowX - dx);
    expect(w).toBe(dx);
    expect(y + h / 2).toBeCloseTo(bottom - (52 / (BANDS - 1)) * (bottom - top));
    // the history is drawn left of the now line on the screen
    expect(ctx.ops.filter((o) => o.op === 'drawImage').at(-1)!.args.slice(1)).toEqual([0, 0, nowX, H, 0, 0, nowX, H]);
    // the next draw moves it left first
    hist.ctx.ops.length = 0;
    score.draw(asContext(ctx), W, H, frame(80), 10.2, 0);
    expect(hist.ctx.ops[0]).toMatchObject({ op: 'drawImage', composite: 'copy' });
    expect(hist.ctx.ops[0]!.args.slice(1, 3)).toEqual([-Math.floor((0.2 * nowX) / HISTORY_SECONDS_SHOWN) + dx, 0]);
    const next = hist.ctx.ops.filter((o) => o.op === 'fillRect')[0]!;
    expect((next.args[1] as number) + (next.args[3] as number) / 2).toBeCloseTo(bottom - (80 / (BANDS - 1)) * (bottom - top));
  });

  it('holds still while the time does (paused), and starts afresh after clear', () => {
    const { score, made } = view();
    const ctx = new RecordingContext();
    score.draw(asContext(ctx), W, H, frame(52), 1, 0);
    score.draw(asContext(ctx), W, H, frame(52), 1.5, 0);
    const hist = made[0]!;
    hist.ctx.ops.length = 0;
    score.draw(asContext(ctx), W, H, frame(52), 1.5, 0);
    score.draw(asContext(ctx), W, H, frame(52), 1.5, 0);
    expect(hist.ctx.ops).toEqual([]);
    score.clear();
    expect(hist.ctx.ops.map((o) => o.op)).toEqual(['clearRect']);
    hist.ctx.ops.length = 0;
    ctx.ops.length = 0;
    // the first draw after clear has no time before it: nothing written, and no history drawn
    score.draw(asContext(ctx), W, H, frame(52), 40, 0);
    expect(hist.ctx.ops).toEqual([]);
    expect(ctx.ops.filter((o) => o.op === 'drawImage')).toEqual([]);
  });

  it('starts afresh after more than half a second without a draw, rather than smear one result over the gap', () => {
    const { score, made } = view();
    const ctx = new RecordingContext();
    score.draw(asContext(ctx), W, H, frame(52), 1, 0);
    score.draw(asContext(ctx), W, H, frame(52), 1.4, 0);
    const hist = made[0]!;
    hist.ctx.ops.length = 0;
    // a hidden page: the time goes on with no draw, then one result comes
    score.draw(asContext(ctx), W, H, frame(80), 5, 0);
    expect(hist.ctx.ops.map((o) => o.op)).toEqual(['clearRect']);
    ctx.ops.length = 0;
    score.draw(asContext(ctx), W, H, frame(80), 5.1, 0);
    const streaks = hist.ctx.ops.filter((o) => o.op === 'fillRect');
    expect(streaks).toHaveLength(1);
    expect(streaks[0]!.args[2]).toBe(Math.floor((0.1 * nowX) / HISTORY_SECONDS_SHOWN));
  });

  it('leaves the on-screen context as it found it', () => {
    const { score } = view();
    const ctx = new RecordingContext();
    const before = ctx.stateSnapshot();
    score.draw(asContext(ctx), W, H, frame(52), 1, 0);
    score.draw(asContext(ctx), W, H, frame(52), 1.2, 0);
    expect(ctx.stateSnapshot()).toEqual(before);
  });

  it('lets its history canvas go on release, and makes another at the next draw', () => {
    const { score, made } = view();
    const ctx = new RecordingContext();
    score.draw(asContext(ctx), W, H, frame(52), 1, 0);
    score.draw(asContext(ctx), W, H, frame(52), 1.2, 0);
    score.release();
    expect(made[0]!.canvas).toMatchObject({ width: 0, height: 0 });
    score.draw(asContext(ctx), W, H, frame(52), 2, 0);
    score.draw(asContext(ctx), W, H, frame(52), 2.2, 0);
    expect(made).toHaveLength(2);
    expect(made[1]!.ctx.ops.filter((o) => o.op === 'fillRect')).toHaveLength(1);
  });

  it('keeps half the history across a step down, stretched to the same place', () => {
    const { score, made } = view();
    const ctx = new RecordingContext();
    score.draw(asContext(ctx), W, H, frame(52), 0, 1);
    score.draw(asContext(ctx), W, H, frame(52), 0.2, 1);
    expect(made.at(-1)!.canvas.width).toBe(Math.round(nowX / 2));
    const streak = made.at(-1)!.ctx.ops.find((o) => o.op === 'fillRect')!;
    expect(streak.args[2]).toBe(Math.floor((0.2 * Math.round(nowX / 2)) / HISTORY_SECONDS_SHOWN));
    expect(ctx.ops.filter((o) => o.op === 'drawImage').at(-1)!.args.slice(1)).toEqual([0, 0, Math.round(nowX / 2), H, 0, 0, nowX, H]);
  });

  it("uses only the background, the laser-to-cyan ramp and the ice of Seikou's colours", () => {
    const { score, made } = view();
    const ctx = new RecordingContext();
    const all = (): VisualFrame => ({ stamp: 0, bands: new Float32Array(BANDS).fill(0.5), level: 0.7, peak: 3 });
    score.draw(asContext(ctx), W, H, all(), 0, 0);
    score.draw(asContext(ctx), W, H, all(), 0.3, 0);
    const colours: string[] = [];
    const add = (s: string | RecordedGradient): void => void (typeof s === 'string' ? colours.push(s) : colours.push(...s.stops.map(([, c]) => c)));
    for (const c of [ctx, made[0]!.ctx]) {
      for (const o of c.ops) {
        if (o.op === 'fillRect') add(o.fillStyle);
        if (o.op === 'stroke') add(o.strokeStyle);
        if (o.shadowBlur > 0) colours.push(o.shadowColor);
      }
      for (const g of c.gradients) add(g);
    }
    expect(colours.length).toBeGreaterThan(BANDS);
    expect(colours.filter((c) => !inPalette(c))).toEqual([]);
  });
});
