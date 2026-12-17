// SPDX-License-Identifier: LGPL-3.0-or-later
// What the stress mode checks beyond the object an access names: the reference a store writes, and a thread whose
// holds only grow. The heap is the process's, so these tests live in a file of their own and dispose every JVM.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { inScope } from './interpreter';
import { Jvm } from './jvm';
import * as O from './object';
import { resetHeap, setStress } from './store';
import type { Ref } from './values';
import { VirtualClock, assembleClass } from '../../../../tests/helpers/jvm-asm';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../bdj-classlib/rt-bdj.jar'),
];
const made: Jvm[] = [];
const newJvm = (): Jvm => {
  const clock = new VirtualClock();
  const jvm = new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} });
  made.push(jvm);
  return jvm;
};

afterEach(() => {
  setStress(false);
  for (const jvm of made.splice(0)) jvm.dispose();
  resetHeap();
});

const FIELDS: [string, string][] = [['r', 'Ljava/lang/Object;'], ['i', 'I']];

describe('stress mode checks the value a store writes', () => {
  it('a freed object stored into a field, an array element or a static throws; null and an int that looks like it do not', () => {
    const jvm = newJvm();
    const cls = jvm.loader.define('Acc', assembleClass('Acc', [], [['sr', 'Ljava/lang/Object;']], 'java/lang/Object', { instanceFields: FIELDS }), null, null);
    const holder = jvm.heap.newObject(cls);
    const array = jvm.heap.newArray(jvm.loader.arrayOf(jvm.bootClass('java/lang/Object')), 2);
    const rootCls = jvm.bootClass('java/lang/Object');
    // the holder, the array and the class survive a collection through a root of the test's own
    const keep = new Set<number>([holder, array]);
    jvm.natives.addRoots({ roots: (_exact, maybe) => keep.forEach((v) => maybe(v)) });
    const freed: Ref = jvm.heap.newObject(rootCls);
    jvm.collect();
    setStress(true);
    const r = cls.declaredField('r', 'Ljava/lang/Object;')!;
    const i = cls.declaredField('i', 'I')!;
    const sr = cls.findField('sr', 'Ljava/lang/Object;')!;
    expect(() => O.setRef(holder, r.slot, freed)).toThrow('not a live object');
    expect(() => O.setValue(holder, r, freed)).toThrow('not a live object');
    expect(() => O.setRefAt(array, 0, freed)).toThrow('not a live object');
    expect(() => O.setStatic(cls, sr, freed)).toThrow('not a live object');
    O.setRef(holder, r.slot, null);
    O.setRefAt(array, 0, null);
    O.setStatic(cls, sr, null);
    O.setValue(holder, r, null);
    expect(() => O.setValue(holder, i, freed)).not.toThrow();
    expect(O.getInt(holder, i.slot)).toBe(freed);
  });
});

describe('stress mode checks the class of the reference a store writes', () => {
  it('an object of another class than the field\'s, the array\'s component or the static\'s throws; one of the class, a subclass or any class for an interface does not', () => {
    const jvm = newJvm();
    const fields: [string, string][] = [['s', 'Ljava/lang/String;'], ['n', 'Ljava/lang/Number;'], ['c', 'Ljava/lang/CharSequence;'], ['a', '[Ljava/lang/String;']];
    const cls = jvm.loader.define('Typed', assembleClass('Typed', [], [['ss', 'Ljava/lang/String;']], 'java/lang/Object', { instanceFields: fields }), null, null);
    const holder = jvm.heap.newObject(cls);
    const strings = jvm.heap.newArray(jvm.loader.arrayOf(jvm.bootClass('java/lang/String')), 2);
    const plain = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    const str = jvm.heap.newObject(jvm.bootClass('java/lang/String'));
    const int = jvm.heap.newObject(jvm.bootClass('java/lang/Integer'));
    const ints = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('I')), 1);
    const keep = new Set<number>([holder, strings, plain, str, int, ints]);
    jvm.natives.addRoots({ roots: (_exact, maybe) => keep.forEach((v) => maybe(v)) });
    setStress(true);
    const f = (n: string, d: string) => cls.declaredField(n, d)!;
    const s = f('s', 'Ljava/lang/String;'), n = f('n', 'Ljava/lang/Number;'), c = f('c', 'Ljava/lang/CharSequence;'), a = f('a', '[Ljava/lang/String;');
    const ss = cls.findField('ss', 'Ljava/lang/String;')!;
    expect(() => O.setRef(holder, s.slot, plain)).toThrow('stored where Ljava/lang/String; is declared');
    expect(() => O.setValue(holder, s, int)).toThrow('stored where Ljava/lang/String; is declared');
    expect(() => O.setValue(holder, a, ints)).toThrow('stored where [Ljava/lang/String; is declared');
    expect(() => O.setRefAt(strings, 0, plain)).toThrow('stored where Ljava/lang/String; is declared');
    expect(() => O.setStatic(cls, ss, int)).toThrow('stored where Ljava/lang/String; is declared');
    O.setValue(holder, s, str);
    O.setValue(holder, n, int);
    O.setValue(holder, c, plain);
    O.setValue(holder, a, strings);
    O.setRefAt(strings, 1, str);
    O.setStatic(cls, ss, str);
    // bytecode's stores (putValue, putStatic) and Unsafe's (putRefAt) leave the class to the verifier or their own rule
    expect(() => O.putValue(holder, s, plain)).not.toThrow();
    expect(() => O.putStatic(cls, ss, plain)).not.toThrow();
    expect(() => O.putRefAt(strings, 0, plain)).not.toThrow();
  });
});

describe('stress mode reports a thread that only holds', () => {
  it('a start chain that makes 10,001 objects outside any scope throws, naming the thread; in scopes it does not', () => {
    const jvm = newJvm();
    setStress(true);
    const object = jvm.bootClass('java/lang/Object');
    expect(() =>
      jvm.threads.spawnWith(null, () => {
        for (let n = 0; n < 10_001; n++) jvm.heap.newObject(object);
        return undefined;
      }),
    ).toThrow(/thread \d+ holds more than 10000 objects outside any native scope.*inScope/);
    // the same work, one unit at a time in a scope of its own, holds almost nothing
    const t = jvm.threads.spawnWith(null, (t) => {
      for (let n = 0; n < 30_000; n++) inScope(t, () => (jvm.heap.newObject(object), undefined));
      return undefined;
    });
    expect(t.held.length).toBeLessThan(20);
  });
});
