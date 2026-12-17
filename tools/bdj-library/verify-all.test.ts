/*
 * Original code for Seikou: tests of the verifier's run over a disc's jars (verify-all.ts), on made-up classes.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assembleClass, storedZip } from '../../tests/helpers/jvm-asm';
import { classHash } from './classes';
import { refusedClasses, report, verifyDisc, type MethodVerdicts } from './verify-all';

const jar = (name: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(`../../packages/bdj-classlib/${name}`, import.meta.url))));
const LIBRARY = [jar('libbluray-j2se.jar'), jar('libbluray-awt-j2se.jar'), jar('rt-bdj.jar')];

const ICONST_0 = 0x03, ALOAD_0 = 0x2a, ASTORE_1 = 0x4c, ARETURN = 0xb0, RETURN = 0xb1, JSR = 0xa8, RET = 0xa9, ATHROW = 0xbf, IFEQ = 0x99;

// one method refused (an int returned as a reference), one that throws a value of a class nothing holds
const menu = assembleClass('PrivateTitleMenu', [
  { name: 'openSecretMenu', desc: '()Ljava/lang/Object;', code: [ICONST_0, ARETURN] },
  { name: 'throwHiddenThing', desc: '(Lnowhere/Gone;)V', code: [ALOAD_0, ATHROW], maxLocals: 1 },
]);
// a valid subroutine: jsr +4; return; astore_1; ret 1 (version 49, where jsr is allowed)
const extras = assembleClass('lantern/road/Extras', [{ name: 'playBonusReel', desc: '()V', code: [JSR, 0, 4, RETURN, ASTORE_1, RET, 1], maxLocals: 2 }], [], 'java/lang/Object', { major: 49 });
const discJars = [storedZip([['PrivateTitleMenu.class', menu]]), storedZip([['lantern/road/Extras.class', extras]])];

describe('verifyDisc', () => {
  it('verifies every method of a disc among its own jars and the class library', () => {
    const v = verifyDisc(discJars, LIBRARY);
    expect(v.methods).toBe(3);
    expect(v.accepted).toBe(1);
    expect(v.refused).toHaveLength(2);
    const byReason = new Map(v.refused.map((r) => [r.reason, r]));
    expect(byReason.get('wrong-type')).toMatchObject({ reason: 'wrong-type', jsr: false });
    expect(byReason.get('missing-class')).toMatchObject({ reason: 'missing-class', jsr: false, missing: 'absent' });
    for (const r of v.refused) expect(r.classHash).toMatch(/^[0-9a-f]{16}$/);
    expect(v.jsr).toHaveLength(1);
  });

  it('counts a class file once on a disc, however many of its jars hold it', () => {
    const v = verifyDisc([...discJars, storedZip([['PrivateTitleMenu.class', menu]])], LIBRARY);
    expect(v.methods).toBe(3);
  });
});

describe('a method that needs a missing class', () => {
  // throws a value of a class nothing holds on one path, returns an int as a reference on the other:
  // iconst_0; ifeq +5; aload_0; athrow; iconst_0; areturn
  const both = assembleClass('starfall/Wanderer', [
    { name: 'wander', desc: '(Lnowhere/Gone;)Ljava/lang/Object;', code: [ICONST_0, IFEQ, 0, 5, ALOAD_0, ATHROW, ICONST_0, ARETURN], maxLocals: 1 },
  ]);
  it("keeps the verifier's own verdict beside missing-class", () => {
    const v = verifyDisc([storedZip([['starfall/Wanderer.class', both]])], LIBRARY);
    expect(v.refused).toEqual([expect.objectContaining({ reason: 'missing-class', missing: 'absent', underlying: 'wrong-type' })]);
    expect(report(new Map([['0123456789', v]]))).toContain('| absent | wrong-type | 1 | 1 | 1 |');
    expect(refusedClasses(new Map([['0123456789', v]]))).toBe(`0123456789\t${classHash(both)}\tmissing-class:absent:wrong-type\n`);
  });
  it('says so for the missing class alone when the verifier accepts the rest', () => {
    const v = verifyDisc(discJars, LIBRARY);
    expect(v.refused.find((r) => r.reason === 'missing-class')).toMatchObject({ underlying: null });
  });
});

describe('a class file on discs whose jars answer it differently', () => {
  // throws a lantern/road/Lamp: accepted where Lamp is a Throwable, refused where it is not, missing where no jar has it
  const map = assembleClass('lantern/road/Map', [{ name: 'light', desc: '(Llantern/road/Lamp;)V', code: [ALOAD_0, ATHROW], maxLocals: 1 }]);
  const lamp = (superName: string): Uint8Array => assembleClass('lantern/road/Lamp', [], [], superName);
  const discs: [string, Uint8Array[]][] = [
    ['aaaaaaaaaa', [storedZip([['lantern/road/Map.class', map], ['lantern/road/Lamp.class', lamp('java/lang/RuntimeException')]])]],
    ['bbbbbbbbbb', [storedZip([['lantern/road/Map.class', map]])]],
    ['cccccccccc', [storedZip([['lantern/road/Map.class', map], ['lantern/road/Lamp.class', lamp('java/lang/Object')]])]],
  ];
  const reasonsOf = (order: [string, Uint8Array[]][]): Record<string, string[]> => {
    const cache = new Map<string, MethodVerdicts[]>();
    const out: Record<string, string[]> = {};
    for (const [id, jars] of order) {
      const v = verifyDisc(jars, LIBRARY, cache);
      out[id] = v.refused.filter((r) => r.classHash === classHash(map)).map((r) => r.reason);
    }
    return out;
  };
  it('judges it in each disc\'s jars, whatever order the discs come in, with one cache', () => {
    const expected = { aaaaaaaaaa: [], bbbbbbbbbb: ['missing-class'], cccccccccc: ['not-assignable'] };
    expect(reasonsOf(discs)).toEqual(expected);
    expect(reasonsOf([...discs].reverse())).toEqual(expected);
    expect(reasonsOf([discs[1]!, discs[0]!, discs[2]!])).toEqual(expected);
  });
  it('lists each context of a class refused anywhere for HotSpot, with the first disc that has it', () => {
    const cache = new Map<string, MethodVerdicts[]>();
    const all = new Map(discs.map(([id, jars]) => [id, verifyDisc(jars, LIBRARY, cache)] as const));
    const lines = refusedClasses(all).split('\n').filter((l) => l.includes(classHash(map)));
    // the context where it is accepted too, so that HotSpot is asked there as well
    expect(lines.sort()).toEqual([
      `aaaaaaaaaa\t${classHash(map)}\taccepted`,
      `bbbbbbbbbb\t${classHash(map)}\tmissing-class:absent`,
      `cccccccccc\t${classHash(map)}\tnot-assignable`,
    ]);
  });
});

describe('report', () => {
  it('holds counts, reasons, hashes and disc ids, and no name of a class, a method or a file', () => {
    const all = new Map([['0123456789', verifyDisc(discJars, LIBRARY)], ['abcdef0123', verifyDisc([discJars[0]!], LIBRARY)]]);
    const text = report(all);
    for (const name of ['PrivateTitleMenu', 'lantern', 'road', 'Extras', 'openSecretMenu', 'throwHiddenThing', 'playBonusReel', 'nowhere', 'Gone']) {
      expect(text).not.toContain(name);
    }
    expect(text).toContain('wrong-type');
    expect(text).toContain('missing-class');
    // the jsr method: accepted, of the one met
    expect(text).toMatch(/jsr[^\n]*1 accepted[^\n]*of 1/);
    // one class refused on both discs, one method for each reason
    expect(text).toContain('| wrong-type | 1 | 1 | 2 |');
    expect(text).toContain('| missing-class | 1 | 1 | 2 |');
    expect(text).toContain('| absent | (accepted) | 1 | 1 | 2 |');
    // the class is listed once, with the first disc, its context being the same on both
    expect(refusedClasses(all)).toBe(`0123456789\t${classHash(menu)}\tmissing-class:absent,wrong-type\n`);
  });
});
