/*
 * Original code for Seikou: tests of the inflate streams' handles (streams.ts) over a stand-in for a native host's
 * module, whose streams live in a table of the host's that outlives every heap: what a heap made again does to the
 * handles still open, and where a handle C refused to open goes.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { Jvm } from '../jvm';
import { memoryBacking } from '../block';
import { createHeapOn, heapBlockSizes, resetHeap } from '../store';
import { KERNEL_BAD_STREAM, KERNEL_OK } from './layout';
import { loadNativeModule, type NativeModule } from './module';
import { closeStream, openStream, openStreamCount, streamReset } from './streams';
import { readNativeModule } from '../../../../../tests/helpers/bdj-native';

const SIZES = { initial: 512 * 1024, max: 1024 * 1024 };

/**
 * A heap on a fresh module's memory, and a host over that memory whose stream table is `table` (a handle in it is open
 * in the host), as a native host's static table: it refuses to open a handle already open, or one `refuse` names.
 */
async function hostHeap(table: Set<number>, refuse: (handle: number) => boolean = () => false): Promise<{ host: NativeModule; jvm: Jvm }> {
  const mod = await loadNativeModule(readNativeModule(), heapBlockSizes(SIZES));
  createHeapOn(SIZES, memoryBacking(mod.memory));
  const host: NativeModule = {
    ...mod,
    hostStreams: true,
    inflateOpen: (handle) => {
      if (table.has(handle) || refuse(handle)) return KERNEL_BAD_STREAM;
      table.add(handle);
      return KERNEL_OK;
    },
    inflateReset: (handle) => (table.has(handle) ? KERNEL_OK : KERNEL_BAD_STREAM),
    inflateClose: (handle) => (table.delete(handle) ? KERNEL_OK : KERNEL_BAD_STREAM),
  };
  // what openStream reads of a JVM on a host's module: its module, its owner, and its threads when it asks to collect
  const jvm = { module: host, owner: {}, threads: { preempt: () => {} } } as unknown as Jvm;
  return { host, jvm };
}

afterEach(() => resetHeap());

describe('a native host\'s stream handles', () => {
  it('are all closed in the host when the heap is made again, though no JVM was disposed', async () => {
    const table = new Set<number>();
    const first = await hostHeap(table);
    const a = openStream(first.jvm, false)!;
    const b = openStream(first.jvm, true)!;
    expect([a, b]).not.toContain(null);
    expect(table).toEqual(new Set([a.handle, b.handle]));
    const second = await hostHeap(table);
    // the host's table holds nothing of the heap before
    expect(table.size).toBe(0);
    expect(() => streamReset(a)).toThrow(/not open/);
    // and the handles open again in the new heap
    const c = openStream(second.jvm, false)!;
    const d = openStream(second.jvm, false)!;
    expect(c).not.toBeNull();
    expect(d).not.toBeNull();
    expect(openStreamCount()).toBe(2);
    closeStream(a);
    expect(table.size).toBe(2);
    closeStream(c);
    closeStream(d);
    expect(table.size).toBe(0);
  });

  it('a handle C refused to open is not the next one offered', async () => {
    const table = new Set<number>();
    let armed = false;
    let refused = 0;
    const { jvm } = await hostHeap(table, (handle) => {
      if (armed && refused === 0) refused = handle;
      return handle === refused;
    });
    // handles given back, so that the next open takes one from the free list
    const kept = [openStream(jvm, false)!, openStream(jvm, false)!, openStream(jvm, false)!];
    expect(refused).toBe(0);
    for (const s of kept) closeStream(s);
    armed = true;
    const r = openStream(jvm, false);
    expect(r).toBeNull();
    expect(refused).not.toBe(0);
    const next = openStream(jvm, false)!;
    expect(next).not.toBeNull();
    expect(next.handle).not.toBe(refused);
    closeStream(next);
  });
});
