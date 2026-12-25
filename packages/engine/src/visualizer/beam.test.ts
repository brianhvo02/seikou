// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { BANDS, type VisualFrame } from './analysis';
import { FILAMENTS, drawBeam } from './beam';
import { asContext, inPalette, RecordingContext, type RecordedGradient, type RecordedOp } from './recording-context';

const W = 1920;
const H = 1080;

/** A frame with `strength` in band `band` alone (every band when `band` is null). */
function frame(band: number | null, strength = 0.8, level = 0.6): VisualFrame {
  const bands = new Float32Array(BANDS);
  if (band === null) bands.fill(strength);
  else bands[band] = strength;
  return { stamp: 0, bands, level, peak: band ?? 0 };
}

const strokes = (ctx: RecordingContext): RecordedOp[] => ctx.ops.filter((o) => o.op === 'stroke');
/** Vertical strokes: the filaments. */
const filaments = (ctx: RecordingContext): RecordedOp[] => strokes(ctx).filter((o) => o.path.length === 2 && o.path[0]![0] === o.path[1]![0] && o.path[0]![1] !== o.path[1]![1]);

/** Every colour the drawing used: styles as strings, gradient stops, shadow colours where a shadow is cast. */
function colours(ctx: RecordingContext): string[] {
  const out: string[] = [];
  const add = (s: string | RecordedGradient): void => {
    if (typeof s === 'string') out.push(s);
    else for (const [, c] of s.stops) out.push(c);
  };
  for (const o of ctx.ops) {
    if (o.op === 'fillRect') add(o.fillStyle);
    if (o.op === 'stroke') add(o.strokeStyle);
    if (o.shadowBlur > 0) out.push(o.shadowColor);
  }
  for (const g of ctx.gradients) for (const [, c] of g.stops) out.push(c);
  return out;
}

describe('drawBeam', () => {
  it('draws one horizontal line of light on the background in silence, and nothing else', () => {
    const ctx = new RecordingContext();
    drawBeam(asContext(ctx), W, H, null, 0);
    const s = strokes(ctx);
    expect(s).toHaveLength(1);
    const [[x0, y0], [x1, y1]] = s[0]!.path as Array<[number, number]>;
    expect(y0).toBe(H / 2);
    expect(y1).toBe(H / 2);
    expect(x0).toBeCloseTo(W * 0.06);
    expect(x1).toBeCloseTo(W * 0.94);
    expect(ctx.ops[0]).toMatchObject({ op: 'fillRect', args: [0, 0, W, H], fillStyle: '#070e26' });
    expect(ctx.ops.filter((o) => o.op === 'fillRect')).toHaveLength(1);
    // a silent frame is drawn as no frame
    const quiet = new RecordingContext();
    drawBeam(asContext(quiet), W, H, { stamp: 0, bands: new Float32Array(BANDS), level: 0, peak: -1 }, 0);
    expect(strokes(quiet)).toHaveLength(1);
  });

  it.each([0, 40, 52, 95])("lifts a filament at band %i's place between 6 % and 94 % of the width, the tallest there", (band) => {
    const ctx = new RecordingContext();
    drawBeam(asContext(ctx), W, H, frame(band), 0);
    const f = filaments(ctx);
    expect(f.length).toBeGreaterThan(0);
    const height = (o: RecordedOp): number => Math.abs(o.path[1]![1] - o.path[0]![1]);
    const tallest = f.reduce((a, b) => (height(b) > height(a) ? b : a));
    const place = W * 0.06 + (band / (BANDS - 1)) * W * 0.88;
    expect(Math.abs(tallest.path[0]![0] - place)).toBeLessThanOrEqual((W * 0.88) / (FILAMENTS - 1) / 2 + 1e-6);
    // centred on the line, and as tall as the band is strong (through the power curve)
    expect((tallest.path[0]![1] + tallest.path[1]![1]) / 2).toBeCloseTo(H / 2);
    expect(height(tallest)).toBeGreaterThan(H * 0.4);
    expect(height(tallest)).toBeLessThanOrEqual(H * 0.8 + 1e-6);
  });

  it('sets a filament as tall as the power curve of its strength: 0.8 of the height at full', () => {
    // a step down: a filament for each band, exactly at its place
    const ctx = new RecordingContext();
    drawBeam(asContext(ctx), W, H, frame(52, 0.1), 1);
    const tallest = Math.max(...filaments(ctx).map((o) => Math.abs(o.path[1]![1] - o.path[0]![1])));
    expect(tallest).toBeCloseTo(0.8 * H * Math.min(1, Math.fround(0.1) ** 0.55 * 1.15), 9); // the bands are 32-bit floats
  });

  it('leaves the context as it found it', () => {
    const ctx = new RecordingContext();
    ctx.lineCap = 'butt';
    ctx.fillStyle = '#123456';
    const before = ctx.stateSnapshot();
    drawBeam(asContext(ctx), W, H, frame(null, 0.7, 0.8), 0);
    expect(ctx.stateSnapshot()).toEqual(before);
  });

  it('lifts quiet bands more than in proportion (a power curve on the strength)', () => {
    const tall = (strength: number): number => {
      const ctx = new RecordingContext();
      drawBeam(asContext(ctx), W, H, frame(52, strength), 0);
      return Math.max(...filaments(ctx).map((o) => Math.abs(o.path[1]![1] - o.path[0]![1])));
    };
    expect(tall(0.1)).toBeGreaterThan(tall(0.8) * 0.3);
    expect(tall(0.8)).toBeGreaterThan(tall(0.1));
  });

  it('thickens the line and grows its glow with the level', () => {
    const line = (level: number): RecordedOp => {
      const ctx = new RecordingContext();
      drawBeam(asContext(ctx), W, H, frame(52, 0.5, level), 0);
      return strokes(ctx).at(-1)!;
    };
    expect(line(0.9).lineWidth).toBeGreaterThan(line(0.1).lineWidth);
    expect(line(0.9).shadowBlur).toBeGreaterThan(line(0.1).shadowBlur);
  });

  it("uses only the background, the laser-to-cyan ramp and the ice of Seikou's colours", () => {
    const ctx = new RecordingContext();
    drawBeam(asContext(ctx), W, H, frame(null, 0.7, 0.8), 0);
    const all = colours(ctx);
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((c) => !inPalette(c))).toEqual([]);
  });

  it('draws half the filaments a step down', () => {
    const count = (step: number): number => {
      const ctx = new RecordingContext();
      drawBeam(asContext(ctx), W, H, frame(null, 0.7), step);
      return filaments(ctx).length;
    };
    expect(count(0)).toBe(FILAMENTS);
    expect(count(1)).toBe(FILAMENTS / 2);
    expect(count(2)).toBe(FILAMENTS / 2);
  });

  it('draws the same for the same frame', () => {
    const a = new RecordingContext();
    const b = new RecordingContext();
    drawBeam(asContext(a), W, H, frame(30), 0);
    drawBeam(asContext(b), W, H, frame(30), 0);
    expect(JSON.stringify(a.ops)).toBe(JSON.stringify(b.ops));
  });
});
