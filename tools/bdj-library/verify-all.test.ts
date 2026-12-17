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
import { report, verifyDisc } from './verify-all';

const jar = (name: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(`../../packages/bdj-classlib/${name}`, import.meta.url))));
const LIBRARY = [jar('libbluray-j2se.jar'), jar('libbluray-awt-j2se.jar'), jar('rt-bdj.jar')];

const ICONST_0 = 0x03, ALOAD_0 = 0x2a, ASTORE_1 = 0x4c, ARETURN = 0xb0, RETURN = 0xb1, JSR = 0xa8, RET = 0xa9, ATHROW = 0xbf;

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
  });
});
