/*
 * Original code for Seikou: the C loop's twins of two byte loops of the class library (C_CALL_BYTE_RUN at
 * DataInputStream.readUTF's run of one-byte characters, C_CALL_BYTES_WIDEN at the byte loop of
 * String(byte[], int, int, int)) against the TypeScript interpreter: the same calls on both give the same strings and
 * the same exceptions, and the loop's own count says the twins took the loops.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { JvmOptions } from '@seikou/bdj/jvm/jvm';
import { bytes as bytesOf } from '@seikou/bdj/jvm/object';
import type { JArray, JObject } from '@seikou/bdj/jvm/values';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { cCallCounts } from '@seikou/bdj/jvm/native/kernels';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import { jvmInMode, type KernelMode } from '../helpers/bdj-modes';

const file = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const RT = file('../../packages/bdj-classlib/rt-bdj.jar');
const BOOT_JARS = [file('../../packages/bdj-classlib/libbluray-j2se.jar'), file('../../packages/bdj-classlib/libbluray-awt-j2se.jar'), RT];

function options(): Omit<JvmOptions, 'native' | 'typescriptThreads'> {
  return {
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
    extraIntrinsics: registerClassLibraryIntrinsics,
  };
}

const RUN = 'z/Run';
const DIS = 'java/io/DataInputStream';
const BAIS = 'java/io/ByteArrayInputStream';
const STRING = 'java/lang/String';
const ALOAD_0 = 0x2a, ILOAD_1 = 0x1b, ILOAD_2 = 0x1c, ILOAD_3 = 0x1d, NEW = 0xbb, DUP = 0x59, INVOKESPECIAL = 0xb7, INVOKEVIRTUAL = 0xb6, ARETURN = 0xb0;

const helper = (): Uint8Array =>
  assembleClass(RUN, [
    // new DataInputStream(new ByteArrayInputStream(b)).readUTF()
    { name: 'utf', desc: `([B)L${STRING};`, maxLocals: 1, maxStack: 5, code: [
      NEW, { c: ['class', DIS] }, DUP, NEW, { c: ['class', BAIS] }, DUP, ALOAD_0, INVOKESPECIAL, { c: ['method', BAIS, '<init>', '([B)V'] },
      INVOKESPECIAL, { c: ['method', DIS, '<init>', '(Ljava/io/InputStream;)V'] }, INVOKEVIRTUAL, { c: ['method', DIS, 'readUTF', `()L${STRING};`] }, ARETURN,
    ] },
    // new String(b, hibyte, offset, count)
    { name: 'wide', desc: `([BIII)L${STRING};`, maxLocals: 4, maxStack: 6, code: [
      NEW, { c: ['class', STRING] }, DUP, ALOAD_0, ILOAD_1, ILOAD_2, ILOAD_3, INVOKESPECIAL, { c: ['method', STRING, '<init>', '([BIII)V'] }, ARETURN,
    ] },
  ] as never, []);

/** One call, as data: `utf` reads `bytes` as a stream's readUTF, `wide` makes a String of them. */
type Case =
  | { readonly label: string; readonly kind: 'utf'; readonly bytes: readonly number[] }
  | { readonly label: string; readonly kind: 'wide'; readonly bytes: readonly number[]; readonly hibyte: number; readonly offset: number; readonly count: number };

/** A stream holding one string as writeUTF writes it: its length in two bytes, then `body`. */
const utf = (label: string, body: readonly number[], declared = body.length): Case => ({ label, kind: 'utf', bytes: [declared >> 8, declared & 0xff, ...body] });
const ascii = (n: number, from = 0): number[] => Array.from({ length: n }, (_, i) => 0x20 + ((from + i * 7) % 0x5f));

function cases(): Case[] {
  const out: Case[] = [
    utf('empty', []),
    utf('one character', [0x41]),
    utf('all one-byte', ascii(300)),
    utf('the longest string', ascii(65535)),
    utf('a zero byte, which the format never writes but the run copies', [0x41, 0x00, 0x42]),
    utf('127, the last of the run', [0x7f, 0x7e]),
    utf('two-byte character first', [0xc3, 0xa9, ...ascii(10)]),
    utf('two-byte character after a run', [...ascii(40), 0xc3, 0xa9, ...ascii(40, 3)]),
    utf('three-byte character after a run', [...ascii(9), 0xe3, 0x81, 0x82, 0x41]),
    utf('only wide characters', [0xc3, 0xa9, 0xe3, 0x81, 0x82, 0xc2, 0xa0]),
    utf('a byte that starts no character, after a run', [...ascii(5), 0x80]),
    utf('a character cut by the end', [...ascii(5), 0xc3]),
    utf('a bad second byte', [...ascii(5), 0xc3, 0x41]),
    utf('fewer bytes than declared', ascii(4), 9),
    { label: 'a stream too short for a length', kind: 'utf', bytes: [0] },
  ];
  const wide = (label: string, n: number, hibyte: number, offset: number, count: number): void => {
    out.push({ label: `String: ${label}`, kind: 'wide', bytes: Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff), hibyte, offset, count });
  };
  wide('all of the bytes', 300, 0, 0, 300);
  wide('none', 8, 0, 3, 0);
  wide('one', 8, 0, 7, 1);
  wide('a middle part', 300, 0, 17, 200);
  wide('to the end', 64, 0, 60, 4);
  wide('a high byte', 300, 0x30, 5, 120);
  wide('a high byte of more than eight bits', 20, 0x1ff, 0, 20);
  wide('a negative count', 8, 0, 0, -1);
  wide('a negative offset', 8, 0, -1, 4);
  wide('past the end', 8, 0, 6, 4);
  wide('an offset past the end and no count', 8, 0, 9, 0);
  return out;
}

async function runAll(mode: KernelMode, list: readonly Case[]): Promise<string[]> {
  const jvm = jvmInMode(mode, options());
  const kept = keepAlive(jvm);
  try {
    await jvm.boot();
    jvm.loader.defineLibraryClass(RUN, helper());
    const B = jvm.loader.arrayOf(jvm.loader.primitive('B'));
    const out: string[] = [];
    for (const c of list) {
      const scope = keepAlive(jvm);
      const bytes = scope.keep(jvm.heap.newArray(B, c.bytes.length) as JArray);
      bytesOf(bytes).set(c.bytes);
      try {
        const s = c.kind === 'utf'
          ? await jvm.callStatic(RUN, 'utf', `([B)L${STRING};`, [bytes])
          : await jvm.callStatic(RUN, 'wide', `([BIII)L${STRING};`, [bytes, c.hibyte, c.offset, c.count]);
        const text = jvm.heap.jsString(s as JObject)!;
        out.push(`ok ${text.length} ${Array.from(text.length > 64 ? text.slice(0, 32) + text.slice(-32) : text, (ch) => ch.charCodeAt(0).toString(16)).join(' ')}`);
      } catch (e) {
        out.push(`threw ${(e as Error).message}`);
      }
      scope.release();
    }
    return out;
  } finally {
    kept.release();
    jvm.dispose();
  }
}

describe('two byte loops of the class library on the C loop and on the TypeScript interpreter', () => {
  const list = cases();
  let typescript: string[];
  let loop: string[];
  const taken = { run: 0, widen: 0 };

  beforeAll(async () => {
    typescript = await runAll('typescript', list);
    const before = { run: cCallCounts().get('byte_run')!.done, widen: cCallCounts().get('bytes_widen')!.done };
    loop = await runAll('loop', list);
    taken.run = cCallCounts().get('byte_run')!.done - before.run;
    taken.widen = cCallCounts().get('bytes_widen')!.done - before.widen;
  }, 600_000);

  it('has strings that are read and strings that throw', () => {
    expect(typescript.filter((r) => r.startsWith('ok')).length).toBeGreaterThan(15);
    expect(typescript.filter((r) => r.startsWith('threw')).length).toBeGreaterThan(6);
    expect(typescript[list.findIndex((c) => c.label === 'two-byte character after a run')]).toMatch(/^ok 81 /);
    expect(typescript[list.findIndex((c) => c.label === 'String: a high byte')]).toMatch(/^ok 120 30[0-9a-f]{2} /);
  });

  it('gives the same string or the same exception on both', () => {
    for (const [i, c] of list.entries()) expect(loop[i], c.label).toBe(typescript[i]);
  });

  it('finishes the loops in C', () => {
    // every readUTF whose first byte is a one-byte character reaches the run's goto
    expect(taken.run).toBeGreaterThanOrEqual(list.filter((c) => c.kind === 'utf' && c.bytes.length > 2 && c.bytes[2]! < 0x80 && c.bytes.length - 2 >= ((c.bytes[0]! << 8) | c.bytes[1]!)).length);
    // and every String of at least one byte with no high byte the widening loop's
    expect(taken.widen).toBeGreaterThanOrEqual(list.filter((c) => c.kind === 'wide' && c.hibyte === 0 && c.count > 0 && c.offset >= 0 && c.offset + c.count <= c.bytes.length).length);
  });
});
