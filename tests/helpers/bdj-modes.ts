/*
 * Original code for Seikou: a BD-J virtual machine in one of the three ways its natives can run, for tests that
 * compare them (Node only), and running Java code on one of its threads from a test:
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
import { Invoke, ThrowResult, andThen, type NativeResult } from '@seikou/bdj/jvm/interpreter';
import { externalName, retrying, type JClass } from '@seikou/bdj/jvm/loader';
import { classOf } from '@seikou/bdj/jvm/object';
import type { JThread } from '@seikou/bdj/jvm/threads';
import { JavaThrowable, type JObject, type JValue } from '@seikou/bdj/jvm/values';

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

/**
 * Runs `start` on a new Java thread of a booted `jvm` (as its `main` thread) until the thread ends, and answers what
 * it came to: `ok <value>` for a value `start` ended with, the Java exception's class name (`java.lang.LinkageError`)
 * for one thrown out of it, or `fatal: <message>` when the JVM itself failed (a JS error out of the scheduler).
 */
export async function runOnThread(jvm: Jvm, start: (t: JThread) => NativeResult): Promise<string> {
  let result = 'unfinished';
  const t = jvm.threads.spawnWith(jvm.mainThread, (t) =>
    andThen(
      javaErrors(() => start(t)),
      (v) => {
        result = `ok ${typeof v === 'bigint' ? `${v}n` : String(v)}`;
        return undefined;
      },
      (e) => {
        result = externalName(classOf(e).name);
        return undefined;
      },
    ),
  );
  try {
    const ended = new AbortController();
    t.onTerminate = () => ended.abort();
    let outcome = t.state === 'terminated' ? 'idle' : await jvm.threads.run(ended.signal);
    while (outcome === 'idle' && t.state !== 'terminated' && jvm.threads.timersPending) {
      await jvm.threads.nextTimer();
      outcome = await jvm.threads.run(ended.signal);
    }
    t.onTerminate = null;
  } catch (e) {
    return `fatal: ${(e as Error).message}`;
  }
  return result;
}

/** `fn`'s result, a Java exception it throws as the loader's errors are thrown (JavaThrowable) turned into a ThrowResult, retried after each class load it waits for. */
export function javaErrors(fn: () => NativeResult): NativeResult {
  return retrying(() => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof JavaThrowable) return new ThrowResult(e.obj);
      throw e;
    }
  });
}

/** A new `java.security.SecureClassLoader` whose parent is `parent` (null: the bootstrap loader), then `k` with it. */
export function newClassLoader(jvm: Jvm, parent: JObject | null, k: (loader: JObject) => NativeResult): NativeResult {
  const c = jvm.bootClass('java/security/SecureClassLoader');
  const loader = jvm.heap.newObject(c);
  return new Invoke(c.methods.get('<init>(Ljava/lang/ClassLoader;)V')!, [loader, parent], () => k(loader));
}

/** The value a parameter of descriptor `desc` takes when nothing is passed: 0, 0n, false or null. */
function defaultOf(desc: string): JValue {
  return desc === 'J' ? 0n : desc.startsWith('L') || desc.startsWith('[') ? null : 0;
}

/**
 * Calls static method `name` (the first of that name) of class `cls`, initialising the class first, with every
 * argument its descriptor's default (0, false, null), as the verifier corpus's oracle calls a case's method.
 */
export function callWithDefaults(jvm: Jvm, t: JThread, cls: JClass, name: string): NativeResult {
  const m = [...cls.methods.values()].find((x) => x.name === name && x.isStatic);
  if (m === undefined) throw new Error(`no static ${name} in ${cls.name}`);
  return jvm.withInit(t, cls, () => new Invoke(m, m.argTypes.map(defaultOf), (v) => v));
}

/**
 * One case of the verifier corpus (tests/bdj/verify/), run as its oracle runs it on HotSpot: the case's class files
 * (`files`, the case's own first) defined in a new class loader whose parent is the bootstrap loader, the case's own
 * class last, then its static method `method` called with default arguments. Answers what runOnThread answers.
 */
export function runCorpusCase(jvm: Jvm, files: readonly Uint8Array[], method: string): Promise<string> {
  const named = files.map((b) => [jvm.loader.className(b), b] as const);
  const order = [...named.slice(1), named[0]!];
  return runOnThread(jvm, (t) =>
    newClassLoader(jvm, null, (loader) => {
      const defineFrom = (i: number): NativeResult =>
        i === order.length
          ? callWithDefaults(jvm, t, jvm.loader.findLoaded(loader, order[i - 1]![0])!, method)
          : andThen(
              javaErrors(() => {
                jvm.loader.define(order[i]![0], order[i]![1], loader, null);
                return undefined;
              }),
              () => defineFrom(i + 1),
            );
      return defineFrom(0);
    }),
  );
}
