/*
 * Original code for Seikou: the BD-J C module's bytes for tests, read from the repository (Node only), and the block's
 * ranges a test compares with the class path's stream left out.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import { STREAM_ARENA, STREAM_SLOT_BYTES } from '@seikou/bdj/jvm/native/layout';
import { jarStream } from '@seikou/bdj/jvm/native/streams';

/** The committed packages/bdj/native/bdj.wasm, as `loadNativeModule` takes it. */
export function readNativeModule(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(fileURLToPath(new URL('../../packages/bdj/native/bdj.wasm', import.meta.url))));
}

/**
 * `ranges` of the block with the arena slot of `jvm`'s class-path stream (jarStream) taken out, splitting a range that
 * holds it: every class the JVM loads changes that slot, while what these ranges are compared for is that nothing else
 * does. When the JVM has no such stream, `ranges` as they are.
 */
export function apartFromJarSlot(jvm: Jvm, ranges: readonly (readonly [number, number])[]): (readonly [number, number])[] {
  const s = jarStream(jvm);
  if (s === null) return [...ranges];
  const from = STREAM_ARENA + (s.handle - 1) * STREAM_SLOT_BYTES;
  const to = from + STREAM_SLOT_BYTES;
  const out: (readonly [number, number])[] = [];
  for (const [a, b] of ranges) {
    if (b <= from || a >= to) out.push([a, b]);
    else {
      if (a < from) out.push([a, from]);
      if (b > to) out.push([to, b]);
    }
  }
  return out;
}
