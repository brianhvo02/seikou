// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { joinFields, type RawUnit, type VideoUnit } from '../../src/remux/video-copy';

const sps = new Uint8Array([0x67, 1]);
const pps = new Uint8Array([0x68, 2]);

/** A fake unit: its bytes are `[tag]`; `I` is key, `P` reference, `B` neither; `t`/`b` a top or bottom field. */
function unit(tag: number, kind: 'I' | 'P' | 'B', field: 'top' | 'bottom' | null, frame: number, withSets = false): RawUnit {
  return { frame, pts90: frame * 3750, dts90: frame * 3750, key: kind === 'I', reference: kind !== 'B', field, data: new Uint8Array([tag]), sps: withSets ? sps : null, pps: withSets ? [pps] : [] };
}

async function join(units: RawUnit[]): Promise<VideoUnit[]> {
  async function* source(): AsyncGenerator<RawUnit> {
    yield* units;
  }
  const out: VideoUnit[] = [];
  for await (const u of joinFields(source())) out.push(u);
  return out;
}

describe('joinFields', () => {
  it('joins a top field and the bottom field after it', async () => {
    const out = await join([unit(1, 'I', 'top', 0, true), unit(2, 'P', 'bottom', 0), unit(3, 'P', 'top', 1), unit(4, 'P', 'bottom', 1)]);
    expect(out.map((u) => [...u.data])).toEqual([[1, 2], [3, 4]]);
    expect(out.map((u) => u.frame)).toEqual([0, 1]);
  });

  it('joins a bottom field and the top field after it', async () => {
    const out = await join([unit(1, 'P', 'bottom', 5), unit(2, 'P', 'top', 5)]);
    expect(out.map((u) => [...u.data])).toEqual([[1, 2]]);
    expect(out[0]!.frame).toBe(5);
  });

  it('passes on a lone field followed by a frame picture', async () => {
    const out = await join([unit(1, 'P', 'top', 3), unit(2, 'P', null, 4), unit(3, 'B', 'bottom', 5)]);
    expect(out.map((u) => [...u.data])).toEqual([[1], [2], [3]]);
  });

  it('takes the key flag, SPS and PPS from the first field', async () => {
    const [first] = await join([unit(1, 'I', 'top', 0, true), unit(2, 'P', 'bottom', 0)]);
    expect(first!.key).toBe(true);
    expect(first!.sps).toBe(sps);
    expect(first!.pps).toEqual([pps]);
    const [second] = await join([unit(1, 'P', 'top', 0), unit(2, 'I', 'bottom', 0, true)]);
    expect(second!.key).toBe(false);
    expect(second!.sps).toBeNull();
  });

  it('is a reference when either field is', async () => {
    const out = await join([unit(1, 'B', 'top', 0), unit(2, 'P', 'bottom', 0), unit(3, 'P', 'top', 1), unit(4, 'B', 'bottom', 1), unit(5, 'B', 'top', 2), unit(6, 'B', 'bottom', 2)]);
    expect(out.map((u) => u.reference)).toEqual([true, true, false]);
  });
});
