/*
 * Original code for Seikou: class facts answered from jars, on small jars made for the test.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { assembleClass, storedZip } from '../../../../../tests/helpers/jvm-asm';
import { parseClassFile } from '../classfile';
import { jarFacts, verifyInputOf } from './facts';
import type { ClassInfo } from './types';

const RETURN = 0xb1;
const klass = (name: string, superName = 'java/lang/Object', interfaces: readonly string[] = [], access = 0x21): readonly [string, Uint8Array] =>
  [`${name}.class`, assembleClass(name, [{ name: 'm', desc: '()V', code: [RETURN], access: 0x0004 }], [], superName, { interfaces, access })];
const jar = (...entries: (readonly [string, Uint8Array])[]): Uint8Array => storedZip(entries);
/** The root class: the assembler's class with its super_class set to 0, as only Object's is. */
const OBJECT: readonly [string, Uint8Array] = (() => {
  const bytes = klass('java/lang/Object')[1].slice();
  const view = new DataView(bytes.buffer);
  let p = 10;
  for (let i = 1, count = view.getUint16(8); i < count; i++) {
    const tag = bytes[p++]!;
    if (tag === 1) p += 2 + view.getUint16(p);
    else if (tag === 7 || tag === 8) p += 2;
    else p += 4;
  }
  view.setUint16(p + 4, 0);
  return ['java/lang/Object.class', bytes];
})();

describe('jarFacts', () => {
  it('gives one object per class, with its superclass chain, and never answers unloaded', () => {
    const facts = jarFacts([jar(OBJECT, klass('p/A'), klass('p/B', 'p/A'), klass('p/I', 'java/lang/Object', [], 0x0601))]);
    const b = facts.lookup('p/B') as ClassInfo;
    expect(facts.lookup('p/B')).toBe(b);
    expect([b.name, b.superclass?.name, b.superclass?.superclass?.name, b.superclass?.superclass?.superclass]).toEqual(['p/B', 'p/A', 'java/lang/Object', null]);
    expect(b.superclass).toBe(facts.lookup('p/A'));
    expect((facts.lookup('p/I') as ClassInfo).isInterface).toBe(true);
    expect(b.isInterface || b.opaque).toBe(false);
    const array = facts.lookup('[[Lp/B;') as ClassInfo;
    expect([array.component?.name, array.component?.component, array.superclass?.name]).toEqual(['[Lp/B;', b, 'java/lang/Object']);
    expect((facts.lookup('[I') as ClassInfo).component).toBeNull();
  });

  it('takes the first jar that holds a name', () => {
    const facts = jarFacts([jar(OBJECT, klass('p/A', 'p/First')), jar(klass('p/A', 'p/Second'), klass('p/First'), klass('p/Second'))]);
    expect((facts.lookup('p/A') as ClassInfo).superclass?.name).toBe('p/First');
  });

  it('makes a class the jars lack opaque, lists what is named and missing, and tells what cannot link', () => {
    const user = assembleClass('p/User', [{ name: 'm', desc: '()V', code: [0x01, 0xc0, { c: ['class', '[[Lq/Gone;'] }, 0x57, 0x01, 0xc0, { c: ['class', '[I'] }, 0x57, RETURN] }]);
    const facts = jarFacts([jar(OBJECT, klass('p/A', 'q/Lost'), klass('p/B', 'p/A'), klass('p/C', 'java/lang/Object', ['q/NoFace']), ['p/User.class', user], ['p/Wrong.class', klass('p/Other')[1]], ['p/Junk.class', new Uint8Array([1, 2, 3])])]);
    const lost = facts.lookup('q/Lost') as ClassInfo;
    expect([lost.opaque, lost.superclass, lost.isInterface]).toEqual([true, null, false]);
    // a class whose superclass or interface, at any distance, is missing cannot be linked either: opaque as well
    expect(['p/A', 'p/B', 'p/C', 'p/User'].map((n) => (facts.lookup(n) as ClassInfo).opaque)).toEqual([true, true, true, false]);
    expect((facts.lookup('p/A') as ClassInfo).superclass).toBeNull();
    expect((facts.lookup('[Lp/B;') as ClassInfo).component).toBe(facts.lookup('p/B'));
    expect([...facts.missing].sort()).toEqual(['p/Other', 'q/Gone', 'q/Lost', 'q/NoFace']);
    expect(['p/A', 'p/B', 'p/C', 'q/Lost', 'p/Wrong', 'p/Junk', 'p/User', 'java/lang/Object'].map((n) => facts.unlinkable(n))).toEqual([true, true, true, true, true, true, false, false]);
    // a file under another class's name, and one that is no class file, are classes that cannot be loaded
    expect([(facts.lookup('p/Wrong') as ClassInfo).opaque, (facts.lookup('p/Junk') as ClassInfo).opaque]).toEqual([true, true]);
  });

  it('ends on a circular superclass chain, with every class on it unlinkable', () => {
    const facts = jarFacts([jar(OBJECT, klass('p/A', 'p/B'), klass('p/B', 'p/C'), klass('p/C', 'p/A'), klass('p/D', 'p/A'))]);
    for (const n of ['p/A', 'p/B', 'p/C', 'p/D']) {
      const info = facts.lookup(n) as ClassInfo;
      let steps = 0;
      for (let c: ClassInfo | null = info; c !== null; c = c.superclass) expect(++steps).toBeLessThan(8);
      expect(facts.unlinkable(n), n).toBe(true);
      expect(info.opaque, n).toBe(true);
    }
  });

  it('finds the class that declares a protected member, from the class a reference names', () => {
    const base = assembleClass('p/Base', [{ name: 'pm', desc: '()V', code: [RETURN], access: 0x0004 }, { name: 'open', desc: '()V', code: [RETURN], access: 0x0001 }]);
    const facts = jarFacts([jar(OBJECT, ['p/Base.class', base], klass('q/Sub', 'p/Base'))]);
    const sub = facts.lookup('q/Sub') as ClassInfo;
    expect(facts.protectedIn(sub, 'pm', '()V', false)).toBe(facts.lookup('p/Base'));
    expect(facts.protectedIn(sub, 'm', '()V', false)).toBe(sub);
    expect(facts.protectedIn(sub, 'open', '()V', false)).toBeNull();
    expect(facts.protectedIn(sub, 'pm', '()I', false)).toBeNull();
    expect(facts.protectedIn(sub, 'pm', '()V', true)).toBeNull();
    expect(facts.protectedIn(facts.lookup('q/Gone') as ClassInfo, 'pm', '()V', false)).toBeNull();
  });
});

describe('verifyInputOf', () => {
  it('reads a method as the verifier does, and gives null for one without code', () => {
    const cf = parseClassFile(assembleClass('p/A', [{ name: 'f', desc: '(JI)V', code: [RETURN], access: 0x0001, maxStack: 3, maxLocals: 5 }, { name: 'n', desc: '()V' }], [], 'p/S', { major: 47 }));
    expect(verifyInputOf(cf, cf.methods[0]!)).toMatchObject({ className: 'p/A', superName: 'p/S', methodName: 'f', desc: '(JI)V', access: 0x0001, major: 47, argSlots: 4, maxStack: 3, maxLocals: 5 });
    expect(verifyInputOf(cf, cf.methods[1]!)).toBeNull();
  });
});
