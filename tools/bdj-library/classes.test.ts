/*
 * Original code for Seikou: tests of the class-file counts (classes.ts), written from the class-file format of the
 * Java Virtual Machine Specification, Java SE 8.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assembleClass, storedZip } from '../../tests/helpers/jvm-asm';
import { classCounts, classHash } from './classes';

const jar = (name: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(`../../packages/bdj-classlib/${name}`, import.meta.url))));

describe('classCounts over the class library', () => {
  it('rt-bdj.jar', () => {
    expect(classCounts([jar('rt-bdj.jar')])).toMatchObject({
      classes: 2917, methods: 27604, codeBytes: 1431276, jsr: 0, structuralRejects: 0, wrongReturns: 0, stackMapTable: 11951,
    });
  });
  it('libbluray-j2se.jar', () => {
    expect(classCounts([jar('libbluray-j2se.jar')])).toMatchObject({
      classes: 759, methods: 3989, codeBytes: 161531, jsr: 0, structuralRejects: 0, wrongReturns: 0, stackMapTable: 0,
    });
  });
  it('libbluray-awt-j2se.jar', () => {
    expect(classCounts([jar('libbluray-awt-j2se.jar')])).toMatchObject({
      classes: 33, methods: 527, codeBytes: 19083, jsr: 0, structuralRejects: 0, wrongReturns: 0, stackMapTable: 0,
    });
  });
});

describe('classCounts on made-up classes', () => {
  const ICONST_0 = 0x03, IRETURN = 0xac, RETURN = 0xb1, JSR = 0xa8, ASTORE_1 = 0x4c, RET = 0xa9;
  // a subroutine called once: jsr +4; return; astore_1; ret 1
  const sub = assembleClass('Sub', [{ name: 's', desc: '()V', code: [JSR, 0, 4, RETURN, ASTORE_1, RET, 1], maxLocals: 2 }]);
  // a void method that returns an int: passes the structural check, marked as a wrong return
  const wrong = assembleClass('Wrong', [{ name: 'w', desc: '()V', code: [ICONST_0, IRETURN] }]);

  it('counts jsr, ret and wrong returns, and each copy of a class', () => {
    const c = classCounts([storedZip([['Sub.class', sub], ['Wrong.class', wrong], ['a/Sub.class', sub]])]);
    expect(c).toEqual({
      classes: 3, versions: { 52: 3 }, methods: 3, codeBytes: 16, jsr: 2, ret: 2, jsrMethods: 2, stackMapTable: 0,
      structuralRejects: 0, wrongReturns: 1,
    });
  });
  it('counts a class once by its bytes when asked for distinct classes', () => {
    const c = classCounts([storedZip([['Sub.class', sub], ['a/Sub.class', sub]]), storedZip([['Sub.class', sub]])], { distinct: true });
    expect(c.classes).toBe(1);
    expect(c.jsr).toBe(1);
  });
  it('hashes a class by FNV-1a 64 of its bytes, 16 hex digits', () => {
    expect(classHash(new Uint8Array())).toBe('cbf29ce484222325');
    expect(classHash(new TextEncoder().encode('a'))).toBe('af63dc4c8601ec8c');
  });
  it('agrees with FNV-1a 64 computed in BigInt on seeded random bytes', () => {
    let seed = 0x5eed;
    const next = (): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24;
    for (let n = 0; n < 200; n++) {
      const bytes = Uint8Array.from({ length: n * 7 }, next);
      let h = 0xcbf29ce484222325n;
      for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
      expect(classHash(bytes), `length ${bytes.length}`).toBe(h.toString(16).padStart(16, '0'));
    }
  });
});
