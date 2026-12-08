// SPDX-License-Identifier: LGPL-3.0-or-later
/** Cutting one segment's coded pictures, in decode order, to the frames an episode plays, without re-encoding. */

/** What the cut needs to know of one coded picture (an access unit, or a frame's two fields joined). */
export interface CutUnit {
  /** The frame it shows, counted in the clip as the planner counts frames. */
  frame: number;
  /** Decoding can start here (an IDR, or an I picture with a recovery point). */
  key: boolean;
  /** Later pictures may refer to it (H.264 nal_ref_idc not 0). */
  reference: boolean;
}

/**
 * Thrown when an episode's (or a segment's) first frame is not a key frame: copying from there would start with
 * pictures that cannot be decoded. The command line exits with code 2.
 */
export class RemuxCutError extends Error {
  /** `where` names the chapter and its time, such as `Chapter 3 at 0:00:04.004`. */
  constructor(where: string) {
    super(`${where} does not start on a key frame, so it can't be cut without re-encoding.`);
    this.name = 'RemuxCutError';
  }
}

/** A stream a remux can't write (yet, or as the disc has it); the command line reports it as refused input (exit 2). */
export class RemuxUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemuxUnsupportedError';
  }
}

/**
 * The units of `units` (one segment's, in decode order) that show frames `start` to `end` (half-open), in decode
 * order. Units before the one showing `start` are skipped; that one must be a key frame, else a `RemuxCutError` with
 * `where()`'s text is thrown, as it is when no unit shows `start` before one shows a later frame or the input ends.
 * After it, a unit showing a frame before `start` (a leading picture of the start key frame, which refers to the
 * pictures before it) is dropped, and the first key frame showing `end` or later ends the cut. A non-reference
 * picture showing `end` or later is dropped. A reference picture showing `end` or later is held, and yielded just
 * before the next kept unit, which may refer to it; one with no kept unit after it is dropped.
 *
 * With `holdTrailing` false (a segment another segment of the episode follows, whose frames those times belong to)
 * a reference picture showing `end` or later ends the cut instead: it is not written, and neither is anything after
 * it, which might refer to it.
 */
export async function* cutDecodeOrder<U extends CutUnit>(
  units: AsyncIterable<U>,
  start: number,
  end: number,
  where: () => string,
  holdTrailing = true,
): AsyncGenerator<U> {
  let started = false;
  const held: U[] = [];
  for await (const unit of units) {
    if (!started) {
      if (unit.frame < start) continue;
      if (unit.frame > start || !unit.key) throw new RemuxCutError(where());
      started = true;
      yield unit;
      continue;
    }
    if (unit.frame < start) continue;
    if (unit.frame >= end) {
      if (unit.key || (unit.reference && !holdTrailing)) return;
      if (unit.reference) held.push(unit);
      continue;
    }
    yield* held.splice(0);
    yield unit;
  }
  if (!started) throw new RemuxCutError(where());
}
