/*
 * Original code for Seikou: a BD-J virtual machine in one of the three ways its natives can run, for tests that
 * compare them (Node only):
 *   typescript  no C module (JvmOptions.native null): the TypeScript interpreter and every native's TypeScript body;
 *   loop        on the C module: the C instruction loop runs Java, and the natives call the module's kernels;
 *   module      on the C module, the TypeScript interpreter running Java (JvmOptions.typescriptThreads), the natives
 *               still calling the module's kernels.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { memoryBacking } from '@seikou/bdj/jvm/block';
import { Jvm, type JvmOptions } from '@seikou/bdj/jvm/jvm';
import { loadNativeModuleSync } from '@seikou/bdj/jvm/native/module';
import { configuredHeapSizes, createHeapOn, heapBlockSizes, resetHeap } from '@seikou/bdj/jvm/store';
import { readNativeModule } from './bdj-native';

/** How a JVM's natives run: see the file's head. */
export type KernelMode = 'typescript' | 'loop' | 'module';

/** The committed module, compiled once for the process. */
let compiled: WebAssembly.Module | null = null;

/**
 * A new Jvm in `mode` over a heap made afresh: the process's heap is discarded (resetHeap, which throws while another
 * JVM is alive) and, for 'loop' and 'module', made again on a new instance of the committed bdj.wasm at
 * `opts.heapBytes` (the configured sizes by default), as native-fuzz.test.ts makes its heaps. Dispose the Jvm before
 * asking for another.
 */
export function jvmInMode(mode: KernelMode, opts: Omit<JvmOptions, 'native' | 'typescriptThreads'>): Jvm {
  resetHeap(opts.heapBytes);
  if (mode === 'typescript') return new Jvm({ ...opts, native: null });
  compiled ??= new WebAssembly.Module(readNativeModule());
  const sizes = configuredHeapSizes();
  const native = loadNativeModuleSync(compiled, heapBlockSizes(sizes));
  createHeapOn(sizes, memoryBacking(native.memory));
  return new Jvm({ ...opts, native, typescriptThreads: mode === 'module' });
}
