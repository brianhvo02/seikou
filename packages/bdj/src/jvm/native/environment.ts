/*
 * Original code for Seikou: loading the C module with the heap on its memory: for a worker given the module's bytes,
 * and for a test process whose environment asks for it (BDJ_NATIVE=1, read in jvm.ts), compiled once from
 * packages/bdj/native/bdj.wasm.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { memoryBacking } from '../block';
import { configuredHeapSizes, createHeapOn, heapBlockSizes, heapBuffer, type HeapSizes } from '../store';
import { loadNativeModule, loadNativeModuleSync, moduleOfBuffer, type NativeModule } from './module';

/**
 * Loads the C module from `bytes` with a memory made for a heap of `sizes`, and makes the process's heap on that
 * memory (store.ts createHeapOn: throws while a JVM is not disposed); a Jvm made with the module
 * (JvmOptions.native) and `sizes` then runs on it.
 */
export async function moduleForHeap(bytes: BufferSource, sizes: HeapSizes): Promise<NativeModule> {
  const module = await loadNativeModule(bytes, heapBlockSizes(sizes));
  createHeapOn(sizes, memoryBacking(module.memory));
  return module;
}

/** The C module compiled once for the process (the environment's mode). */
let compiledModule: WebAssembly.Module | null = null;

/** The module's path from this file, not a literal a bundler would take for an asset. */
const MODULE_PATH = ['..', '..', '..', 'native', 'bdj.wasm'].join('/');

/**
 * The module the environment's mode runs a JVM on: the one whose memory the heap is in already, or else a new one,
 * the heap made again on its memory at the sizes configured (which throws while a JVM made otherwise is alive).
 */
export function environmentModule(): NativeModule {
  const buffer = heapBuffer();
  const current = buffer === null ? undefined : moduleOfBuffer(buffer);
  if (current !== undefined) return current;
  if (compiledModule === null) {
    const proc = (globalThis as { process?: { getBuiltinModule?: (name: string) => unknown } }).process;
    const fs = proc?.getBuiltinModule?.('node:fs') as { readFileSync(path: URL): Uint8Array<ArrayBuffer> } | undefined;
    if (fs === undefined) throw new Error('BDJ_NATIVE=1 needs Node, which reads packages/bdj/native/bdj.wasm');
    compiledModule = new WebAssembly.Module(fs.readFileSync(new URL(MODULE_PATH, import.meta.url)));
  }
  const sizes = configuredHeapSizes();
  const module = loadNativeModuleSync(compiledModule, heapBlockSizes(sizes));
  createHeapOn(sizes, memoryBacking(module.memory));
  return module;
}

/**
 * The C module whose memory the process's heap is on now (a native host's, a worker's, the environment's mode's), or
 * undefined when the heap is on none: what the BD-J worker's host asks for the plane copy (kernels.ts planeRowsCopy).
 */
export function heapModule(): NativeModule | undefined {
  const buffer = heapBuffer();
  return buffer === null ? undefined : moduleOfBuffer(buffer);
}
