/*
 * Original code for Seikou: loads the BD-J C module (packages/bdj/native/bdj.wasm) over a memory the host makes, the
 * memory the block of Java objects lives in.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { HEAP_HEADER_BYTES, HEAP_MAX, LAYOUT_VERSION } from './layout';

/** The bytes of a WebAssembly page. */
const PAGE_BYTES = 65536;

/**
 * What the C module's exports are, as WebAssembly hands them over: also what a host that compiles the same C code
 * natively gives `nativeModuleFrom`, each function taking and answering numbers as WebAssembly's do.
 */
export interface NativeExports {
  bdj_alloc(bytes: number): number;
  bdj_layout_version(): number;
  bdj_selftest(x: number): number;
  bdj_class_record(id: number): number;
  bdj_assignable(from: number, to: number): number;
  bdj_select(receiver: number, method: number, iface: number): number;
  bdj_method_record(id: number): number;
  bdj_slot_check(thread: number, at: number, n: number, ref: number, mode: number): number;
  bdj_run(thread: number, budget: number): number;
  bdj_native_done(thread: number, slots: number, lo: number, hi: number): number;
  bdj_c_call_count(which: number, answer: number): number;
  bdj_fmod(x: number, y: number): number;
  bdj_fmodf(x: number, y: number): number;
  bdj_collect(rootsAt: number, exactCount: number, maybeCount: number): number;
  bdj_crc32(crc: number, arr: number, off: number, len: number): number;
  bdj_adler32(adler: number, arr: number, off: number, len: number): number;
  bdj_fnv64(arr: number, off: number, len: number): number;
  bdj_inflate_open(handle: number, window: number, nowrap: number): number;
  bdj_inflate(handle: number, inArr: number, inOff: number, inLen: number, outArr: number, outOff: number, outLen: number): number;
  bdj_inflate_reset(handle: number): number;
  bdj_inflate_adler(handle: number): number;
  bdj_inflate_close(handle: number): number;
  bdj_blend(dst: number, dstAt: number, dstStep: number, src: number, srcAt: number, srcStep: number, width: number, height: number, op: number, extraAlphaBits: number, xor: number): number;
  bdj_fill(dst: number, at: number, length: number, op: number, colour: number): number;
  bdj_pixels_direct(dst: number, dstAt: number, src: number, srcAt: number, count: number, shifts: number, flags: number): number;
  bdj_pixels_indexed(dst: number, dstAt: number, src: number, srcAt: number, count: number, table: number, mask: number, flags: number): number;
  bdj_png_row(kind: number, row: number, spos: number, out: number, at: number, colInc: number, count: number, transparent: number): number;
}

/** The exports a module must have. */
const EXPORTS: readonly (keyof NativeExports)[] = ['bdj_alloc', 'bdj_layout_version', 'bdj_selftest', 'bdj_class_record', 'bdj_assignable', 'bdj_select', 'bdj_method_record', 'bdj_slot_check', 'bdj_run', 'bdj_native_done', 'bdj_c_call_count', 'bdj_fmod', 'bdj_fmodf', 'bdj_collect', 'bdj_crc32', 'bdj_adler32', 'bdj_fnv64', 'bdj_inflate_open', 'bdj_inflate', 'bdj_inflate_reset', 'bdj_inflate_adler', 'bdj_inflate_close', 'bdj_blend', 'bdj_fill', 'bdj_pixels_direct', 'bdj_pixels_indexed', 'bdj_png_row'];

/**
 * The plane copy a native host offers (packages/bdj/native/plane.c, bdj_plane_copy over the graphics plane the host
 * mapped): the host, not JavaScript, chooses the plane's memory and its size.
 */
export interface PlaneCopy {
  /** The graphics plane's buffer (graphics-plane.ts's layout) over the memory the copy writes. */
  readonly buffer: ArrayBufferLike;
  /**
   * Rows y0 to y1, columns x0 to x1 (inclusive, inside the plane) of the int[] `src`, rows `stride` apart, copied to the
   * same place in the plane, as GraphicsPlaneWriter.draw copies them, the change in opaque pixels in the result area's
   * RESULT_COUNT: a KERNEL_ code (a refusal having written nothing). Called through kernels.ts planeRowsCopy.
   */
  copy(src: number, stride: number, x0: number, y0: number, x1: number, y1: number): number;
}

/** The C module, instantiated over its memory. */
export interface NativeModule {
  /**
   * The memory the module works on (its buffer), which it imports: the block lives in it from byte 0. A WebAssembly
   * module's is its `WebAssembly.Memory` (WasmNativeModule); a native host's is the block's bytes as one buffer.
   */
  readonly memory: { readonly buffer: ArrayBufferLike };
  /**
   * The allocator's fast path in C over the block in `memory`: the offset of `bytes` (rounded up to 8, at least 8)
   * taken from a size class's free list, zeroed, or from the never-used end of the block, with the start bit and the
   * header's accounting written; 0, with nothing changed, whenever TypeScript's allocator must do it instead (the room
   * would go below 0, the block would have to grow, or a span over 256 bytes might come from the large free list).
   * No class id is written: the caller writes the object's header before anything can run a collection. Answers 0
   * without calling C for what `Block.alloc` refuses: any `bytes` that is not a finite number from 0 to the block's
   * maximum (WebAssembly would wrap it to 32 bits).
   */
  alloc(bytes: number): number;
  /** The layout version the module was built from (`LAYOUT_VERSION` of the layout it was built with). */
  layoutVersion(): number;
  /**
   * A check of the build: a value the C code computes from a table in its static data and an array on its stack, both
   * in the block's NATIVE_AREA (a test compares it with the same computation in TypeScript).
   */
  selftest(x: number): number;
  /**
   * The address the C code computes for the class record of class id `id` (packages/bdj/native/tables.h), through the
   * directory the heap's header points to; 0 when the directory has no place for it. A check that both sides find a
   * record in the same place.
   */
  classRecord(id: number): number;
  /** The address the C code computes for the method record of method id `id`, as `classRecord` does for classes. */
  methodRecord(id: number): number;
  /**
   * Whether the C code takes an object of class id `from` to be an instance of class id `to` (packages/bdj/native/
   * tables.h bdj_is_assignable, what checkcast, instanceof and aastore decide by): a check that it answers as
   * tables.ts recordIsAssignable does.
   */
  assignable(from: number, to: number): boolean;
  /**
   * The method id the C code selects for resolved method id `method` on a receiver of class id `receiver`
   * (packages/bdj/native/tables.h): invokeinterface's selection when `iface` is true, invokevirtual's otherwise; 0 for
   * none. A check that it answers as tables.ts recordSelectInterface and recordSelectVirtual do.
   */
  select(receiver: number, method: number, iface: boolean): number;
  /**
   * A check that the C code's slot accessors (packages/bdj/native/threads.h) and threads-native.ts lay out every kind
   * of value alike, over the values area of the thread whose record is at `thread`: with `mode` 0 the C code first
   * writes `n` ints from slot `at` and then, from slot at + n, a long Long.MIN_VALUE, a long Long.MAX_VALUE, a double
   * -0.0, a double NaN with bits 0x7ff80000deadbeef, a float NaN with bits 0x7fa00001, a float -0.0, the reference
   * `ref` and null (packages/bdj/native/bdj.h says which ints); with any mode it reads them all back through its
   * getters and answers how many differ (with a mode other than 0 a NaN need only be a NaN).
   */
  slotCheck(thread: number, at: number, n: number, ref: number, mode: number): number;
  /**
   * Runs the Java thread whose record is at `thread` (threads-native.ts) in C from its top frame's pc, for at most
   * `budget` instructions (a whole number from 0 to 2^31 - 1), and answers why it stopped: an EXIT_ value of the
   * layout, also in the thread record with its two details (THREAD_EXIT_A, THREAD_EXIT_B), after the top frame's pc
   * and sp and the budget left (THREAD_BUDGET) are stored there. The memory does not grow while it runs, but read
   * every view of it afresh afterwards all the same.
   */
  run(thread: number, budget: number): number;
  /**
   * Ends a native's call that the loop left to TypeScript with the native's marker frame pushed (EXIT_CALL with a
   * marker on top), once the native answered a value, on the thread whose record is at `thread`: the marker popped,
   * `slots` slots of the value (0 for none; 1: `lo` in the low word; 2: `lo` and `hi`, a long's or a double's bits, low
   * word first) written at the caller's sp, and the caller on at its next pc (packages/bdj/native/bdj.h
   * bdj_native_done). Answers 0; anything else when the thread's records are not a marker over a caller with room for
   * the value, having changed nothing.
   */
  nativeDone(thread: number, slots: number, lo: number, hi: number): number;
  /**
   * How many times the loop's C call number `which` (a C_CALL_ value of the layout) has answered `answer` (C_LEAVE,
   * C_DONE or C_BYTECODE) since the module was instantiated (packages/bdj/native/bdj.h bdj_c_call_count), unsigned and
   * wrapping at 2^32; 0 for a number from C_CALL_COUNT up or another answer. Read through kernels.ts cCallCounts.
   */
  cCallCount(which: number, answer: number): number;
  /** The C module's own floating-point remainder of two doubles, which Java's drem is: what `x % y` is in JavaScript. */
  fmod(x: number, y: number): number;
  /**
   * The C module's remainder of two floats (each argument is rounded to a float first), which Java's frem is:
   * `Math.fround(x % y)` of the two floats.
   */
  fmodf(x: number, y: number): number;
  /**
   * The C module's collector (packages/bdj/native/collect.c) over the block in `memory`: marks from the `exactCount`
   * exact roots at `rootsAt`, the `maybeCount` numbers after them that may be references, and the native threads the
   * collection record at HEAP_COLLECTION lists, then frees the rest as collector.ts does; a COLLECT_ result. The
   * Collector writes the record and the roots past the block's top and reads the answers (collector.ts collectNative).
   */
  collect(rootsAt: number, exactCount: number, maybeCount: number): number;
  /**
   * The C module's CRC-32 (zlib's crc32, packages/bdj/native/streams.c) continuing from `crc` over the `len` bytes
   * from index `off` of the byte[] at `arr`, every argument checked by C: KERNEL_OK with the sum in the result area's
   * RESULT_SUM, or a refusal (KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE) having written nothing. Natives call it through
   * kernels.ts kernelCrc32, which counts the calls and reads the sum.
   */
  crc32(crc: number, arr: number, off: number, len: number): number;
  /** The C module's Adler-32 (zlib's adler32) continuing from `adler`, over a byte[]'s range as `crc32`, with its answers. */
  adler32(adler: number, arr: number, off: number, len: number): number;
  /**
   * The C module's FNV-1a 64 over a byte[]'s range, its low word in the result area's RESULT_SUM and its high word in
   * RESULT_COUNT, with `crc32`'s answers: the hash a class file defined at run time is named by (kernels.ts
   * kernelFnv64).
   */
  fnv64(arr: number, off: number, len: number): number;
  /**
   * Opens the C module's inflate stream `handle` (packages/bdj/native/streams.c), raw when `nowrap` is 1,
   * zlib-wrapped when 0. On a WebAssembly module the handle is a slot of the header's STREAM_ARENA (1 to
   * HEAP_STREAM_SLOTS), where C keeps the state, and `window` a byte[] of exactly INFLATE_WINDOW_BYTES, the stream's
   * window; on a native host's the handle runs to STREAMS_MAX - 1 and `window` is 0 (the host gives the memory). A
   * KERNEL_ code. streams.ts openStream calls it.
   */
  inflateOpen(handle: number, window: number, nowrap: number): number;
  /**
   * Inflates on stream `handle` from `inArr[inOff, inOff + inLen)` (inArr 0 only with inLen 0) into
   * `outArr[outOff, outOff + outLen)`: KERNEL_OK with bytes consumed and written, the Adler-32, zlib's code and its
   * message's index in the result area, or a refusal having written nothing. streams.ts streamInflate calls it.
   */
  inflate(handle: number, inArr: number, inOff: number, inLen: number, outArr: number, outOff: number, outLen: number): number;
  /** Starts stream `handle` again (zlib's inflateReset): a KERNEL_ code. */
  inflateReset(handle: number): number;
  /** Stream `handle`'s Adler-32 as Java's Inflater.getAdler answers it, into the result area's RESULT_SUM: a KERNEL_ code. */
  inflateAdler(handle: number): number;
  /** Closes stream `handle` (zlib's inflateEnd, its table word cleared, a native host's memory given back): a KERNEL_ code. */
  inflateClose(handle: number): number;
  /**
   * The C module's drawing (packages/bdj/native/draw.c, libbluray's BDGraphicsBase span drawing): `height` rows, row k
   * writing the `width` elements of the int[] `dst` from `dstAt + k * dstStep` from those of the int[] `src` (which
   * may be `dst`) from `srcAt + k * srcStep`, rows and pixels in the Java loop's order; `op` is BLEND_SRC,
   * BLEND_SRC_OVER or BLEND_XOR, plus BLEND_FLIP_X; `extraAlphaBits` is the composite's extra alpha as a float's bits,
   * `xor` the XOR colour. KERNEL_OK, or a refusal (KERNEL_BAD_ARGUMENT, also for more than one row whose rows overlap
   * in either array; KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE) having written nothing. The drawing intrinsics call it through
   * kernels.ts kernelBlend.
   */
  blend(dst: number, dstAt: number, dstStep: number, src: number, srcAt: number, srcStep: number, width: number, height: number, op: number, extraAlphaBits: number, xor: number): number;
  /**
   * One colour (already composited) along `dst[at, at + length)` of an int[]: set (BLEND_SRC), blended over
   * (BLEND_SRC_OVER) or xored (BLEND_XOR); a KERNEL_ code, as `blend`. Called through kernels.ts kernelFill.
   */
  fill(dst: number, at: number, length: number, op: number, colour: number): number;
  /**
   * The C module's conversion of pixels through a direct colour model (packages/bdj/native/pixels.c): `count` pixels
   * from `srcAt` of `src` (an int[], or a byte[] with PIXELS_BYTES in `flags`, each & 0xff) into the int[] `dst` from
   * `dstAt`, in order; pixel p becomes A << 24 | R << 16 | G << 8 | B, R being (p >>> red) & 255 for red the low byte
   * of `shifts`, G and B from its next two bytes, A from its top byte (255 for PIXELS_NO_ALPHA). KERNEL_OK, or a
   * refusal (KERNEL_BAD_ARGUMENT for another flag or a shift above 24; KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE) having
   * written nothing. The image hooks call it through kernels.ts kernelPixelsDirect.
   */
  pixelsDirect(dst: number, dstAt: number, src: number, srcAt: number, count: number, shifts: number, flags: number): number;
  /**
   * As `pixelsDirect`, pixel p becoming element `p & mask` of the int[] `table` (an IndexColorModel's lookup); also
   * KERNEL_BAD_RANGE for a mask that is negative or not below the table's length. Called through kernels.ts
   * kernelPixelsIndexed.
   */
  pixelsIndexed(dst: number, dstAt: number, src: number, srcAt: number, count: number, table: number, mask: number, flags: number): number;
  /**
   * `count` pixels of a defiltered PNG row (pixels.c): pixel k from the byte[] `row` at `spos + k * step` to element
   * `at + k * colInc` of `out`, by `kind`: PNG_ROW_RGBA (step 4, ARGB into an int[]), PNG_ROW_RGB (step 3, RGB into an
   * int[], opaque unless equal to `transparent`), PNG_ROW_BYTES (step 1, a byte into a byte[]). A KERNEL_ code, as
   * `pixelsDirect`. Called through kernels.ts kernelPngRow.
   */
  pngRow(kind: number, row: number, spos: number, out: number, at: number, colInc: number, count: number, transparent: number): number;
  /**
   * Whether the inflate streams' state and window are the host's memory outside the block (a native host,
   * nativeModuleFrom) rather than the header's stream arena and a byte[] window in the heap (WebAssembly,
   * loadNativeModule): then the heap holds nothing of them.
   */
  readonly hostStreams: boolean;
  /**
   * The copy of Java's back buffer into the graphics plane in C, where a native host owns both memories
   * (nativeModuleFrom given a plane); absent in WebAssembly, where the plane is a buffer the module cannot reach.
   */
  readonly planeCopy?: PlaneCopy;
}

/** The C module as WebAssembly instantiates it, over a `WebAssembly.Memory` it may grow. */
export interface WasmNativeModule extends NativeModule {
  /** The memory the module imports: the block lives in it from byte 0. */
  readonly memory: WebAssembly.Memory;
  /**
   * bdj_plane_copy over a "plane" in the module's own memory at byte `plane` (`planeWidth` x `planeHeight` words): for
   * tests, which compare it with GraphicsPlaneWriter.draw over a Java int[] standing in for the plane. A KERNEL_ code.
   */
  planeCopyAt(plane: number, planeWidth: number, planeHeight: number, src: number, stride: number, x0: number, y0: number, x1: number, y1: number): number;
}

/**
 * Instantiates the C module from its bytes over a new memory of `initialBytes` that may grow to `maxBytes` (each
 * rounded up to 64 KiB pages, and at least the pages that hold the block's header, the module's area included;
 * `maxBytes` is the block's maximum, header and bitmaps included). The memory starts zeroed but for the module's
 * static data, which lies in the header's NATIVE_AREA with its stack. Rejects a module that lacks an export, naming
 * it, and one built from another layout than this code's.
 */
export async function loadNativeModule(bytes: BufferSource, opts: { initialBytes: number; maxBytes: number }): Promise<WasmNativeModule> {
  const memory = memoryFor(opts);
  const { instance } = await WebAssembly.instantiate(bytes, { env: { memory } });
  return wrap(instance, memory);
}

/**
 * loadNativeModule done at once, from a module already compiled (`WebAssembly.Module`): what makes a heap on the
 * module's memory where waiting for a promise is not possible (a Jvm's constructor). Compiling and instantiating at
 * once is allowed for a module this small everywhere the JVM runs.
 */
export function loadNativeModuleSync(compiled: WebAssembly.Module, opts: { initialBytes: number; maxBytes: number }): WasmNativeModule {
  const memory = memoryFor(opts);
  return wrap(new WebAssembly.Instance(compiled, { env: { memory } }), memory);
}

/**
 * The module whose memory the heap's block is in now (its buffer `buffer`), among every module loaded in this process
 * whose memory is still reachable; undefined when the block is on none.
 */
export function moduleOfBuffer(buffer: ArrayBufferLike): NativeModule | undefined {
  for (let i = loaded.length - 1; i >= 0; i--) {
    const m = loaded[i]!.deref();
    if (m === undefined) loaded.splice(i, 1);
    else if (m.memory.buffer === buffer) return m;
  }
  return undefined;
}

/** Every module this process has loaded, kept weakly. */
const loaded: WeakRef<NativeModule>[] = [];

/** A memory for the module: pages for `initialBytes`, growing to `maxBytes`, at least the header's. */
function memoryFor(opts: { initialBytes: number; maxBytes: number }): WebAssembly.Memory {
  const initial = Math.max(Math.ceil(opts.initialBytes / PAGE_BYTES), Math.ceil(HEAP_HEADER_BYTES / PAGE_BYTES));
  const maximum = Math.max(initial, Math.ceil(opts.maxBytes / PAGE_BYTES));
  return new WebAssembly.Memory({ initial, maximum });
}

/** The module's exports as a NativeModule, checked; registered for moduleOfBuffer. */
function wrap(instance: WebAssembly.Instance, memory: WebAssembly.Memory): WasmNativeModule {
  const module = moduleOver(instance.exports as unknown as NativeExports, memory, 'bdj.wasm', false, undefined);
  // a WebAssembly module's own export, which a native host's NativeExports never has (it takes a pointer)
  const planeCopy = instance.exports['bdj_plane_copy'];
  if (typeof planeCopy !== 'function') throw new Error('bdj.wasm has no export bdj_plane_copy: it is not this code\'s module');
  return Object.assign(module, { planeCopyAt: planeCopy as WasmNativeModule['planeCopyAt'] });
}

/**
 * The C module's functions `exports` over the block's bytes `buffer` as a NativeModule, checked as a WebAssembly
 * module's are (every export there, the same layout version) and registered for moduleOfBuffer: for a host that
 * compiles the C code natively and gives the block to JavaScript as one buffer that never detaches nor grows. The heap
 * goes on that buffer with createHeapOn, before any Jvm made with the module. `plane`, when the host maps the graphics
 * plane itself, becomes the module's planeCopy.
 */
export function nativeModuleFrom(exports: NativeExports, buffer: ArrayBufferLike, plane?: PlaneCopy): NativeModule {
  return moduleOver(exports, { buffer }, 'the native module', true, plane);
}

function moduleOver<M extends { readonly buffer: ArrayBufferLike }>(e: NativeExports, memory: M, name: string, hostStreams: boolean, plane: PlaneCopy | undefined): NativeModule & { readonly memory: M } {
  for (const key of EXPORTS) {
    if (typeof e[key] !== 'function') throw new Error(`${name} has no export ${key}: it is not this code's module`);
  }
  const version = e.bdj_layout_version() >>> 0;
  if (version !== LAYOUT_VERSION) {
    throw new Error(`${name} was built from layout version ${version}, but this code has layout version ${LAYOUT_VERSION}: rebuild it (npm run wasm:build:bdj)`);
  }
  const module = {
    memory,
    alloc: (n: number) => (n >= 0 && n <= new Int32Array(memory.buffer, HEAP_MAX, 1)[0]! ? e.bdj_alloc(n) >>> 0 : 0),
    layoutVersion: () => e.bdj_layout_version() >>> 0,
    selftest: (x: number) => e.bdj_selftest(x) >>> 0,
    classRecord: (id: number) => e.bdj_class_record(id) >>> 0,
    methodRecord: (id: number) => e.bdj_method_record(id) >>> 0,
    assignable: (from: number, to: number) => e.bdj_assignable(from, to) !== 0,
    select: (receiver: number, method: number, iface: boolean) => e.bdj_select(receiver, method, iface ? 1 : 0) >>> 0,
    slotCheck: (thread: number, at: number, n: number, ref: number, mode: number) => e.bdj_slot_check(thread, at, n, ref, mode) >>> 0,
    // called once a slice, so without a wrapper of its own
    run: e.bdj_run,
    // called once a native call, so without a wrapper of its own
    nativeDone: e.bdj_native_done,
    cCallCount: (which: number, answer: number) => e.bdj_c_call_count(which, answer) >>> 0,
    fmod: (x: number, y: number) => e.bdj_fmod(x, y),
    fmodf: (x: number, y: number) => e.bdj_fmodf(x, y),
    collect: (rootsAt: number, exactCount: number, maybeCount: number) => e.bdj_collect(rootsAt, exactCount, maybeCount) >>> 0,
    crc32: (crc: number, arr: number, off: number, len: number) => e.bdj_crc32(crc, arr, off, len),
    adler32: (adler: number, arr: number, off: number, len: number) => e.bdj_adler32(adler, arr, off, len),
    fnv64: (arr: number, off: number, len: number) => e.bdj_fnv64(arr, off, len),
    inflateOpen: (handle: number, window: number, nowrap: number) => e.bdj_inflate_open(handle, window, nowrap),
    // called once an Inflater.inflateBytes, so without a wrapper of its own
    inflate: e.bdj_inflate,
    inflateReset: (handle: number) => e.bdj_inflate_reset(handle),
    inflateAdler: (handle: number) => e.bdj_inflate_adler(handle),
    inflateClose: (handle: number) => e.bdj_inflate_close(handle),
    // called once a drawn span or image, so without wrappers of their own
    blend: e.bdj_blend,
    fill: e.bdj_fill,
    // called once a run of pixels or a PNG row
    pixelsDirect: e.bdj_pixels_direct,
    pixelsIndexed: e.bdj_pixels_indexed,
    pngRow: e.bdj_png_row,
    hostStreams,
    ...(plane !== undefined ? { planeCopy: plane } : {}),
  };
  loaded.push(new WeakRef(module));
  return module;
}
