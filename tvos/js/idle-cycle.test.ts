// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { continueItem, manyTitles } from './fixtures/titles';
import { idleOrder } from './idle-cycle';

/** A repeatable source of numbers in [0, 1). */
function seeded(seed: number): () => number {
  let x = seed;
  return () => (x = (x * 48271) % 2147483647) / 2147483647;
}

describe('the idle cycle', () => {
  const titles = manyTitles(20);
  const continuing = [continueItem({ titleId: titles[3]!.id }), continueItem({ titleId: titles[7]!.id }), continueItem({ titleId: null })];
  const rest = titles.map((t) => t.id).filter((id) => id !== titles[3]!.id && id !== titles[7]!.id);

  it('is every title not in Continue watching, once each', () => {
    const order = idleOrder(titles, continuing, seeded(1));
    expect([...order].sort()).toEqual([...rest].sort());
  });

  it('is in the order chance gives', () => {
    expect(idleOrder(titles, continuing, seeded(1))).not.toEqual(rest);
    expect(idleOrder(titles, continuing, seeded(1))).toEqual(idleOrder(titles, continuing, seeded(1)));
    expect(idleOrder(titles, continuing, seeded(2))).not.toEqual(idleOrder(titles, continuing, seeded(1)));
  });

  it('can reach both ends of the range of chance', () => {
    for (const random of [() => 0, () => 0.999999]) expect([...idleOrder(titles, [], random)].sort()).toEqual(titles.map((t) => t.id).sort());
  });
});
