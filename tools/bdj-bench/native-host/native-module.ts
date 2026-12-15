// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The BD-J C module compiled into the benchmark's native host (main.swift), as the NativeModule the JVM uses for the
 * WebAssembly one. The host puts `__bdjNative` on the global object: `open`, which opens the block's bytes at the start
 * of the host's reservation and answers them as one ArrayBuffer over that memory (no copy), and the module's functions
 * (JSObjectMakeFunctionWithCallback), which take and give numbers only. The collector stays TypeScript's: it works on
 * the same bytes through the ArrayBuffer.
 */
import type { BlockBacking } from '@seikou/bdj/jvm/block';
import { nativeModuleFrom, type NativeModule } from '@seikou/bdj/jvm/native/module';
import { configuredHeapSizes, createHeapOn, heapBlockSizes, type HeapSizes } from '@seikou/bdj/jvm/store';

/** What the host installs as `__bdjNative`: each function is the C export of the same name less its `bdj_` prefix. */
export interface HostNative {
  /**
   * Opens the first `bytes` of the reservation read-write (once; the same length again answers the same buffer) and
   * answers them as an ArrayBuffer of that length, which never detaches.
   */
  open(bytes: number): ArrayBuffer;
  /** The bytes the host reserved from the block's start (the block, then memory that faults on access). */
  readonly reserved: number;
  alloc(bytes: number): number;
  layout_version(): number;
  selftest(x: number): number;
  class_record(id: number): number;
  method_record(id: number): number;
  assignable(from: number, to: number): number;
  select(receiver: number, method: number, iface: number): number;
  slot_check(thread: number, at: number, n: number, ref: number, mode: number): number;
  /** bdj_run through host.c's counters (host_run). */
  run(thread: number, budget: number): number;
  fmod(x: number, y: number): number;
  fmodf(x: number, y: number): number;
  /** Zeroes host.c's counters and turns them on. */
  stats_start(): void;
  /** Turns the counters off and answers them (host.h host_stats_read's values, in its order). */
  stats_read(): number[];
  /** The counters' values as stats_read answers them, leaving them on. */
  stats_peek(): number[];
  /** Charges the time from now to `kind` (host.h host_mark, a HOST_MARK_ value or an exit kind); answers the kind before. */
  mark(kind: number): number;
  /** The exits by kind and key, four values each: kind, key, exits, nanoseconds (host.h host_keys_read). */
  keys_read(): number[];
  /** What one reading of the counters' clock costs, in nanoseconds. */
  timer_cost_ns(): number;
  /**
   * The place for the collector in C, when there is one: JavaScript's collector runs over the block for now, and the
   * host installs no such function.
   */
  collect?: (...args: number[]) => number;
}

/** The host's `__bdjNative`, when this runs in the native host. */
export function hostNative(): HostNative | undefined {
  return (globalThis as unknown as { __bdjNative?: HostNative }).__bdjNative;
}

/**
 * The host's C module, with the process's heap made on its block at `sizes` (store.ts createHeapOn; the configured
 * sizes by default, which a Jvm must then ask for too, or it discards the heap):
 * call once, before the first Jvm, and give the module to every Jvm as `JvmOptions.native`. The host's memory is fresh
 * from mmap, so zero; a second heap on it would need it zeroed again (createHeapOn clears nothing).
 */
export function hostModule(n: HostNative, sizes: HeapSizes = configuredHeapSizes()): NativeModule {
  const { maxBytes } = heapBlockSizes(sizes);
  const buffer = n.open(maxBytes);
  const module = nativeModuleFrom(
    {
      bdj_alloc: n.alloc,
      bdj_layout_version: n.layout_version,
      bdj_selftest: n.selftest,
      bdj_class_record: n.class_record,
      bdj_assignable: n.assignable,
      bdj_select: n.select,
      bdj_method_record: n.method_record,
      bdj_slot_check: n.slot_check,
      bdj_run: n.run,
      bdj_fmod: n.fmod,
      bdj_fmodf: n.fmodf,
    },
    buffer,
  );
  // the block is laid out at its maximum from the start (Block takes the backing's length, capped at the maximum), so
  // it never asks to grow
  const backing: BlockBacking = { buffer: () => buffer, grow: (toBytes) => toBytes <= buffer.byteLength };
  createHeapOn(sizes, backing);
  return module;
}
