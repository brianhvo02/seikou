// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The BD-J C module compiled into the benchmark's native host (main.swift), as the NativeModule the JVM uses for the
 * WebAssembly one. The host puts `__bdjNative` on the global object: `open`, which opens the block's bytes at the start
 * of the host's reservation and answers them as one ArrayBuffer over that memory (no copy), and the module's functions
 * (JSObjectMakeFunctionWithCallback), which take and give numbers only, the C collector (`collect`) among them; and
 * `plane_open` and `plane_copy`, the graphics plane the host maps and the C copy of Java's back buffer into it.
 */
import type { BlockBacking } from '@seikou/bdj/jvm/block';
import { PLANE_LAYOUT, initGraphicsPlane } from '@seikou/bdj/graphics-plane';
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
  native_done(thread: number, slots: number, lo: number, hi: number): number;
  /** bdj_c_call_count: how many times a C call number has given an answer (loop.c's counters). */
  c_call_count(which: number, answer: number): number;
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
  /** The C collector (bdj_collect), which collector.ts calls with the record and roots it wrote past the block's top. */
  collect(rootsAt: number, exactCount: number, maybeCount: number): number;
  /** bdj_crc32: CRC-32 over a byte[]'s range, the sum in the result area; a KERNEL_ code. */
  crc32(crc: number, arr: number, off: number, len: number): number;
  /** bdj_adler32: Adler-32 over a byte[]'s range, as crc32. */
  adler32(adler: number, arr: number, off: number, len: number): number;
  /** bdj_fnv64: FNV-1a 64 over a byte[]'s range, its words in the result area, as crc32. */
  fnv64(arr: number, off: number, len: number): number;
  /** bdj_inflate_open: opens an inflate stream, its state and window from the host's memory (`window` 0); a KERNEL_ code. */
  inflate_open(handle: number, window: number, nowrap: number): number;
  /** bdj_inflate: inflates between two byte[] ranges, the answers in the result area; a KERNEL_ code. */
  inflate(handle: number, inArr: number, inOff: number, inLen: number, outArr: number, outOff: number, outLen: number): number;
  /** bdj_inflate_reset: starts a stream again; a KERNEL_ code. */
  inflate_reset(handle: number): number;
  /** bdj_inflate_adler: a stream's Adler-32 as Java's Inflater.getAdler answers it, in the result area; a KERNEL_ code. */
  inflate_adler(handle: number): number;
  /** bdj_inflate_close: closes a stream, its memory given back to the host; a KERNEL_ code. */
  inflate_close(handle: number): number;
  /** bdj_blend: rows of an int[] drawn into an int[] (draw.c); a KERNEL_ code. */
  blend(dst: number, dstAt: number, dstStep: number, src: number, srcAt: number, srcStep: number, width: number, height: number, op: number, extraAlphaBits: number, xor: number): number;
  /** bdj_fill: one colour along an int[]'s range; a KERNEL_ code. */
  fill(dst: number, at: number, length: number, op: number, colour: number): number;
  /** bdj_pixels_direct: pixels through a direct colour model's shifts into an int[] (pixels.c); a KERNEL_ code. */
  pixels_direct(dst: number, dstAt: number, src: number, srcAt: number, count: number, shifts: number, flags: number): number;
  /** bdj_pixels_indexed: pixels through a table into an int[] (pixels.c); a KERNEL_ code. */
  pixels_indexed(dst: number, dstAt: number, src: number, srcAt: number, count: number, table: number, mask: number, flags: number): number;
  /** bdj_png_row: a PNG row's samples into pixels (pixels.c); a KERNEL_ code. */
  png_row(kind: number, row: number, spos: number, out: number, at: number, colInc: number, count: number, transparent: number): number;
  /**
   * Maps the graphics plane (a header of `headerBytes`, then `width` × `height` pixels) once, zeroed, and answers it as
   * an ArrayBuffer over that memory; the same layout again answers the same buffer, another throws.
   */
  plane_open(headerBytes: number, width: number, height: number): ArrayBuffer;
  /** bdj_plane_copy into the plane plane_open mapped, at the size the host recorded; a KERNEL_ code. */
  plane_copy(src: number, stride: number, x0: number, y0: number, x1: number, y1: number): number;
}

/** The host's `__bdjNative`, when this runs in the native host. */
export function hostNative(): HostNative | undefined {
  return (globalThis as unknown as { __bdjNative?: HostNative }).__bdjNative;
}

/** The plane buffers hostPlane has initialised. */
const initialised = new WeakSet<ArrayBuffer>();

/**
 * The graphics plane the host maps (plane_open at graphics-plane.ts's PLANE_LAYOUT), its header's defaults written
 * the first time (initGraphicsPlane): the buffer the Player's plane reader and the BD-J worker's writer must share for
 * the module's copy to be taken (kernels.ts planeRowsCopy compares the buffers).
 */
export function hostPlane(n: HostNative): ArrayBuffer {
  const buffer = n.plane_open(PLANE_LAYOUT.headerBytes, PLANE_LAYOUT.width, PLANE_LAYOUT.height);
  if (!initialised.has(buffer)) {
    initGraphicsPlane(buffer);
    initialised.add(buffer);
  }
  return buffer;
}

/**
 * The host's plane made new for a BD-J session, as createGraphicsPlane makes one for each session in a browser: the
 * same mapping (there is one), its header and pixels zeroed and its header's defaults written again
 * (initGraphicsPlane), so that no session starts from the plane or the dirty rectangle another left.
 */
export function sessionPlane(n: HostNative): ArrayBuffer {
  const buffer = hostPlane(n);
  new Uint8Array(buffer).fill(0);
  initGraphicsPlane(buffer);
  return buffer;
}

/**
 * The host's C module, with the process's heap made on its block at `sizes` (store.ts createHeapOn; the configured
 * sizes by default, which a Jvm must then ask for too, or it discards the heap). The module is registered before the
 * heap is made, so the heap has the C collector's reserve past its top and is collected in C, as in native mode:
 * call once, before the first Jvm, and give the module to every Jvm as `JvmOptions.native`. The host's memory is fresh
 * from mmap, so zero; a second heap on it would need it zeroed again (createHeapOn clears nothing). The module offers
 * the plane copy over the host's plane (hostPlane).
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
      bdj_native_done: n.native_done,
      bdj_c_call_count: n.c_call_count,
      bdj_fmod: n.fmod,
      bdj_fmodf: n.fmodf,
      bdj_collect: n.collect,
      bdj_crc32: n.crc32,
      bdj_adler32: n.adler32,
      bdj_fnv64: n.fnv64,
      bdj_inflate_open: n.inflate_open,
      bdj_inflate: n.inflate,
      bdj_inflate_reset: n.inflate_reset,
      bdj_inflate_adler: n.inflate_adler,
      bdj_inflate_close: n.inflate_close,
      bdj_blend: n.blend,
      bdj_fill: n.fill,
      bdj_pixels_direct: n.pixels_direct,
      bdj_pixels_indexed: n.pixels_indexed,
      bdj_png_row: n.png_row,
    },
    buffer,
    { buffer: hostPlane(n), copy: n.plane_copy },
  );
  // the block is laid out at its maximum from the start (Block takes the backing's length, capped at the maximum), so
  // it never asks to grow
  const backing: BlockBacking = { buffer: () => buffer, grow: (toBytes) => toBytes <= buffer.byteLength };
  if (createHeapOn(sizes, backing).collectorReserve === 0) throw new Error('the heap on the host block has no collector reserve: the C collector cannot run');
  return module;
}
