// SPDX-License-Identifier: LGPL-3.0-or-later
// The heap's soft maximum, its OutOfMemoryError reserve and the room left kept in the block, on a heap of 32 MB: the
// heap is the process's, so these tests run in a file of their own, each with its own sizes.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Block } from './block';
import { Jvm } from './jvm';
import { HEAP_ALLOCATIONS, HEAP_ROOM } from './native/layout';
import { I8, allocateObject, heapStats, inEmergency, registerClass, resetHeap } from './store';
import { VirtualClock, assembleClass } from '../../../../tests/helpers/jvm-asm';

const MB = 1 << 20;
const MAX = 32 * MB;
const RESERVE = 512 * 1024;

const made: Jvm[] = [];
afterEach(() => {
  for (const jvm of made.splice(0)) jvm.dispose();
  resetHeap();
});

/** A class id for statics-like objects of `slots` fields (16 + 8 * slots bytes), with no Java class. */
const plainClass = (slots: number): number => registerClass(undefined, { slots, refSlots: new Int32Array(0), elementBytes: 0, refElements: false });

/** Allocates objects of class `id` until one fails; returns how many were made. */
function fill(id: number): number {
  let n = 0;
  while (allocateObject(id, false) !== 0) n++;
  return n;
}

describe('a 32 MB heap', () => {
  it('fills to its soft maximum, and the reserve behind it is whole', () => {
    resetHeap({ initial: 1 * MB, max: MAX });
    const id = plainClass(2); // 32 bytes
    fill(id);
    const used = heapStats().usedBytes;
    expect(used).toBeLessThanOrEqual(MAX);
    expect(used).toBeGreaterThan(MAX - 32);
    const reserve = inEmergency(() => fill(id)) * 32;
    expect(reserve).toBeGreaterThanOrEqual(RESERVE - 32);
  });

  it('the allocation that the soft maximum refuses is the one a copy of the block\'s header says it will', () => {
    resetHeap({ initial: 1 * MB, max: MAX });
    const id = plainClass(5); // 56 bytes
    const big = plainClass(30); // 256 bytes
    // most of the way, in two sizes
    for (let i = 0; i < 100_000; i++) expect(allocateObject(i % 3 === 0 ? big : id, false)).not.toBe(0);
    const copy = Block.attach(I8.buffer.slice(0) as ArrayBuffer);
    const header = copy.i32;
    const room = header[HEAP_ROOM >>> 2]!;
    const counted = header[HEAP_ALLOCATIONS >>> 2]!;
    expect(counted).toBe(100_000);
    expect(heapStats().allocations).toBe(100_000);
    const fits = Math.floor(room / 56);
    expect(fits).toBeGreaterThan(1000);
    let made = 0;
    while (allocateObject(id, false) !== 0) made++;
    expect(made).toBe(fits);
    expect(heapStats().allocations).toBe(100_000 + fits);
  });

  it('a Java loop that keeps everything it makes ends in a catchable OutOfMemoryError', { timeout: 120_000 }, async () => {
    const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
    const clock = new VirtualClock();
    const jvm = new Jvm({
      bootJars: [jar('../../../bdj-classlib/libbluray-j2se.jar'), jar('../../../bdj-classlib/libbluray-awt-j2se.jar'), jar('../../../bdj-classlib/rt-bdj.jar')],
      nowMs: clock.nowMs,
      setTimer: clock.setTimer,
      stdout: () => {},
      stderr: () => {},
      heapBytes: { initial: 1 * MB, max: MAX },
    });
    made.push(jvm);
    // static int m() { try { Object[] list = null; for (;;) { Object[] node = new Object[2]; node[0] = list; list = node; } }
    //   catch (OutOfMemoryError e) { return 1; } }
    const ACONST_NULL = 0x01, ASTORE_0 = 0x4b, ICONST_2 = 0x05, ANEWARRAY = 0xbd, DUP = 0x59, ICONST_0 = 0x03;
    const ALOAD_0 = 0x2a, AASTORE = 0x53, GOTO = 0xa7, POP = 0x57, ICONST_1 = 0x04, IRETURN = 0xac;
    const OBJECT = ['class', 'java/lang/Object'] as const;
    const code = [
      ACONST_NULL, ASTORE_0, // 0..1
      ICONST_2, ANEWARRAY, { c: OBJECT }, DUP, ICONST_0, ALOAD_0, AASTORE, ASTORE_0, // 2..10
      GOTO, 0xff, 0xf7, // 11..13: back to 2
      POP, ACONST_NULL, ASTORE_0, ICONST_1, IRETURN, // 14..18: the handler drops the list first
    ];
    jvm.loader.define(
      'T',
      assembleClass('T', [{ name: 'm', desc: '()I', code, handlers: [[0, 14, 14, 'java/lang/OutOfMemoryError']] }]),
      null,
      null,
    );
    expect(await jvm.callStatic('T', 'm', '()I')).toBe(1);
  });
});
