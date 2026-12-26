// SPDX-License-Identifier: LGPL-3.0-or-later
// Which rows of which frames a picture is drawn from. Every backend that draws for the `Deinterlacer` (WebGL here, the
// Apple TV app's Metal) asks this one function, so that they cannot choose differently.

import type { PictureOp } from './cadence';

/** What a picture is drawn from, in slots. @internal */
export type DrawPlan =
  /** Rows 0, 2, … from `even` and rows 1, 3, … from `odd`: a weave (the same slot twice) or a field match. */
  | { readonly kind: 'rows'; readonly even: number; readonly odd: number }
  /**
   * One field of `cur` kept (`parity` 0 the top field's rows, 1 the bottom's) and the other rows interpolated, with
   * `prev` and `next` (each `cur` where the stream has none). `dspParity` is `parity` xor top field first; `intra`
   * is a stream's first field, which is interpolated from its own frame alone.
   */
  | {
      readonly kind: 'field';
      readonly prev: number;
      readonly cur: number;
      readonly next: number;
      readonly parity: 0 | 1;
      readonly dspParity: 0 | 1;
      readonly intra: boolean;
    };

/** The plan for `op` on the frame in `slots.cur`; `fieldOrder` as `DeinterlaceBackend.render` takes it. @internal */
export function drawPlan(
  op: PictureOp,
  slots: { readonly prev: number | null; readonly cur: number; readonly next: number | null },
  fieldOrder: 'tff' | 'bff',
): DrawPlan {
  const { prev, cur, next } = slots;
  const tff = fieldOrder === 'tff';
  if (op.kind === 'interpolate') {
    const parity = op.field === 'top' ? 0 : 1;
    // A stream's first field has nothing before it; its second field takes its own frame as the previous one, and the
    // last frame takes itself as the next, as ffmpeg's bwdif does.
    const intra = prev === null && parity === (tff ? 0 : 1);
    return { kind: 'field', prev: prev ?? cur, cur, next: next ?? cur, parity, dspParity: tff === (parity === 0) ? 1 : 0, intra };
  }
  if (op.kind === 'weave') return { kind: 'rows', even: cur, odd: cur };
  // The first parity (top for top field first) comes from cur for `prev` and from the next frame for `next`. Without
  // the other frame, the picture is this one as coded.
  const other = (op.with === 'prev' ? prev : next) ?? cur;
  const curGivesTop = (op.with === 'prev') === tff;
  return curGivesTop ? { kind: 'rows', even: cur, odd: other } : { kind: 'rows', even: other, odd: cur };
}
