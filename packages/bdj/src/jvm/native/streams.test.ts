/*
 * Original code for Seikou: tests of the inflate streams' handles (streams.ts) over a stand-in for a native host's
 * module, whose streams live in a table of the host's that outlives every heap: what a heap made again does to the
 * handles still open, and where a handle C refused to open goes; and the inflaters' table the C loop finds an
 * Inflater's stream in.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { Jvm } from '../jvm';
import { memoryBacking } from '../block';
import { U32, createHeapOn, heapBlockSizes, resetHeap } from '../store';
import { INFLATERS, INFLATER_ENTRIES, INFLATER_ENTRY_BYTES, INFLATER_STREAM, KERNEL_BAD_STREAM, KERNEL_OK } from './layout';
import { loadNativeModule, type NativeModule } from './module';
import { closeStream, closeStreamsOf, inflaterStream, inflaterStreamCount, openInflaterStream, openStream, openStreamCount, streamReset, type NativeStream } from './streams';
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

describe('the inflaters\' table', () => {
  /** The entries in use, read from the block. */
  const used = (): number => {
    let n = 0;
    for (let i = 0; i < INFLATER_ENTRIES; i++) if (U32[(INFLATERS + i * INFLATER_ENTRY_BYTES + INFLATER_STREAM) >>> 2] !== 0) n++;
    return n;
  };

  it('finds every open Inflater by its handle and JVM through runs of colliding keys, as entries come and go in any order', async () => {
    const { jvm } = await hostHeap(new Set());
    // handles alike but for the high word (the hash spreads them) and handles alike but for the JVM (they share an entry's
    // start); a seeded order of closes
    let seed = 0x1f2e3d;
    const r = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const keys: [bigint, number][] = [];
    for (let k = 1; k <= 300; k++) keys.push([(BigInt(k % 7) << 32n) | BigInt(k << 1), 100 + (k % 3)]);
    const open = new Map<number, NativeStream>();
    for (let k = 0; k < keys.length; k++) open.set(k, openInflaterStream(jvm, keys[k]![0], false, keys[k]![1], 8 * (k + 1))!);
    expect([...open.values()]).not.toContain(null);
    expect(used()).toBe(keys.length);
    expect(inflaterStreamCount(jvm.owner)).toBe(keys.length);
    const check = (): void => {
      for (let k = 0; k < keys.length; k++) expect(inflaterStream(keys[k]![0], keys[k]![1]), `key ${k}`).toBe(open.get(k) ?? null);
      // another JVM's class id names none of them
      expect(inflaterStream(keys[0]![0], 99)).toBeNull();
    };
    check();
    while (open.size > 150) {
      const k = [...open.keys()][r(open.size)]!;
      closeStream(open.get(k)!);
      open.delete(k);
    }
    check();
    expect(used()).toBe(150);
    // the JVM's disposal takes the rest out
    closeStreamsOf(jvm.owner);
    open.clear();
    check();
    expect(used()).toBe(0);
  });

  it('three quarters full, an Inflater\'s stream is closed again and none is entered', async () => {
    const table = new Set<number>();
    const { jvm } = await hostHeap(table);
    const n = (INFLATER_ENTRIES >>> 2) * 3;
    for (let k = 1; k <= n; k++) expect(openInflaterStream(jvm, BigInt(k << 1), true, 7, 8 * k), `key ${k}`).not.toBeNull();
    expect(openInflaterStream(jvm, BigInt((n + 1) << 1), true, 7, 8)).toBeNull();
    expect(table.size).toBe(n);
    expect(openStreamCount()).toBe(n);
    closeStreamsOf(jvm.owner);
    expect([used(), table.size]).toEqual([0, 0]);
  });
});
