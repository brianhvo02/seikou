/*
 * Original code for Seikou: loads the BD-J C module (packages/bdj/native/bdj.wasm) over a memory the host makes, the
 * memory the block of Java objects lives in.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { HEAP_MAX, LAYOUT_VERSION } from './layout';

/** The bytes of a WebAssembly page. */
const PAGE_BYTES = 65536;

/** What the C module's exports are, as WebAssembly hands them over. */
interface Exports {
  bdj_alloc(bytes: number): number;
  bdj_layout_version(): number;
}

/** The C module, instantiated over its memory. */
export interface NativeModule {
  /** The memory the module works on, which it imports: the block lives in it from byte 0. */
  readonly memory: WebAssembly.Memory;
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
}

/**
 * Instantiates the C module from its bytes over a new memory of `initialBytes` that may grow to `maxBytes` (each
 * rounded up to 64 KiB pages; `maxBytes` is the block's maximum, header and bitmaps included). The memory starts
 * zeroed and the module puts nothing in it. Rejects a module built from another layout than this code's.
 */
export async function loadNativeModule(bytes: BufferSource, opts: { initialBytes: number; maxBytes: number }): Promise<NativeModule> {
  const initial = Math.ceil(opts.initialBytes / PAGE_BYTES);
  const maximum = Math.max(initial, Math.ceil(opts.maxBytes / PAGE_BYTES));
  const memory = new WebAssembly.Memory({ initial, maximum });
  const { instance } = await WebAssembly.instantiate(bytes, { env: { memory } });
  const e = instance.exports as unknown as Exports;
  const version = e.bdj_layout_version();
  if (version !== LAYOUT_VERSION) {
    throw new Error(`bdj.wasm was built from layout version ${version}, but this code has layout version ${LAYOUT_VERSION}: rebuild it (npm run wasm:build:bdj)`);
  }
  return {
    memory,
    alloc: (n) => (n >= 0 && n <= new Int32Array(memory.buffer, HEAP_MAX, 1)[0]! ? e.bdj_alloc(n) >>> 0 : 0),
    layoutVersion: () => e.bdj_layout_version(),
  };
}
