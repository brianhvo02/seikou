import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Jvm } from './jvm';
import * as O from './object';
import type { Ref } from './values';
import { VirtualClock, assembleClass } from '../../../../tests/helpers/jvm-asm';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../../bdj-classlib/libbluray-j2se.jar'),
  jar('../../../bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../../bdj-classlib/rt-bdj.jar'),
];
const newJvm = (): Jvm => {
  const clock = new VirtualClock();
  return new Jvm({ bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} });
};

const FIELDS: [string, string][] = [
  ['z', 'Z'], ['b', 'B'], ['c', 'C'], ['s', 'S'], ['i', 'I'], ['f', 'F'], ['j', 'J'], ['d', 'D'], ['r', 'Ljava/lang/String;'],
];
const make = (): { jvm: Jvm; o: Ref; slot: (n: string) => number } => {
  const jvm = newJvm();
  const cls = jvm.loader.define('Acc', assembleClass('Acc', [], [['sv', 'I'], ['sl', 'J']], 'java/lang/Object', { instanceFields: FIELDS }), null, null);
  const o = jvm.heap.newObject(cls);
  const slot = (n: string): number => cls.declaredField(n, FIELDS.find((f) => f[0] === n)![1])!.slot;
  return { jvm, o, slot };
};

describe('object accessors', () => {
  it('typed setters then getters round-trip on each field kind', () => {
    const { jvm, o, slot } = make();
    expect(O.classOf(o).name).toBe('Acc');
    O.setInt(o, slot('z'), 1); expect(O.getInt(o, slot('z'))).toBe(1);
    O.setInt(o, slot('b'), -7); expect(O.getInt(o, slot('b'))).toBe(-7);
    O.setInt(o, slot('c'), 65535); expect(O.getInt(o, slot('c'))).toBe(65535);
    O.setInt(o, slot('s'), -300); expect(O.getInt(o, slot('s'))).toBe(-300);
    O.setInt(o, slot('i'), -2147483648); expect(O.getInt(o, slot('i'))).toBe(-2147483648);
    O.setFloat(o, slot('f'), Math.fround(1.1)); expect(O.getFloat(o, slot('f'))).toBe(Math.fround(1.1));
    O.setLong(o, slot('j'), 2n ** 40n); expect(O.getLong(o, slot('j'))).toBe(2n ** 40n);
    O.setDouble(o, slot('d'), 1.1); expect(O.getDouble(o, slot('d'))).toBe(1.1);
    expect(O.getRef(o, slot('r'))).toBeNull();
    const str = jvm.heap.newObject(jvm.loader.loadBoot('java/lang/String')!);
    O.setRef(o, slot('r'), str); expect(O.getRef(o, slot('r'))).toBe(str);
    O.setRef(o, slot('r'), null); expect(O.getRef(o, slot('r'))).toBeNull();
  });

  it('getValue and setValue pick by descriptor', () => {
    const { o } = make();
    const f = (n: string) => O.classOf(o).declaredField(n, FIELDS.find((x) => x[0] === n)![1])!;
    O.setValue(o, f('j'), 5n); expect(O.getValue(o, f('j'))).toBe(5n);
    O.setValue(o, f('d'), 2.5); expect(O.getValue(o, f('d'))).toBe(2.5);
    O.setValue(o, f('f'), Math.fround(0.1)); expect(O.getValue(o, f('f'))).toBe(Math.fround(0.1));
    O.setValue(o, f('i'), 9); expect(O.getValue(o, f('i'))).toBe(9);
    O.setValue(o, f('r'), null); expect(O.getValue(o, f('r'))).toBeNull();
  });

  it('statics by field', () => {
    const { o } = make();
    const c = O.classOf(o);
    const sv = c.declaredField('sv', 'I')!, sl = c.declaredField('sl', 'J')!;
    O.setStatic(c, sv, 4); expect(O.getStatic(c, sv)).toBe(4);
    O.setStatic(c, sl, 6n); expect(O.getStatic(c, sl)).toBe(6n);
  });

  it('a class gets static slots in order, at their defaults', () => {
    const { o } = make();
    const c = O.classOf(o);
    const sv = c.declaredField('sv', 'I')!, sl = c.declaredField('sl', 'J')!;
    expect([sv.slot, sl.slot]).toEqual([0, 1]);
    expect(O.getStatic(c, sv)).toBe(0);
    expect(O.getStatic(c, sl)).toBe(0n);
  });

  it('refuses a static added to a class whose statics object exists, which quickened code holds by address', () => {
    const { o } = make();
    const c = O.classOf(o);
    expect(c.statics).not.toBe(0);
    const at = c.statics;
    expect(() => O.declareStatic(c, 'I')).toThrow(/statics object/);
    expect(() => c.addStatic(false)).toThrow(/statics object/);
    expect(c.statics).toBe(at);
  });

  it('a static of each kind reads back exactly what was written', () => {
    const jvm = newJvm();
    const kinds: [string, string][] = [['d', 'D'], ['whole', 'D'], ['f', 'F'], ['j', 'J'], ['i', 'I'], ['r', 'Ljava/lang/Object;']];
    const c = jvm.loader.define('Kinds', assembleClass('Kinds', [], kinds), null, null);
    const f = (n: string) => c.declaredField(n, kinds.find((k) => k[0] === n)![1])!;
    const obj = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
    O.setStatic(c, f('d'), 0.1);
    O.setStatic(c, f('whole'), 3);
    O.setStatic(c, f('f'), Math.fround(2.5));
    O.setStatic(c, f('j'), -(2n ** 62n) + 3n);
    O.setStatic(c, f('i'), -123456);
    O.setStatic(c, f('r'), obj);
    expect(O.getStatic(c, f('d'))).toBe(0.1);
    expect(O.getStatic(c, f('whole'))).toBe(3);
    expect(O.getStatic(c, f('f'))).toBe(2.5);
    expect(O.getStatic(c, f('j'))).toBe(-(2n ** 62n) + 3n);
    expect(O.getStatic(c, f('i'))).toBe(-123456);
    expect(O.getStatic(c, f('r'))).toBe(obj);
  });

  it('storedHash reads an identity hash without giving one', () => {
    const a = make(), b = make();
    expect(a.jvm.heap.storedHash(a.o)).toBe(0);
    expect(a.jvm.heap.storedHash(a.o)).toBe(0);
    const h = a.jvm.heap.identityHash(a.o);
    expect(h).toBe(b.jvm.heap.identityHash(b.o));
    expect(a.jvm.heap.storedHash(a.o)).toBe(h);
  });

  it('monitor and native data', () => {
    const { o } = make();
    expect(O.monitorOf(o)).toBeNull();
    O.setMonitor(o, null);
    expect(O.nativeData(o)).toBeNull();
    O.setNativeData(o, { a: 1 });
    expect(O.nativeData(o)).toEqual({ a: 1 });
    expect(O.isArray(o)).toBe(false);
  });

  it('arrays of each primitive type', () => {
    const { jvm } = make();
    const mk = (d: string, n: number): Ref => jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive(d as 'I')), n);
    const check = (d: string, view: (a: Ref) => unknown, ctor: unknown): void => {
      const a = mk(d, 3);
      expect(O.isArray(a)).toBe(true);
      expect(O.arrayLength(a)).toBe(3);
      expect(view(a)).toBeInstanceOf(ctor as new () => unknown);
    };
    check('B', O.bytes, Int8Array);
    check('Z', O.bytes, Int8Array);
    check('C', O.chars, Uint16Array);
    check('S', O.shorts, Int16Array);
    check('I', O.ints, Int32Array);
    check('F', O.floats, Float32Array);
    check('D', O.doubles, Float64Array);
    check('J', O.longs, BigInt64Array);
    const ints = mk('I', 2);
    O.ints(ints)[1] = 42;
    expect(O.ints(ints)[1]).toBe(42);
  });

  it('elements gives the view of any primitive array, and refuses an array of references', () => {
    const { jvm } = make();
    const mk = (d: string, n: number): Ref => jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive(d as 'I')), n);
    const same = (x: ArrayBufferView, y: ArrayBufferView): void => {
      expect(x.constructor).toBe(y.constructor);
      expect([x.buffer, x.byteOffset, x.byteLength]).toEqual([y.buffer, y.byteOffset, y.byteLength]);
    };
    const i = mk('I', 2);
    same(O.elements(i), O.ints(i));
    const a = mk('J', 2);
    same(O.elements(a), O.longs(a));
    const string = jvm.loader.loadBoot('java/lang/String')!;
    const r = jvm.heap.newArray(jvm.loader.arrayOf(string), 2);
    expect(O.isRefArray(r)).toBe(true);
    expect(() => O.elements(r)).toThrow(/references/);
    expect(O.arrayLength(r)).toBe(2);
  });

  it('charAt reads one char of a char array without a view', () => {
    const { jvm } = make();
    const a = jvm.heap.newArray(jvm.loader.arrayOf(jvm.loader.primitive('C')), 3);
    O.chars(a).set([0x41, 0xffff, 0x7a]);
    expect([O.charAt(a, 0), O.charAt(a, 1), O.charAt(a, 2)]).toEqual([0x41, 0xffff, 0x7a]);
  });

  it('refAt and setRefAt on a String[]', () => {
    const { jvm } = make();
    const string = jvm.loader.loadBoot('java/lang/String')!;
    const arr = jvm.heap.newArray(jvm.loader.arrayOf(string), 2);
    expect(O.arrayLength(arr)).toBe(2);
    expect(O.refAt(arr, 0)).toBeNull();
    const s = jvm.heap.newObject(string);
    O.setRefAt(arr, 1, s);
    expect(O.refAt(arr, 1)).toBe(s);
  });
});
