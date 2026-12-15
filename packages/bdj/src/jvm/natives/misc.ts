/*
 * Original code for Seikou: sun.misc natives of the BD-J virtual machine (VM, Signal, Version, Perf,
 * URLClassPath).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { Invoke } from '../interpreter';
import type { NativeResult } from '../interpreter';
import type { Jvm } from '../jvm';
import type { JThread } from '../threads';
import { frameCount, frameMethod } from '../native/frames';
import { bytes } from '../object';
import type { JArray, JObject } from '../values';
import type { NativeTable } from './index';
import { method, none } from './util';

/**
 * ByteBuffer.allocate(n), for sun.misc.Perf's counters; a long counter is direct, as HotSpot's are, since PerfCounter
 * views it with asLongBuffer. `fill`'s bytes are read in the continuation, after ByteBuffer.allocate has run: a view
 * taken before it would be stale once the block grew.
 */
function allocateBuffer(jvm: Jvm, t: JThread, n: number, fill?: JArray): NativeResult {
  const bb = jvm.bootClass('java/nio/ByteBuffer');
  return jvm.withInit(t, bb, () =>
    new Invoke(method(bb, fill ? 'allocate(I)Ljava/nio/ByteBuffer;' : 'allocateDirect(I)Ljava/nio/ByteBuffer;'), [n], (buf) => {
      if (fill) {
        const hb = jvm.getField(buf as JObject, 'hb', '[B') as JArray;
        bytes(hb).set(bytes(fill).subarray(0, n));
      }
      return buf;
    }),
  );
}

/**
 * Registers the sun.misc natives: VM.latestUserDefinedLoader0 (the innermost frame's non-boot loader), signals that
 * are never delivered, empty version strings, Perf counters as plain buffers that nothing reads, and URLClassPath's
 * lookup cache, which is always absent.
 */
export function registerMiscNatives(table: NativeTable): void {
  table.register({
    'sun/misc/VM.initialize()V': none,
    'sun/misc/VM.latestUserDefinedLoader0()Ljava/lang/ClassLoader;': (ctx) => {
      const t = ctx.thread;
      for (let i = frameCount(t) - 1; i >= 0; i--) {
        const loader = frameMethod(t, i).cls.loader;
        if (loader) return loader;
      }
      return null;
    },
    'sun/misc/Signal.findSignal(Ljava/lang/String;)I': () => -1,
    'sun/misc/Signal.handle0(IJ)J': () => 0n,
    'sun/misc/Signal.raise0(I)V': none,
    'sun/misc/NativeSignalHandler.handle0(IJ)V': none,
    'sun/misc/Version.getJvmSpecialVersion()Ljava/lang/String;': (ctx) => ctx.jvm.heap.newString(''),
    'sun/misc/Version.getJdkSpecialVersion()Ljava/lang/String;': (ctx) => ctx.jvm.heap.newString(''),
    'sun/misc/Version.getJvmVersionInfo()Z': () => 0,
    'sun/misc/Version.getJdkVersionInfo()V': none,
    'sun/misc/Perf.registerNatives()V': none,
    'sun/misc/Perf.attach(Ljava/lang/String;II)Ljava/nio/ByteBuffer;': (ctx) =>
      ctx.jvm.throwNew('java/lang/IllegalArgumentException', 'no instrumentation buffer to attach to'),
    'sun/misc/Perf.detach(Ljava/nio/ByteBuffer;)V': none,
    'sun/misc/Perf.createLong(Ljava/lang/String;IIJ)Ljava/nio/ByteBuffer;': (ctx) => allocateBuffer(ctx.jvm, ctx.thread, 8),
    'sun/misc/Perf.createByteArray(Ljava/lang/String;II[BI)Ljava/nio/ByteBuffer;': (ctx, _self, _name, _v, _u, value, max) =>
      allocateBuffer(ctx.jvm, ctx.thread, max as number, value as JArray),
    'sun/misc/Perf.highResCounter()J': (ctx) => BigInt(Math.round(ctx.jvm.opts.nowMs() * 1e6)),
    'sun/misc/Perf.highResFrequency()J': () => 1_000_000_000n,
    'sun/misc/URLClassPath.getLookupCacheURLs(Ljava/lang/ClassLoader;)[Ljava/net/URL;': () => null,
    'sun/misc/URLClassPath.getLookupCacheForClassLoader(Ljava/lang/ClassLoader;Ljava/lang/String;)[I': () => null,
    'sun/misc/URLClassPath.knownToNotExist0(Ljava/lang/ClassLoader;Ljava/lang/String;)Z': () => 0,

  });
}
