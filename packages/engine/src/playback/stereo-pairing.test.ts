// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { PipelineUnit } from './pipeline';
import { StereoPairer } from './stereo-pairing';

const unit = (dtsUs: number, tag: number): PipelineUnit => ({ data: new Uint8Array([tag]), ptsUs: dtsUs + 40_000, dtsUs, inRange: true });
const tags = (out: ReturnType<StereoPairer['take']>): Array<[number, number | null]> => out.map((p) => [p.base.data[0]!, p.dependent ? p.dependent[0]! : null]);

describe('StereoPairer', () => {
  it('pairs units of equal decode time, in order', () => {
    const p = new StereoPairer();
    p.pushBase(unit(0, 1));
    p.pushBase(unit(1000, 2));
    p.pushDependent(unit(0, 11));
    p.pushDependent(unit(1000, 12));
    expect(tags(p.take())).toEqual([[1, 11], [2, 12]]);
    expect(p.waiting).toBe(0);
  });

  it('keeps a base unit until its dependent unit comes, and a dependent unit until its base comes', () => {
    const p = new StereoPairer();
    p.pushDependent(unit(0, 11));
    expect(p.take()).toEqual([]);
    p.pushBase(unit(0, 1));
    p.pushBase(unit(1000, 2));
    expect(tags(p.take())).toEqual([[1, 11]]);
    expect(p.waiting).toBe(1);
    p.pushDependent(unit(1000, 12));
    expect(tags(p.take())).toEqual([[2, 12]]);
  });

  it('pairs by presentation time when the units carry no decode time', () => {
    const p = new StereoPairer();
    p.pushBase({ data: new Uint8Array([1]), ptsUs: 500, inRange: true });
    p.pushDependent({ data: new Uint8Array([11]), ptsUs: 500, inRange: true });
    expect(tags(p.take())).toEqual([[1, 11]]);
  });

  it('drops a dependent unit no base unit has, and sends a base unit alone when the dependent view has passed it', () => {
    const p = new StereoPairer();
    p.pushDependent(unit(0, 10)); // before the first base unit: the two clips started on different pictures
    p.pushBase(unit(1000, 1));
    p.pushBase(unit(2000, 2));
    p.pushBase(unit(3000, 3));
    p.pushDependent(unit(2000, 12)); // the dependent unit of 1000 never came
    p.pushDependent(unit(3000, 13));
    expect(tags(p.take())).toEqual([[1, null], [2, 12], [3, 13]]);
  });

  it('sends every waiting base unit alone once the dependent view has ended', () => {
    const p = new StereoPairer();
    p.pushBase(unit(0, 1));
    p.pushBase(unit(1000, 2));
    p.pushDependent(unit(0, 11));
    p.dependentEnded();
    expect(tags(p.take())).toEqual([[1, 11], [2, null]]);
    p.pushBase(unit(2000, 3));
    expect(tags(p.take())).toEqual([[3, null]]);
  });

  it('forgets both sides on a reset', () => {
    const p = new StereoPairer();
    p.pushBase(unit(0, 1));
    p.pushDependent(unit(1000, 12));
    p.dependentEnded();
    p.reset();
    expect(p.waiting).toBe(0);
    p.pushBase(unit(5000, 5));
    expect(p.take()).toEqual([]); // the dependent view is not ended any more
    p.pushDependent(unit(5000, 15));
    expect(tags(p.take())).toEqual([[5, 15]]);
  });
});
