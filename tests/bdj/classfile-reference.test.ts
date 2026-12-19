// SPDX-License-Identifier: LGPL-3.0-or-later
// parseClassFile held to the parser it replaced (tests/helpers/classfile-reference.ts): the same ClassFile, or the
// same error class and message, for real class files, cut-short ones, altered bytes and unusual constants.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseClassFile, type ClassFile } from '../../packages/bdj/src/jvm/classfile';
import { ZipArchive } from '../../packages/bdj/src/jvm/zip';
import { parseClassFileReference } from '../helpers/classfile-reference';
import { assembleClass } from '../helpers/jvm-asm';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const JARS = ['../../packages/bdj-classlib/rt-bdj.jar', '../../packages/bdj-classlib/libbluray-j2se.jar', '../../packages/bdj-classlib/libbluray-awt-j2se.jar', 'conformance.jar'].map(here);
const CORPUS = here('verify/corpus');

let cached: Uint8Array[] | undefined;
/** Every class file of the class library jars and the conformance jar. */
function libraryClasses(): Uint8Array[] {
  if (cached) return cached;
  cached = [];
  for (const path of JARS) {
    const z = ZipArchive.open(new Uint8Array(readFileSync(path)));
    for (const n of z.names) if (n.endsWith('.class')) cached.push(z.read(n)!);
  }
  return cached;
}

type Outcome = { ok: string } | { error: readonly [string, string] };

function canonical(cf: ClassFile): string {
  return JSON.stringify(cf, (_k, v: unknown) =>
    typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array || v instanceof Uint16Array ? Array.from(v) : v,
  );
}

function outcome(parse: (b: Uint8Array) => ClassFile, bytes: Uint8Array): Outcome {
  try {
    return { ok: canonical(parse(bytes)) };
  } catch (e) {
    const err = e as Error;
    return { error: [err.constructor.name, err.message] };
  }
}

/** Both parsers give the same result, or throw the same error class with the same message. */
function sameParse(bytes: Uint8Array): void {
  const want = outcome(parseClassFileReference, bytes);
  const got = outcome(parseClassFile, bytes);
  if ('ok' in want && 'ok' in got) {
    // compared as strings first: a failing toEqual over a large class would print all of it
    if (got.ok !== want.ok) expect(got.ok.slice(0, 2000)).toBe(want.ok.slice(0, 2000));
    expect(got.ok === want.ok).toBe(true);
  } else expect(got).toEqual(want);
}

/** The class library's first class that has each attribute a truncation should cut through. */
function samples(): Uint8Array[] {
  const wanted = new Map<string, Uint8Array>();
  const tests: [string, (cf: ClassFile) => boolean][] = [
    ['handlers', (cf) => cf.methods.some((m) => (m.code?.handlers.length ?? 0) > 0)],
    ['lines', (cf) => cf.methods.some((m) => (m.code?.lineNumbers.length ?? 0) > 0)],
    ['annotations', (cf) => cf.annotations !== null || cf.methods.some((m) => m.annotations !== null)],
    ['bootstrap', (cf) => cf.bootstrapMethods.length > 0],
    ['inner', (cf) => cf.innerClasses.length > 0],
  ];
  for (const bytes of libraryClasses()) {
    if (bytes.length > 6000) continue; // every prefix of each sample is parsed twice
    const cf = parseClassFileReference(bytes);
    for (const [key, has] of tests) if (!wanted.has(key) && has(cf)) wanted.set(key, bytes);
    if (wanted.size === tests.length) break;
  }
  expect(wanted.size).toBe(tests.length);
  return [...wanted.values()];
}

/** mulberry32: a small seeded generator, so a failure repeats. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('parseClassFile against the parser it replaced', () => {
  it('agrees on every class of the class library and the conformance jar', () => {
    const all = libraryClasses();
    expect(all.length).toBeGreaterThan(3700);
    for (const bytes of all) sameParse(bytes);
  });

  it('agrees on every class of the verifier corpus', () => {
    const names = readdirSync(CORPUS).filter((n) => n.endsWith('.class'));
    expect(names.length).toBeGreaterThan(500);
    for (const n of names) sameParse(new Uint8Array(readFileSync(`${CORPUS}/${n}`)));
  });

  it('agrees on every truncation of classes with code, handlers, line numbers, annotations and bootstrap methods', () => {
    for (const bytes of samples()) for (let n = 0; n < bytes.length; n++) sameParse(bytes.subarray(0, n));
  });

  it('agrees on seeded byte changes', () => {
    const next = random(1);
    for (const bytes of samples()) {
      for (let copy = 0; copy < 2000; copy++) {
        const changed = bytes.slice();
        const count = 1 + Math.floor(next() * 4);
        for (let k = 0; k < count; k++) changed[Math.floor(next() * changed.length)] = Math.floor(next() * 256);
        sameParse(changed);
      }
    }
  });

  it('agrees on ASCII, non-ASCII and very long Utf8 constants', () => {
    for (const text of ['plain', 'é', '日本語', 'x'.repeat(65000), 'mixed é and ascii', '😀']) {
      const bytes = assembleClass('Strings', [{ name: 'f', desc: '()Ljava/lang/Object;', code: [0x13, { c: ['string', text] }, 0xb0] }]);
      sameParse(bytes);
    }
    // standard UTF-8's four-byte form is no modified UTF-8: both refuse it
    expect(() => parseClassFile(assembleClass('Emoji', [{ name: 'f', desc: '()Ljava/lang/Object;', code: [0x13, { c: ['string', '😀'] }, 0xb0] }]))).toThrow('invalid modified UTF-8 byte');
  });

  it('agrees on a long constant as the last pool entry', () => {
    const bytes = new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 2, 5, 0, 0, 0, 0, 0, 0, 0, 1]);
    sameParse(bytes);
    expect(() => parseClassFile(bytes)).toThrow('long/double constant at the end of the pool');
  });

  it('agrees on short headers: bad magic, old and new versions, cut before the pool', () => {
    const head = [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 1];
    for (const bytes of [[0xde, 0xad, 0xbe, 0xef], [0xde, 0xad, 0xbe, 0xef, 0, 0], [...head.slice(0, 6), 0, 53], [...head.slice(0, 6), 0, 44, 0], head.slice(0, 9), head]) {
      sameParse(new Uint8Array(bytes));
    }
  });

  it('keeps no part of the class file and shares no mutable array', () => {
    const empties: (readonly string[])[] = [];
    for (const bytes of libraryClasses()) {
      const cf = parseClassFile(bytes);
      const views: Uint8Array[] = [];
      if (cf.annotations) views.push(cf.annotations);
      for (const m of [...cf.fields, ...cf.methods]) {
        if (m.code && m.code.code.length > 0) views.push(m.code.code);
        for (const v of [m.annotations, m.parameterAnnotations, m.annotationDefault]) if (v && v.length > 0) views.push(v);
        if (m.exceptions.length === 0 && empties.length < 2) empties.push(m.exceptions);
      }
      for (const v of views) {
        expect(v.buffer).not.toBe(bytes.buffer);
        expect(v.buffer).toBe(views[0]!.buffer);
      }
      if (views.length > 0) expect(views[0]!.buffer.byteLength).toBe(cf.retainedBytes);
    }
    expect(empties.length).toBe(2);
    const [a, b] = empties as [readonly string[], readonly string[]];
    expect(a !== b || Object.isFrozen(a)).toBe(true);
  });
});
