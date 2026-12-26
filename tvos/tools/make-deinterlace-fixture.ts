// SPDX-License-Identifier: LGPL-3.0-or-later
// Writes the frames the app's deinterlacer is tested on, with the counts and pictures the engine's CPU references give
// for them, into tvos/app/Tests/deinterlace-fixture.{json,bin}: npm run tvos:deinterlace-fixture. With `--check` it
// fails when they differ from what it would write.
import { readFileSync, writeFileSync } from 'node:fs';
import { bwdifField, bwdifIntraField } from '@seikou/engine/deinterlace/bwdif-cpu';
import type { PictureOp } from '@seikou/engine/deinterlace/cadence';
import { drawPlan, type DrawPlan } from '@seikou/engine/deinterlace/draw-plan';
import { COMB_CELL, frameMetrics, type Plane } from '@seikou/engine/deinterlace/metrics-cpu';

/** What `deinterlace-fixture.json` holds. The .bin has the frames, then the pictures, as NV12 with packed rows. */
export interface DeinterlaceFixture {
  readonly width: 136;
  readonly height: 72;
  readonly frames: 5;
  /** Slots are frame numbers. `counts` in the order `metricsFromCounts` reads them. */
  readonly measures: readonly { readonly prev: number; readonly cur: number; readonly next: number; readonly counts: readonly number[] }[];
  /** `offset` in bytes into the .bin. */
  readonly pictures: readonly { readonly name: string; readonly plan: DrawPlan; readonly cheap: boolean; readonly offset: number }[];
}

/** Three comb cells across and two down, the last of each a part cell. */
const WIDTH = 136;
const HEIGHT = 72;
const CHROMA_WIDTH = WIDTH / 2;
const CHROMA_HEIGHT = HEIGHT / 2;
const FRAMES = 5;

/** The box: its size, where it starts and its step a moment. It leaves at the right edge and comes back at the left, so that a frame combs in cells no one window holds. */
const BOX = { width: 24, height: 40, left: 104, top: 27, step: 6 } as const;

interface Planes {
  readonly y: Plane;
  readonly u: Plane;
  readonly v: Plane;
}

const plane = (width: number, height: number, at: (x: number, y: number) => number): Plane => {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = at(x, y);
  return { width, height, stride: width, data };
};

/** The scene at moment `m`, whole: a still, noisy background with the box over it. */
function moment(m: number): Planes {
  let state = m + 1;
  const noise = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return ((state >>> 16) % 7) - 3;
  };
  const left = BOX.left + BOX.step * m;
  const inBox = (x: number, y: number): boolean => (((x - left) % WIDTH) + WIDTH) % WIDTH < BOX.width && y >= BOX.top && y < BOX.top + BOX.height;
  return {
    y: plane(WIDTH, HEIGHT, (x, y) => {
      const n = noise();
      return inBox(x, y) ? 220 : 40 + ((3 * x + 5 * y) & 127) + n;
    }),
    u: plane(CHROMA_WIDTH, CHROMA_HEIGHT, (x, y) => (inBox(2 * x, 2 * y) ? 160 : 128)),
    v: plane(CHROMA_WIDTH, CHROMA_HEIGHT, (x) => 96 + (x >> 1)),
  };
}

/** `even`'s rows 0, 2, … and `odd`'s rows 1, 3, …. */
const rows = (even: Plane, odd: Plane): Plane => plane(even.width, even.height, (x, y) => (y % 2 === 0 ? even : odd).data[y * even.width + x]!);

const each = (planes: Planes, others: readonly Planes[], make: (p: Plane, ...o: Plane[]) => Plane): Planes => ({
  y: make(planes.y, ...others.map((o) => o.y)),
  u: make(planes.u, ...others.map((o) => o.u)),
  v: make(planes.v, ...others.map((o) => o.v)),
});

/** Field `parity` of `cur` kept, each other row the average of the kept rows above and below, rounded down. */
const lineAverage = (cur: Plane, parity: 0 | 1): Plane =>
  plane(cur.width, cur.height, (x, y) => {
    const at = (row: number): number => cur.data[row * cur.width + x]!;
    if (y % 2 === parity) return at(y);
    // at an edge the one neighbour counts twice
    return (at(y > 0 ? y - 1 : y + 1) + at(y + 1 < cur.height ? y + 1 : y - 1)) >> 1;
  });

/** Frame `k`: its top field from moment 2k and its bottom field from the moment after. */
const frames = Array.from({ length: FRAMES }, (_, k) => each(moment(2 * k), [moment(2 * k + 1)], rows));

/** The ten counts of the app's measurement, worked back from the engine's metrics. */
function countsOf(prev: number, cur: number, next: number): number[] {
  const [p, c, n] = [frames[prev]!.y, frames[cur]!.y, frames[next]!.y];
  const window = 4 * COMB_CELL * COMB_CELL;
  const px = WIDTH * HEIGHT;
  const t = frameMetrics(p, c, n, 'tff');
  const b = frameMetrics(p, c, n, 'bff');
  const tp = frameMetrics(p, c, null, 'tff');
  return [
    t.combWoven * window,
    t.combMatchPrev * window,
    b.combMatchPrev * window,
    b.combMatchNext * window,
    t.combMatchNext * window,
    tp.motionTff * px,
    tp.motionBff * px,
    (t.motionBff - tp.motionBff) * px,
    (t.motionTff - tp.motionTff) * px,
    t.diffPrev * px * 255,
  ].map(Math.round);
}

/** The picture `plan` means. */
function drawn(plan: DrawPlan, cheap: boolean): Planes {
  if (plan.kind === 'rows') return each(frames[plan.even]!, [frames[plan.odd]!], rows);
  const { parity, dspParity, intra } = plan;
  return each(frames[plan.prev]!, [frames[plan.cur]!, frames[plan.next]!], (prev, cur, next) => {
    if (cheap) return lineAverage(cur!, parity);
    return intra ? bwdifIntraField(cur!, parity) : bwdifField(prev, cur!, next!, parity, (parity ^ dspParity) === 1);
  });
}

function nv12({ y, u, v }: Planes): Uint8Array {
  const out = new Uint8Array(y.data.length + 2 * u.data.length);
  out.set(y.data);
  u.data.forEach((value, i) => {
    out[y.data.length + 2 * i] = value;
    out[y.data.length + 2 * i + 1] = v.data[i]!;
  });
  return out;
}

const TOP: PictureOp = { kind: 'interpolate', field: 'top' };
const BOTTOM: PictureOp = { kind: 'interpolate', field: 'bottom' };
const PREV: PictureOp = { kind: 'match', with: 'prev' };
const NEXT: PictureOp = { kind: 'match', with: 'next' };

const MIDDLE = { prev: 1, cur: 2, next: 3 };
const FIRST = { prev: null, cur: 0, next: 1 };
const LAST = { prev: 3, cur: 4, next: null };

const PICTURES: readonly (readonly [name: string, op: PictureOp, slots: Parameters<typeof drawPlan>[1], order: 'tff' | 'bff', cheap?: true])[] = [
  ['weave', { kind: 'weave' }, MIDDLE, 'tff'],
  ['match-prev-tff', PREV, MIDDLE, 'tff'],
  ['match-next-tff', NEXT, MIDDLE, 'tff'],
  ['match-prev-bff', PREV, MIDDLE, 'bff'],
  ['match-next-bff', NEXT, MIDDLE, 'bff'],
  ['top-first', TOP, FIRST, 'tff'],
  ['bottom-first', BOTTOM, FIRST, 'tff'],
  ['top-mid', TOP, MIDDLE, 'tff'],
  ['bottom-mid', BOTTOM, MIDDLE, 'tff'],
  ['bottom-mid-bff', BOTTOM, MIDDLE, 'bff'],
  ['bottom-last', BOTTOM, LAST, 'tff'],
  ['top-mid-cheap', TOP, MIDDLE, 'tff', true],
  ['bottom-mid-cheap', BOTTOM, MIDDLE, 'tff', true],
];

const blocks = frames.map(nv12);
const pictures = PICTURES.map(([name, op, slots, order, cheap = false]) => {
  const plan = drawPlan(op, slots, order);
  const offset = blocks.reduce((sum, b) => sum + b.length, 0);
  blocks.push(nv12(drawn(plan, cheap)));
  return { name, plan, cheap, offset };
});
const fixture: DeinterlaceFixture = {
  width: WIDTH,
  height: HEIGHT,
  frames: FRAMES,
  measures: ([[0, 0, 1], [0, 1, 2], [1, 2, 3], [3, 4, 4]] as const).map(([prev, cur, next]) => ({ prev, cur, next, counts: countsOf(prev, cur, next) })),
  pictures,
};

const files: readonly (readonly [name: string, bytes: Uint8Array])[] = [
  ['deinterlace-fixture.json', Buffer.from(`${JSON.stringify(fixture, null, 2)}\n`)],
  ['deinterlace-fixture.bin', Buffer.concat(blocks)],
];
const check = process.argv.includes('--check');
for (const [name, bytes] of files) {
  const path = new URL(`../app/Tests/${name}`, import.meta.url);
  if (!check) {
    writeFileSync(path, bytes);
  } else if (!readFileSync(path).equals(bytes)) {
    console.error(`${name} is stale: run npm run tvos:deinterlace-fixture`);
    process.exitCode = 1;
  }
}
