// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The BD-J C module compiled into the benchmark's native host (main.swift), as the NativeModule the JVM uses for the
 * WebAssembly one. The host puts `__bdjNative` on the global object: `open`, which opens the block's bytes at the start
 * of the host's reservation and answers them as one ArrayBuffer over that memory (no copy), and the module's functions
 * (JSObjectMakeFunctionWithCallback), which take and give numbers only. The collector stays TypeScript's: it works on
 * the same bytes through the ArrayBuffer.
 */
import type { BlockBacking } from '@seikou/bdj/jvm/block';
import type { NativeModule } from '@seikou/bdj/jvm/native/module';
import { HEAP_MAX, LAYOUT_VERSION } from '@seikou/bdj/jvm/native/layout';
import { configuredHeapSizes, createHeapOn, heapBlockSizes } from '@seikou/bdj/jvm/store';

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
 * The host's C module, with the process's heap made on its block at the configured sizes (store.ts createHeapOn):
 * call once, before the first Jvm, and give the module to every Jvm as `JvmOptions.native`.
 */
export function hostModule(n: HostNative): NativeModule {
  const version = n.layout_version() >>> 0;
  if (version !== LAYOUT_VERSION) {
    throw new Error(`the host's C was compiled from layout version ${version.toString(16)}, this script has ${LAYOUT_VERSION.toString(16)}: rebuild the host`);
  }
  const { maxBytes } = heapBlockSizes(configuredHeapSizes());
  const buffer = n.open(maxBytes);
  // the block is laid out at its maximum from the start (Block takes the backing's length, capped at the maximum), so
  // it never asks to grow
  const backing: BlockBacking = { buffer: () => buffer, grow: (toBytes) => toBytes <= buffer.byteLength };
  createHeapOn(configuredHeapSizes(), backing);
  const header = new Int32Array(buffer, 0, (HEAP_MAX >>> 2) + 1);
  // NativeModule.memory is a WebAssembly.Memory; the JVM reads only its `buffer` (tables.ts openTables compares it with
  // the heap's) and the host never grows
  const memory = { buffer, grow: (): number => { throw new RangeError("the host's block has a fixed length"); } } as unknown as WebAssembly.Memory;
  return {
    memory,
    alloc: (bytes) => (bytes >= 0 && bytes <= header[HEAP_MAX >>> 2]! ? n.alloc(bytes) >>> 0 : 0),
    layoutVersion: () => n.layout_version() >>> 0,
    selftest: (x) => n.selftest(x) >>> 0,
    classRecord: (id) => n.class_record(id) >>> 0,
    methodRecord: (id) => n.method_record(id) >>> 0,
    assignable: (from, to) => n.assignable(from, to) !== 0,
    select: (receiver, method, iface) => n.select(receiver, method, iface ? 1 : 0) >>> 0,
    slotCheck: (thread, at, count, ref, mode) => n.slot_check(thread, at, count, ref, mode) >>> 0,
    run: n.run,
    fmod: n.fmod,
    fmodf: n.fmodf,
  };
}
