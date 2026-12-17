/*
 * Original code for Seikou: the BD-J C module's bytes for tests, read from the repository (Node only), where its stack
 * and its C call counters lie in the block, and the block's ranges a test compares with the class path's stream left
 * out.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import { C_CALL_COUNT, NATIVE_AREA, NATIVE_AREA_BYTES, STREAM_ARENA, STREAM_SLOT_BYTES } from '@seikou/bdj/jvm/native/layout';
import { jarStream } from '@seikou/bdj/jvm/native/streams';

/** The committed packages/bdj/native/bdj.wasm, as `loadNativeModule` takes it. */
export function readNativeModule(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(fileURLToPath(new URL('../../packages/bdj/native/bdj.wasm', import.meta.url))));
}

/** The module's active data segments ([at, end) and whether every byte is 0) and its stack pointer's start. */
function moduleData(bytes: Uint8Array): { segments: { at: number; end: number; zero: boolean }[]; stackStart: number } {
  let p = 8;
  const u = (): number => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      const x = bytes[p++]!;
      n += (x & 0x7f) * 2 ** shift;
      if ((x & 0x80) === 0) return n;
    }
  };
  /** An i32.const initialiser expression's value (sign-extended LEB128), the expression's end read. */
  const constExpr = (): number => {
    if (bytes[p++] !== 0x41) throw new Error('bdj.wasm: an initialiser is not an i32.const');
    let n = 0;
    let shift = 0;
    let x: number;
    do {
      x = bytes[p++]!;
      n |= (x & 0x7f) << shift;
      shift += 7;
    } while (x & 0x80);
    if (shift < 32 && (x & 0x40) !== 0) n |= -1 << shift;
    if (bytes[p++] !== 0x0b) throw new Error('bdj.wasm: an initialiser has more than one instruction');
    return n >>> 0;
  };
  const segments: { at: number; end: number; zero: boolean }[] = [];
  let stackStart = NATIVE_AREA + NATIVE_AREA_BYTES;
  while (p < bytes.length) {
    const id = bytes[p++]!;
    const size = u();
    const end = p + size;
    if (id === 6) {
      for (let n = u(); n > 0; n--) {
        p += 2; // the value type and mutability
        stackStart = constExpr();
      }
    } else if (id === 11) {
      for (let n = u(); n > 0; n--) {
        const flags = u();
        if (flags === 1) {
          p += u();
          continue;
        }
        if (flags === 2) u();
        const at = constExpr();
        const length = u();
        segments.push({ at, end: at + length, zero: bytes.subarray(p, p + length).every((b) => b === 0) });
        p += length;
      }
    }
    p = end;
  }
  return { segments, stackStart };
}

/**
 * Where the C stack of the module `bytes` lies in the block, [from, to), read from the module as its build laid it out
 * (packages/bdj/native/build.sh, checked by check-module.mjs): the stack grows down from the stack pointer's start (its
 * global's initial value, or the area's end when the module has no global, which check-module.mjs allows only there)
 * to the end of the module's data, the end of its last data segment (the module may have no zero-initialised data
 * beyond its segments: that needs a start function, which the check refuses). Every call of an export may write
 * anywhere in it, a frame of a function the compiler did not inline included: so a test that compares the block across
 * a call leaves out this range and, of the module's data, only its C call counters (nativeCountersRange).
 */
export function nativeStackRange(bytes: Uint8Array): readonly [number, number] {
  const { segments, stackStart } = moduleData(bytes);
  const areaEnd = NATIVE_AREA + NATIVE_AREA_BYTES;
  const dataEnd = segments.reduce((e, d) => Math.max(e, d.end), NATIVE_AREA);
  if (stackStart !== areaEnd || dataEnd > areaEnd - 4096) throw new Error(`bdj.wasm: its stack is not where its build puts it (data to ${dataEnd}, stack from ${stackStart})`);
  return [dataEnd, stackStart];
}

/**
 * Where the loop's C call counters (loop.c c_call_counts, read through bdj_c_call_count) lie in the block, [from, to):
 * the module's one writable static data, starting at zero, which build.sh's -fno-zero-initialized-in-bss gives a data
 * segment of its own after the read-only data, so the module's last data segment, all zeros and C_CALL_COUNT rows of
 * three 4-byte counts long. Throws when the last segment is not that, so that a build that moves them is seen. Every
 * run of the loop that makes a C call changes them.
 */
export function nativeCountersRange(bytes: Uint8Array): readonly [number, number] {
  const { segments } = moduleData(bytes);
  const last = segments.reduce<{ at: number; end: number; zero: boolean } | undefined>((l, d) => (l === undefined || d.at > l.at ? d : l), undefined);
  if (last === undefined || !last.zero || last.end - last.at !== C_CALL_COUNT * 3 * 4) {
    throw new Error(`bdj.wasm: its last data segment is not the C call counters (${last === undefined ? 'none' : `${last.at} to ${last.end}`})`);
  }
  return [last.at, last.end];
}

/**
 * The module's static data that no call of an export changes, as ranges of the block: its area from the start to its
 * stack (nativeStackRange), the C call counters (nativeCountersRange) left out.
 */
export function nativeFixedData(bytes: Uint8Array): (readonly [number, number])[] {
  const [counters, countersEnd] = nativeCountersRange(bytes);
  const [dataEnd] = nativeStackRange(bytes);
  return [[NATIVE_AREA, counters], [countersEnd, dataEnd]];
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
