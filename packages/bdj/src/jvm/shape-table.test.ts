// SPDX-License-Identifier: LGPL-3.0-or-later
// The C collector's shape table on a heap on the C module's memory: when it is made and what that costs. The heap is
// the process's, so these tests run in a file of their own.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryBacking } from './block';
import type { ObjectShape } from './collector';
import { loadNativeModuleSync } from './native/module';
import {
  addJvm,
  allocate,
  bindData,
  collectNow,
  collectorStats,
  createHeapOn,
  heapBlockSizes,
  inEmergency,
  registerClass,
  removeJvm,
  resetHeap,
  sideTableSizes,
} from './store';

const MB = 1 << 20;
const compiled = new WebAssembly.Module(readFileSync(new URL('../../native/bdj.wasm', import.meta.url)));

const jvms: { token: object; roots: { roots(exact: (at: number) => void): void } }[] = [];
afterEach(() => {
  for (const j of jvms.splice(0)) removeJvm(j.token, j.roots, []);
  resetHeap();
});

/** A heap of `max` bytes on a new C module's memory, with a JVM alive whose exact roots are `kept`. */
function nativeHeap(max: number, kept: number[]): void {
  resetHeap();
  const sizes = { initial: max, max };
  const native = loadNativeModuleSync(compiled, heapBlockSizes(sizes));
  createHeapOn(sizes, memoryBacking(native.memory));
  const j = { token: {}, roots: { roots: (exact: (at: number) => void) => kept.forEach(exact) } };
  addJvm(j.token, j.roots);
  jvms.push(j);
}

const plain = (slots: number, refs: number[] = []): ObjectShape => ({ slots, refSlots: Int32Array.from(refs), elementBytes: 0, refElements: false });
const INTS: ObjectShape = { slots: 0, refSlots: new Int32Array(0), elementBytes: 4, refElements: false };

describe('the shape table', () => {
  it('is never made in the memory of an object a collection freed before the side tables have let go of that object', () => {
    const kept: number[] = [];
    nativeHeap(1 * MB, kept);
    const ints = registerClass(undefined, INTS);
    const small = registerClass(undefined, plain(1));
    const big = registerClass(undefined, plain(8000));
    // a 64 KB object with native data, garbage: the one span the next collection frees
    const x = allocate(big, 0, false);
    expect(x).toBeGreaterThan(0);
    bindData(x, 'x');
    // the rest of the block, reserve and all, full of kept objects
    inEmergency(() => {
      for (let at; (at = allocate(ints, 1000, false)) !== 0;) kept.push(at);
      for (let at; (at = allocate(small, 0, false)) !== 0;) kept.push(at);
    });
    // classes made while the table has no room to grow: the C collector waits for one
    for (let i = 0; i < 300; i++) registerClass(undefined, plain(4, [0, 1, 2]));
    expect(sideTableSizes().nativeData).toBe(1);
    const before = collectorStats();
    collectNow();
    // x's native data went with x, though the larger table is made where x was
    expect(sideTableSizes().nativeData).toBe(0);
    expect(collectorStats().fallbacks - before.fallbacks).toBe(1);
    // and the next collection runs in C
    collectNow();
    expect(collectorStats().native - before.native).toBe(1);
  });

  it('costs a class registration the same at 4,000 classes as at 1,000', () => {
    nativeHeap(64 * MB, []);
    const perClass = (n: number): number => {
      const t0 = performance.now();
      for (let i = 0; i < n; i++) registerClass(undefined, plain(6, [0, 2, 4]));
      return (performance.now() - t0) / n;
    };
    // the least of three batches of 500, so that a pause of the host's own collector does not count
    const least = (): number => Math.min(perClass(500), perClass(500), perClass(500));
    perClass(500);
    const early = least(); // classes 500 to 2,000
    perClass(2000);
    const late = least(); // classes 4,000 to 5,500
    // the whole table rebuilt at each registration made the late ones about 3 times dearer
    expect(late).toBeLessThan(early * 2);
  });
});
