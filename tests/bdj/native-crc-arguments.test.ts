/*
 * Original code for Seikou: the two CRC-32 calls the C loop finishes itself (java.util.zip.CRC32.updateBytes and
 * PNGImageDecoder.update_crc), handed forged arrays through the real loop. Both are private to their classes, so
 * this file's JVM makes no access check (verify off), which is why it is not part of native-arguments.test.ts, whose
 * JVM keeps the verifier on. A reference that is no object is VerifyError before either runs; a range outside a
 * byte[] is TypeScript's: CRC32.updateBytes throws, and update_crc, which tests only a positive length's range,
 * answers the CRC it was given for a length of 0 or less.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Jvm, JvmOptions } from '@seikou/bdj/jvm/jvm';
import { bytes } from '@seikou/bdj/jvm/object';
import { HEAP_MARKS, HEAP_MARKS_BYTES, HEAP_RESULT, HEAP_TOP, OBJECT_HEADER_BYTES } from '@seikou/bdj/jvm/native/layout';
import { U32, allocate } from '@seikou/bdj/jvm/store';
import type { JArray, JValue } from '@seikou/bdj/jvm/values';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import { jvmInMode } from '../helpers/bdj-modes';

const file = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const RT = file('../../packages/bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../packages/bdj-classlib/libbluray-j2se.jar'), file('../../packages/bdj-classlib/libbluray-awt-j2se.jar'), RT];

const CRCS = 'z/CrcCalls';
const CALLS = [
  { cls: 'java/util/zip/CRC32', name: 'updateBytes', start: 0 },
  { cls: 'sun/awt/image/PNGImageDecoder', name: 'update_crc', start: -1 },
] as const;

let jvm: Jvm;
let kept: ReturnType<typeof keepAlive>;
let buf: number;
let ints: number;

const first = (): number => U32[HEAP_MARKS >>> 2]! + U32[HEAP_MARKS_BYTES >>> 2]!;
const top = (): number => U32[HEAP_TOP >>> 2]!;

beforeAll(async () => {
  jvm = jvmInMode('loop', {
    bootJars: BOOT_JARS,
    nowMs: () => 0,
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(RT), nowMs: () => 0 }),
    heapBytes: { initial: 32 << 20, max: 96 << 20 },
    verify: 'off',
  });
  await jvm.boot();
  kept = keepAlive(jvm);
  buf = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('B')).classId, 32, false));
  ints = kept.keep(allocate(jvm.loader.arrayOf(jvm.loader.primitive('I')).classId, 16, false));
  // a caller of each, taking every reference as an int (the code check knows no types)
  jvm.loader.defineLibraryClass(CRCS, assembleClass(CRCS, CALLS.map((k) => ({
    name: k.name, desc: '(IIII)I', maxLocals: 4, maxStack: 4,
    code: [0x1a, 0x1b, 0x1c, 0x1d, 0xb8, { c: ['method', k.cls, k.name, '(I[BII)I'] }, 0xac],
  })) as never));
}, 120_000);

afterAll(() => {
  kept.release();
  jvm.dispose();
});

/** Runs `name` of the callers; the uncaught exception's class and message, or 'returned <value>'. */
async function run(name: string, a: readonly JValue[]): Promise<string> {
  try {
    return `returned ${String(await jvm.callStatic(CRCS, name, '(IIII)I', a))}`;
  } catch (e) {
    return (e as Error).message;
  }
}

describe('the CRC calls the loop finishes, handed arrays and ranges', () => {
  it('finish over a byte[] and a range inside it, and a continued value equals the whole', async () => {
    bytes(buf as unknown as JArray).fill(0x41);
    for (const k of CALLS) {
      const whole = Number(/-?\d+/.exec(await run(k.name, [k.start, buf, 0, 32]))![0]);
      const a = Number(/-?\d+/.exec(await run(k.name, [k.start, buf, 0, 10]))![0]);
      expect(await run(k.name, [a, buf, 10, 22]), k.name).toBe(`returned ${whole}`);
      // the empty range at the end answers the value it was given
      expect(await run(k.name, [0x1234, buf, 32, 0]), k.name).toBe('returned 4660');
    }
  });

  it('handed a reference that is no object, are VerifyError, with the array unchanged', async () => {
    bytes(buf as unknown as JArray).fill(0x41);
    const forged: [string, number][] = [
      ['the header', HEAP_RESULT], ['the last word below the first object', first() - 8], ['past HEAP_TOP', top() + (1 << 20)],
      ['a negative int', -8], ['misaligned, in an object', buf + 4], ['the middle of a live object', ints + 16],
    ];
    for (const k of CALLS) {
      for (const [label, v] of forged) expect(await run(k.name, [k.start, v, 0, 8]), `${k.name}: ${label}`).toMatch(/^java\.lang\.VerifyError: /);
    }
    expect([...bytes(buf as unknown as JArray)].every((x) => x === 0x41)).toBe(true);
  });

  it('handed a range outside the array: CRC32.updateBytes throws, update_crc answers its crc for a length of 0 or less', async () => {
    const AIOOBE = /^java\.lang\.ArrayIndexOutOfBoundsException/;
    const bad: [number, number][] = [[-1, 1], [30, 3], [0, 33], [33, 0], [0x7fffffff, 0x7fffffff], [4, 0x7fffffff]];
    expect(await run('updateBytes', [0x1234, buf, 0, -1])).toMatch(AIOOBE);
    expect(await run('update_crc', [0x1234, buf, 0, -1])).toBe('returned 4660');
    for (const [off, len] of bad) expect(await run('updateBytes', [0, buf, off, len]), `updateBytes ${off} ${len}`).toMatch(AIOOBE);
    for (const [off, len] of bad) {
      // update_crc declines to the bytecode, which indexes the array: the same exception, but for a length of 0 or less
      const out = await run('update_crc', [0, buf, off, len]);
      expect(out, `update_crc ${off} ${len}`).toMatch(len <= 0 ? /^returned 0$/ : AIOOBE);
    }
  });

  it('handed an int[] where a byte[] belongs: TypeScript reads the array\'s own bytes, as the C loop leaves it to it', async () => {
    bytes(buf as unknown as JArray).fill(0x41);
    for (let i = 0; i < 16; i++) U32[(ints + OBJECT_HEADER_BYTES) / 4 + i] = 0x41414141;
    for (const k of CALLS) {
      const want = await run(k.name, [k.start, buf, 0, 8]);
      expect(want, k.name).toMatch(/^returned -?\d+$/);
      expect(await run(k.name, [k.start, ints, 0, 8]), `${k.name}: an int[]`).toBe(want);
    }
    // no array at all: CRC32.updateBytes throws, update_crc's bytecode does too, but answers its crc for a length of 0
    expect(await run('updateBytes', [0, 0, 0, 0])).toMatch(/^java\.lang\.NullPointerException/);
    expect(await run('update_crc', [0x1234, 0, 0, 0])).toBe('returned 4660');
    expect(await run('update_crc', [0x1234, 0, 0, 4])).toMatch(/^java\.lang\.NullPointerException/);
  });
});
