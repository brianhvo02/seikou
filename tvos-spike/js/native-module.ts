// SPDX-License-Identifier: LGPL-3.0-or-later
// The BD-J C module compiled into the app (Sources/NativeLoop.swift), as the NativeModule the TypeScript side uses for
// the WebAssembly one. The app puts `__bdjNative` on the global object: the block's ArrayBuffer (over memory the app
// reserved, handed over without a copy) and the module's functions, which take and give numbers only.
import type { BlockBacking } from '../../packages/bdj/src/jvm/block';
import type { NativeModule } from '../../packages/bdj/src/jvm/native/module';
import { HEAP_HEADER_BYTES, HEAP_MAX, LAYOUT_VERSION } from '../../packages/bdj/src/jvm/native/layout';

/** What the app installs as `__bdjNative`: each function is the C export of the same name, less its `bdj_` prefix. */
interface AppNative {
  /** The block: a fixed length the app opened read-write at launch, never detached. */
  readonly buffer: ArrayBuffer;
  /** The bytes the app reserved from the block's start (the buffer, then memory that faults on access). */
  readonly reserved: number;
  alloc(bytes: number): number;
  layout_version(): number;
  selftest(x: number): number;
  class_record(id: number): number;
  method_record(id: number): number;
  assignable(from: number, to: number): number;
  select(receiver: number, method: number, iface: number): number;
  slot_check(thread: number, at: number, n: number, ref: number, mode: number): number;
  run(thread: number, budget: number): number;
  fmod(x: number, y: number): number;
  fmodf(x: number, y: number): number;
}

/** The app's module, with the backing the heap is made on (store.ts createHeapOn). */
export interface AppModule {
  readonly module: NativeModule;
  /** The block's memory for createHeapOn: the whole buffer from the start, so it never needs to grow. */
  readonly backing: BlockBacking;
  /** The layout version the C was compiled from. */
  readonly version: number;
}

/**
 * The app's C module, or the reason there is none: the app reserved no memory (`__bdjNativeStatus` says why), or the
 * C was compiled from another layout than this script's.
 */
export function appNativeModule(): AppModule | string {
  const g = globalThis as unknown as { __bdjNative?: AppNative; __bdjNativeStatus?: string };
  const n = g.__bdjNative;
  if (n === undefined) return `no native module: ${g.__bdjNativeStatus ?? 'the app installed none'}`;
  const version = n.layout_version() >>> 0;
  if (version !== LAYOUT_VERSION) {
    return `the app's C was compiled from layout version ${version.toString(16)}, this script has ${LAYOUT_VERSION.toString(16)}: rebuild one of them`;
  }
  const buffer = n.buffer;
  if (buffer.byteLength < HEAP_HEADER_BYTES) return `the app's block is ${buffer.byteLength} bytes, shorter than the heap's header`;
  // the header's maximum, read through one view: the buffer never detaches, so it stays good
  const header = new Int32Array(buffer, 0, HEAP_HEADER_BYTES >>> 2);
  const maxAt = HEAP_MAX >>> 2;
  // WebAssembly has no memory object to give here: the driver and the tables read only `memory.buffer`, which is the
  // block's buffer (tables.ts openTables compares it with the heap's), and nothing calls `memory.grow`
  const memory = { buffer, grow: (): number => { throw new RangeError('the app\'s block has a fixed length'); } } as unknown as WebAssembly.Memory;
  const module: NativeModule = {
    memory,
    alloc: (bytes) => (bytes >= 0 && bytes <= header[maxAt]! ? n.alloc(bytes) >>> 0 : 0),
    layoutVersion: () => n.layout_version() >>> 0,
    selftest: (x) => n.selftest(x) >>> 0,
    classRecord: (id) => n.class_record(id) >>> 0,
    methodRecord: (id) => n.method_record(id) >>> 0,
    assignable: (from, to) => n.assignable(from, to) !== 0,
    select: (receiver, method, iface) => n.select(receiver, method, iface ? 1 : 0) >>> 0,
    slotCheck: (thread, at, count, ref, mode) => n.slot_check(thread, at, count, ref, mode) >>> 0,
    run: (thread, budget) => n.run(thread, budget) | 0,
    fmod: (x, y) => n.fmod(x, y),
    fmodf: (x, y) => n.fmodf(x, y),
  };
  // a heap whose maximum fits the buffer is laid out with its size at the maximum and never grows; one that does not
  // fit cannot grow past the buffer, and its allocations fail as a full heap's do
  const backing: BlockBacking = { buffer: () => buffer, grow: (toBytes) => toBytes <= buffer.byteLength };
  return { module, backing, version };
}
