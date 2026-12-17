/*
 * sun.misc.Unsafe natives of the BD-J virtual machine.
 *
 * The addressing scheme follows DoppioJVM's src/natives/sun_misc.ts (MIT; see packages/bdj/NOTICE): a field's offset
 * is its slot, an array element's offset is its index (base offset 0, index scale 1), and staticFieldBase is a plain
 * Object standing for the class's statics (getFieldInfo, staticFieldBase). Off-heap memory is a map of malloc'd
 * blocks (allocateMemory, freeMemory, getByte(J), putLong(JJ)...).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { ThrowResult, refused as refusedBy } from '../interpreter';
import { foreignCaller, storeFits } from '../boundary';
import type { NativeResult } from '../interpreter';
import { externalName, retrying } from '../loader';
import type { JClass, JField } from '../loader';
import type { Jvm } from '../jvm';
import { arrayLength, bytes as byteArrayView, elements, getStatic, getValue, monitorOf, nativeData, putRefAt, putStatic, putValue, refAt, setNativeData, classOf } from '../object';
import { JThread } from '../threads';
import type { JArray, JObject, JValue } from '../values';
import type { NativeContext, NativeTable } from './index';
import { classFileBytes, mirroredClass } from './lang';
import { internalName, jsStr, none, withMonitor } from './util';

/** The nativeData of a staticFieldBase object. */
class StaticBase {
  constructor(readonly cls: JClass) {}
}

interface Block {
  readonly base: bigint;
  readonly view: DataView;
}

/** The object Unsafe.staticFieldBase returns for a class: static field offsets are relative to it. */
export function staticFieldBase(jvm: Jvm, cls: JClass): JObject {
  const base = jvm.heap.newObject(jvm.bootClass('java/lang/Object'));
  setNativeData(base, new StaticBase(cls));
  return base;
}

/** The static field of `cls` in a slot (a static offset is a slot of the class's statics), or undefined. */
function staticFieldAt(cls: JClass, slot: number): JField | undefined {
  for (const f of cls.declaredFields) if (f.isStatic && f.slot === slot) return f;
  return undefined;
}

/** Whether `i` is a whole number from 0 up to, not including, `n`. */
function inRange(i: number, n: number): boolean {
  return i >>> 0 === i && i < n;
}

/** Whether a field holds a reference (its descriptor names a class or an array). */
function holdsRef(f: JField): boolean {
  const c = f.desc.charCodeAt(0);
  return c === 0x4c || c === 0x5b; // L [
}

/**
 * The refusal of an access outside the object or memory it names, or of a kind the place does not hold (a reference
 * read or written as a primitive or the other way round): java.lang.InternalError naming Unsafe and the offset.
 */
function refused(jvm: Jvm, what: 'offset' | 'address', offset: JValue): ThrowResult {
  return jvm.throwNew('java/lang/InternalError', `Unsafe: bad ${what} ${String(offset)}`);
}

/**
 * The field an access of kind `k` at `slot` of `obj`, of class `cls`, names: an instance field of its class (an
 * instance offset is the field's slot), or a static field of the class a staticFieldBase object stands for; undefined
 * when there is none, or when one holds a reference and `k` is not 'L', or the other way round.
 */
function fieldAt(obj: JObject, cls: JClass, slot: number, k: Kind): { readonly f: JField; readonly statics: JClass | null } | undefined {
  const base = nativeData(obj);
  const statics = base instanceof StaticBase ? base.cls : null;
  // a negative, fractional or too large slot is no index of the list
  const f = statics !== null ? staticFieldAt(statics, slot) : cls.instanceFields[slot];
  if (f === undefined || holdsRef(f) !== (k === 'L')) return undefined;
  return { f, statics };
}

/** Off-heap blocks per VM. */
const memories = new WeakMap<Jvm, { blocks: Map<bigint, Block>; next: bigint }>();

function memory(jvm: Jvm): { blocks: Map<bigint, Block>; next: bigint } {
  let m = memories.get(jvm);
  if (!m) memories.set(jvm, (m = { blocks: new Map(), next: 0x10000n }));
  return m;
}

/** The off-heap block holding `size` bytes at `address`, and the offset of the address in it. */
export function offHeap(jvm: Jvm, address: bigint, size: number): { view: DataView; offset: number } | null {
  for (const b of memory(jvm).blocks.values()) {
    if (address >= b.base && address + BigInt(size) <= b.base + BigInt(b.view.byteLength)) return { view: b.view, offset: Number(address - b.base) };
  }
  return null;
}

type Kind = 'Z' | 'B' | 'C' | 'S' | 'I' | 'J' | 'F' | 'D' | 'L';
const SIZES: Readonly<Record<Kind, number>> = { Z: 1, B: 1, C: 2, S: 2, I: 4, J: 8, F: 4, D: 8, L: 8 };

function readView(v: DataView, o: number, k: Kind): JValue {
  switch (k) {
    case 'Z':
    case 'B':
      return v.getInt8(o);
    case 'C':
      return v.getUint16(o, true);
    case 'S':
      return v.getInt16(o, true);
    case 'I':
      return v.getInt32(o, true);
    case 'J':
    case 'L':
      return v.getBigInt64(o, true);
    case 'F':
      return v.getFloat32(o, true);
    case 'D':
      return v.getFloat64(o, true);
  }
}

function writeView(v: DataView, o: number, k: Kind, x: JValue): void {
  switch (k) {
    case 'Z':
    case 'B':
      return v.setInt8(o, x as number);
    case 'C':
      return v.setUint16(o, x as number, true);
    case 'S':
      return v.setInt16(o, x as number, true);
    case 'I':
      return v.setInt32(o, x as number, true);
    case 'J':
    case 'L':
      return v.setBigInt64(o, x as bigint, true);
    case 'F':
      return v.setFloat32(o, x as number, true);
    case 'D':
      return v.setFloat64(o, x as number, true);
  }
}

/** A byte[] read as a wider type (Unsafe.getLong on a byte array), little-endian like x86. */
function byteView(a: JArray): DataView {
  const d = byteArrayView(a);
  return new DataView(d.buffer, d.byteOffset, d.byteLength);
}

/**
 * The element index an access of kind `k` at `offset` of array `a`, whose component type is `component`, names (a
 * byte[] or boolean[] read or written as a wider type takes as many bytes from the index on), or -1 when the access
 * does not lie wholly inside the array's elements, or is a reference access of a primitive array or the other way round.
 */
function arrayIndex(a: JArray, component: JClass, offset: JValue, k: Kind): number {
  const i = Number(offset);
  const n = arrayLength(a);
  if (!component.isPrimitive) return k === 'L' && inRange(i, n) ? i : -1;
  if (k === 'L') return -1;
  const d = component.descriptor;
  return inRange(i, SIZES[k] > 1 && (d === 'B' || d === 'Z') ? n - SIZES[k] + 1 : n) ? i : -1;
}

function get(jvm: Jvm, o: JValue, offset: bigint, k: Kind): JValue | ThrowResult {
  if (o === null) {
    const b = typeof offset === 'bigint' ? offHeap(jvm, offset, SIZES[k]) : null;
    if (!b) return refused(jvm, 'address', offset);
    return readView(b.view, b.offset, k);
  }
  const obj = o as JObject;
  // undefined for what is not a Java object (a forged reference to a table, say)
  const cls = classOf(obj) as JClass | undefined;
  if (cls === undefined) return refused(jvm, 'offset', offset);
  if (cls.componentType) {
    const a = obj as JArray;
    const i = arrayIndex(a, cls.componentType, offset, k);
    if (i < 0) return refused(jvm, 'offset', offset);
    if (k === 'L') return refAt(a, i);
    const d = elements(a);
    if (d instanceof Int8Array && SIZES[k] > 1) return readView(byteView(a), i, k);
    return d[i]!;
  }
  const at = fieldAt(obj, cls, Number(offset), k);
  if (at === undefined) return refused(jvm, 'offset', offset);
  return at.statics !== null ? getStatic(at.statics, at.f) : getValue(obj, at.f);
}

/**
 * Whether reference `v` may be stored where `desc` is declared (a field of `holder`'s), or into an array of
 * `component`: the value's class tested as verified code would have it (boundary.ts storeFits). A value of another
 * class is a refusal, VerifyError when the JVM verifies; under `count` it is counted and stored, as under `off`.
 */
function wrongStore(jvm: Jvm, holder: JClass, desc: string | null, component: JClass | null, v: JValue): ThrowResult | null {
  if (jvm.verify === 'off' || storeFits(jvm, holder.loader, desc, component, v)) return null;
  if (!refusedBy(jvm, 'verify', 'unsafe-store-class', holder)) return null;
  return jvm.throwNew('java/lang/VerifyError', `Unsafe: a reference of another class stored into ${component !== null ? `an array of ${component.name}` : `a field of type ${desc}`}`);
}

function put(jvm: Jvm, o: JValue, offset: bigint, k: Kind, v: JValue): undefined | ThrowResult {
  if (o === null) {
    const b = typeof offset === 'bigint' ? offHeap(jvm, offset, SIZES[k]) : null;
    if (!b) return refused(jvm, 'address', offset);
    writeView(b.view, b.offset, k, v);
    return undefined;
  }
  const obj = o as JObject;
  const cls = classOf(obj) as JClass | undefined;
  if (cls === undefined) return refused(jvm, 'offset', offset);
  if (cls.componentType) {
    const a = obj as JArray;
    const i = arrayIndex(a, cls.componentType, offset, k);
    if (i < 0) return refused(jvm, 'offset', offset);
    if (k === 'L') {
      const wrong = wrongStore(jvm, cls, null, cls.componentType, v);
      if (wrong !== null) return wrong;
      // its class tested above, as this rule has it: the store's own test of class is not made again
      putRefAt(a, i, v as JObject | null);
      return undefined;
    }
    const d = elements(a);
    if (d instanceof Int8Array && SIZES[k] > 1) writeView(byteView(a), i, k, v);
    else (d as unknown as JValue[])[i] = v;
    return undefined;
  }
  const at = fieldAt(obj, cls, Number(offset), k);
  if (at === undefined) return refused(jvm, 'offset', offset);
  if (k === 'L') {
    const wrong = wrongStore(jvm, at.f.cls, at.f.desc, null, v);
    if (wrong !== null) return wrong;
  }
  // a reference's class tested above, as this rule has it
  if (at.statics !== null) putStatic(at.statics, at.f, v);
  else putValue(obj, at.f, v);
  return undefined;
}

function cas(jvm: Jvm, o: JValue, offset: JValue, k: Kind, expected: JValue, x: JValue): number | ThrowResult {
  const now = get(jvm, o, offset as bigint, k);
  if (now instanceof ThrowResult) return now;
  if (now !== expected) return 0;
  return put(jvm, o, offset as bigint, k, x) ?? 1;
}

/** A field's offset is its slot in the object's fields or the class's statics. */
function fieldSlot(ctx: NativeContext, f: JValue): bigint {
  return BigInt(ctx.jvm.getField(f as JObject, 'slot', 'I') as number);
}

function accessors(): Record<string, (ctx: NativeContext, ...a: JValue[]) => NativeResult> {
  const out: Record<string, (ctx: NativeContext, ...a: JValue[]) => NativeResult> = {};
  const types: [string, Kind, string][] = [
    ['Boolean', 'Z', 'Z'],
    ['Byte', 'B', 'B'],
    ['Char', 'C', 'C'],
    ['Short', 'S', 'S'],
    ['Int', 'I', 'I'],
    ['Long', 'J', 'J'],
    ['Float', 'F', 'F'],
    ['Double', 'D', 'D'],
    ['Object', 'L', 'Ljava/lang/Object;'],
  ];
  for (const [name, k, d] of types) {
    const getter = (ctx: NativeContext, _self: JValue, o: JValue, off: JValue): NativeResult => get(ctx.jvm, o, off as bigint, k);
    const setter = (ctx: NativeContext, _self: JValue, o: JValue, off: JValue, v: JValue): NativeResult => put(ctx.jvm, o, off as bigint, k, v);
    out[`sun/misc/Unsafe.get${name}(Ljava/lang/Object;J)${d}`] = getter;
    out[`sun/misc/Unsafe.get${name}Volatile(Ljava/lang/Object;J)${d}`] = getter;
    out[`sun/misc/Unsafe.put${name}(Ljava/lang/Object;J${d})V`] = setter;
    out[`sun/misc/Unsafe.put${name}Volatile(Ljava/lang/Object;J${d})V`] = setter;
    if (k === 'I' || k === 'J' || k === 'L') out[`sun/misc/Unsafe.putOrdered${name}(Ljava/lang/Object;J${d})V`] = setter;
    if (k !== 'Z' && k !== 'L') {
      out[`sun/misc/Unsafe.get${name}(J)${d}`] = (ctx, _self, addr) => get(ctx.jvm, null, addr as bigint, k);
      out[`sun/misc/Unsafe.put${name}(J${d})V`] = (ctx, _self, addr, v) => put(ctx.jvm, null, addr as bigint, k, v);
    }
  }
  return out;
}

/**
 * Registers the sun.misc.Unsafe natives: field, array and off-heap accessors (volatile and ordered forms are the plain
 * ones, since green threads never run in parallel), compare-and-swap, offsets, memory blocks, park and unpark, class
 * definition and allocation, on the addressing scheme above.
 */
export function registerUnsafeNatives(table: NativeTable): void {
  table.register(callerTested(accessors()));
  table.register(callerTested({
    'sun/misc/Unsafe.registerNatives()V': none,
    'sun/misc/Unsafe.getAddress(J)J': (ctx, _self, addr) => get(ctx.jvm, null, addr as bigint, 'J'),
    'sun/misc/Unsafe.putAddress(JJ)V': (ctx, _self, addr, v) => put(ctx.jvm, null, addr as bigint, 'J', v),
    'sun/misc/Unsafe.compareAndSwapInt(Ljava/lang/Object;JII)Z': (ctx, _self, o, off, e, x) => cas(ctx.jvm, o, off, 'I', e, x),
    'sun/misc/Unsafe.compareAndSwapLong(Ljava/lang/Object;JJJ)Z': (ctx, _self, o, off, e, x) => cas(ctx.jvm, o, off, 'J', e, x),
    'sun/misc/Unsafe.compareAndSwapObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z': (ctx, _self, o, off, e, x) =>
      cas(ctx.jvm, o, off, 'L', e, x),
    'sun/misc/Unsafe.objectFieldOffset(Ljava/lang/reflect/Field;)J': (ctx, _self, f) => fieldSlot(ctx, f),
    'sun/misc/Unsafe.staticFieldOffset(Ljava/lang/reflect/Field;)J': (ctx, _self, f) => fieldSlot(ctx, f),
    'sun/misc/Unsafe.staticFieldBase(Ljava/lang/reflect/Field;)Ljava/lang/Object;': (ctx, _self, f) =>
      staticFieldBase(ctx.jvm, mirroredClass(ctx.jvm.getField(f as JObject, 'clazz', 'Ljava/lang/Class;'))),
    'sun/misc/Unsafe.arrayBaseOffset(Ljava/lang/Class;)I': () => 0,
    'sun/misc/Unsafe.arrayIndexScale(Ljava/lang/Class;)I': () => 1,
    'sun/misc/Unsafe.addressSize()I': () => 8,
    'sun/misc/Unsafe.pageSize()I': () => 4096,
    'sun/misc/Unsafe.allocateMemory(J)J': (ctx, _self, size) => {
      const n = Number(size as bigint);
      if (n < 0) return ctx.jvm.throwNew('java/lang/IllegalArgumentException');
      const mem = memory(ctx.jvm);
      const base = mem.next;
      mem.next += BigInt((n + 15) & ~15) + 16n;
      mem.blocks.set(base, { base, view: new DataView(new ArrayBuffer(n)) });
      return base;
    },
    'sun/misc/Unsafe.reallocateMemory(JJ)J': (ctx, _self, addr, size) => {
      const mem = memory(ctx.jvm);
      const n = Number(size as bigint);
      const old = mem.blocks.get(addr as bigint);
      const base = mem.next;
      mem.next += BigInt((n + 15) & ~15) + 16n;
      const view = new DataView(new ArrayBuffer(n));
      if (old) {
        new Uint8Array(view.buffer).set(new Uint8Array(old.view.buffer, 0, Math.min(n, old.view.byteLength)));
        mem.blocks.delete(addr as bigint);
      }
      mem.blocks.set(base, { base, view });
      return base;
    },
    'sun/misc/Unsafe.freeMemory(J)V': (ctx, _self, addr) => {
      memory(ctx.jvm).blocks.delete(addr as bigint);
      return undefined;
    },
    'sun/misc/Unsafe.setMemory(Ljava/lang/Object;JJB)V': (ctx, _self, o, off, bytes, value) => {
      for (let i = 0n; i < (bytes as bigint); i++) {
        const r = put(ctx.jvm, o, (off as bigint) + i, 'B', value);
        if (r !== undefined) return r;
      }
      return undefined;
    },
    'sun/misc/Unsafe.copyMemory(Ljava/lang/Object;JLjava/lang/Object;JJ)V': (ctx, _self, src, so, dst, d0, bytes) => {
      const n = Number(bytes as bigint);
      const tmp: JValue[] = [];
      for (let i = 0; i < n; i++) {
        const v = get(ctx.jvm, src, (so as bigint) + BigInt(i), 'B');
        if (v instanceof ThrowResult) return v;
        tmp.push(v);
      }
      for (let i = 0; i < n; i++) {
        const r = put(ctx.jvm, dst, (d0 as bigint) + BigInt(i), 'B', tmp[i]!);
        if (r !== undefined) return r;
      }
      return undefined;
    },
    'sun/misc/Unsafe.ensureClassInitialized(Ljava/lang/Class;)V': (ctx, _self, c) => {
      if (c === null) return ctx.jvm.throwNew('java/lang/NullPointerException');
      return ctx.jvm.withInit(ctx.thread, mirroredClass(c), () => undefined);
    },
    'sun/misc/Unsafe.shouldBeInitialized(Ljava/lang/Class;)Z': (_ctx, _self, c) => (mirroredClass(c).state === 'initialized' ? 0 : 1),
    'sun/misc/Unsafe.allocateInstance(Ljava/lang/Class;)Ljava/lang/Object;': (ctx, _self, c) => {
      const cls = mirroredClass(c);
      if (cls.isInterface || cls.componentType || cls.isPrimitive || cls.access & 0x0400) {
        return ctx.jvm.throwNew('java/lang/InstantiationException', externalName(cls.name));
      }
      return ctx.jvm.withInit(ctx.thread, cls, () => ctx.jvm.heap.newObject(cls));
    },
    'sun/misc/Unsafe.defineClass(Ljava/lang/String;[BIILjava/lang/ClassLoader;Ljava/security/ProtectionDomain;)Ljava/lang/Class;': (
      ctx,
      _self,
      name,
      b,
      off,
      len,
      loader,
      pd,
    ) => {
      if (b === null) return ctx.jvm.throwNew('java/lang/NullPointerException');
      const data = byteArrayView(b as JArray);
      const start = off as number;
      const count = len as number;
      // the bytes must lie inside the array, as GetByteArrayRegion requires
      if (!inRange(start, data.length + 1) || !inRange(count, data.length - start + 1)) {
        return ctx.jvm.throwNew('java/lang/ArrayIndexOutOfBoundsException', `Unsafe: bad offset ${start} or length ${count}`);
      }
      const bytes = classFileBytes(ctx.jvm, b as JArray, start, count);
      const internal = name === null ? ctx.jvm.loader.className(bytes) : internalName(jsStr(ctx.jvm, name));
      return retrying(() => ctx.jvm.mirror(ctx.jvm.loader.defineAtRunTime(internal, bytes, loader as JObject | null, pd as JObject | null, true)));
    },
    'sun/misc/Unsafe.defineAnonymousClass(Ljava/lang/Class;[B[Ljava/lang/Object;)Ljava/lang/Class;': (ctx, _self, host, b, patches) => {
      if (host === null || b === null) return ctx.jvm.throwNew('java/lang/NullPointerException');
      const bytes = classFileBytes(ctx.jvm, b as JArray, 0, arrayLength(b as JArray));
      const p = patches === null ? null : Array.from({ length: arrayLength(patches as JArray) }, (_, i) => refAt(patches as JArray, i));
      return retrying(() => ctx.jvm.mirror(ctx.jvm.loader.defineAnonymous(mirroredClass(host), bytes, p)));
    },
    'sun/misc/Unsafe.throwException(Ljava/lang/Throwable;)V': (ctx, _self, e) =>
      e === null ? ctx.jvm.throwNew('java/lang/NullPointerException') : new ThrowResult(e as JObject),
    'sun/misc/Unsafe.park(ZJ)V': (ctx, _self, absolute, time) => ctx.jvm.threads.park(ctx.thread, absolute !== 0, time as bigint),
    'sun/misc/Unsafe.unpark(Ljava/lang/Object;)V': (ctx, _self, thread) => {
      const t = thread === null ? null : nativeData(thread as JObject);
      if (t instanceof JThread && t.state !== 'terminated') ctx.jvm.threads.unpark(t);
      return undefined;
    },
    'sun/misc/Unsafe.monitorEnter(Ljava/lang/Object;)V': (ctx, _self, o) =>
      o === null ? ctx.jvm.throwNew('java/lang/NullPointerException') : withMonitor(ctx.jvm, ctx.thread, o as JObject, none),
    'sun/misc/Unsafe.monitorExit(Ljava/lang/Object;)V': (ctx, _self, o) => {
      ctx.jvm.threads.monitorExit(ctx.thread, o as JObject);
      return undefined;
    },
    'sun/misc/Unsafe.tryMonitorEnter(Ljava/lang/Object;)Z': (ctx, _self, o) => {
      const m = monitorOf(o as JObject);
      if (m && m.owner !== null && m.owner !== ctx.thread) return 0;
      return ctx.jvm.threads.monitorEnter(ctx.thread, o as JObject) ? 1 : 0;
    },
    'sun/misc/Unsafe.getLoadAverage([DI)I': () => -1,
    'sun/misc/Unsafe.fullFence()V': none,
    'sun/misc/Unsafe.loadFence()V': none,
    'sun/misc/Unsafe.storeFence()V': none,
  }));
}

type UnsafeNative = (ctx: NativeContext, ...a: JValue[]) => NativeResult;

/**
 * Each of `natives` behind the caller test (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.7):
 * Unsafe reaches memory with no test of class, so a caller that is not the class library's (boundary.ts
 * foreignCaller: reflection passed over) is a refusal of kind `access`, IllegalAccessError when the JVM verifies, and
 * counted only under `count`. Under `off` no test is made, nor for a lambda form's call (NativeContext.library),
 * whose member of Unsafe was tested when it was resolved (invoke.ts unsafeMember).
 */
function callerTested(natives: Record<string, UnsafeNative>): Record<string, UnsafeNative> {
  const out: Record<string, UnsafeNative> = {};
  for (const [key, fn] of Object.entries(natives)) {
    out[key] = (ctx, a0, a1, a2, a3, a4, a5, a6) => {
      const jvm = ctx.jvm;
      if (jvm.verify !== 'off' && ctx.library !== true) {
        const caller = foreignCaller(jvm, ctx.thread, ctx.method);
        if (caller !== null && refusedBy(jvm, 'access', 'unsafe-caller', caller)) {
          return jvm.throwNew('java/lang/IllegalAccessError', `Unsafe called from ${externalName(caller.name)}, a class outside the class library`);
        }
      }
      return fn(ctx, a0!, a1!, a2!, a3!, a4!, a5!, a6!);
    };
  }
  return out;
}
