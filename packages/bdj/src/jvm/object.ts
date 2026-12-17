/*
 * Original code for Seikou: the accessors every read and write of a Java object, array, static field, monitor or
 * native datum goes through.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JClass, JField } from './loader';
import type { Monitor } from './threads';
import type { ArrayData, JValue, Ref } from './values';
import { ARRAY_DATA, CLASSES, DATA_VALUES, F32, F64, I16, I32, I64, I8, STRESS, U16, U32, bindData, bindMonitor, check, enterMonitor, isObject as liveObject, exitMonitor, monitorAt, unbindMonitor, type BlockMonitor } from './store';

/*
 * The layout (collector.ts): a 16-byte header, then 8 bytes a field at `at + 16 + 8 * slot` (an int-like value, a
 * float or a reference in the first 4 bytes, a long or a double in all 8), or an array's elements packed from +16. A
 * reference is stored as its offset, 0 for null.
 */

/**
 * Whether `v`, a value Java code may have made up (read from a field or an array a title wrote), is a live object of
 * a Java class (store.isObject); false for null and for anything that is not a number. A native that reads a value
 * as an object tests it first when a title chose it.
 */
export function isObject(v: JValue | undefined): v is Ref {
  return typeof v === 'number' && liveObject(v);
}

/** The class of an object (for an array, its array class). */
export function classOf(o: Ref): JClass {
  if (STRESS) check(o);
  return CLASSES[U32[o >>> 2]!]!;
}

/** Reads a boolean, byte, char, short or int field by slot. */
export function getInt(o: Ref, slot: number): number {
  if (STRESS) check(o);
  return I32[(o + 16 + 8 * slot) >>> 2]!;
}

/** Reads a float field by slot. */
export function getFloat(o: Ref, slot: number): number {
  if (STRESS) check(o);
  return F32[(o + 16 + 8 * slot) >>> 2]!;
}

/** Reads a double field by slot. */
export function getDouble(o: Ref, slot: number): number {
  if (STRESS) check(o);
  return F64[(o + 16 + 8 * slot) >>> 3]!;
}

/** Reads a long field by slot. */
export function getLong(o: Ref, slot: number): bigint {
  if (STRESS) check(o);
  return I64[(o + 16 + 8 * slot) >>> 3]!;
}

/** Reads a reference field by slot. */
export function getRef(o: Ref, slot: number): Ref | null {
  if (STRESS) check(o);
  const v = U32[(o + 16 + 8 * slot) >>> 2]!;
  return v === 0 ? null : (v as Ref);
}

/** Writes a boolean, byte, char, short or int field by slot. */
export function setInt(o: Ref, slot: number, v: number): void {
  if (STRESS) check(o);
  I32[(o + 16 + 8 * slot) >>> 2] = v;
}

/** Writes a float field by slot. */
export function setFloat(o: Ref, slot: number, v: number): void {
  if (STRESS) check(o);
  F32[(o + 16 + 8 * slot) >>> 2] = v;
}

/** Writes a double field by slot. */
export function setDouble(o: Ref, slot: number, v: number): void {
  if (STRESS) check(o);
  F64[(o + 16 + 8 * slot) >>> 3] = v;
}

/** Writes a long field by slot. */
export function setLong(o: Ref, slot: number, v: bigint): void {
  if (STRESS) check(o);
  I64[(o + 16 + 8 * slot) >>> 3] = v;
}

/**
 * Writes a reference field by slot. In stress mode the value must also be of the field's declared class
 * (checkStored), when the slot is an instance field of the object's class.
 */
export function setRef(o: Ref, slot: number, v: Ref | null): void {
  if (STRESS && v !== null) {
    check(o);
    const f = classOf(o).instanceFields[slot];
    if (f !== undefined) checkStored(f.desc, v);
  }
  writeRef(o, slot, v);
}

/** Writes a reference field by slot, its value tested in stress mode only for life, not class: bytecode's own stores. */
function writeRef(o: Ref, slot: number, v: Ref | null): void {
  if (STRESS) {
    check(o);
    if (v !== null) check(v);
  }
  U32[(o + 16 + 8 * slot) >>> 2] = v === null ? 0 : v;
}

/**
 * Stress mode: throws unless reference `v`, stored where descriptor `desc` is declared (a field, or an array's
 * elements), is of that class as verified code would have it: by name, against the object's class, its superclasses
 * and interfaces, an interface (or a name no loaded class but interfaces has, or none has) taking any reference, as
 * the verifier treats one. What TypeScript stores reaches verified code, which trusts the declared class
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.1a (b)); bytecode's own stores are the
 * verifier's to prove (putValue).
 */
export function checkStored(desc: string, v: Ref): void {
  check(v);
  const c = classOf(v);
  if (!storable(c, desc)) throw new Error(`a reference of class ${c.name} stored where ${desc} is declared`);
}

/** Whether an object of class `c` may be stored where `desc` is declared (checkStored). */
function storable(c: JClass, desc: string): boolean {
  let a = c;
  let i = 0;
  while (desc.charCodeAt(i) === 0x5b) {
    if (a.componentType === null) return false;
    a = a.componentType;
    i++;
    if (a.isPrimitive) return desc.length === i + 1 && a.descriptor === desc[i];
  }
  if (desc.charCodeAt(i) !== 0x4c) return false;
  const name = desc.slice(i + 1, -1);
  if (name === 'java/lang/Object') return true;
  for (let s: JClass | null = a; s !== null; s = s.superClass) if (s.name === name) return true;
  for (const x of a.allInterfaces()) if (x.name === name) return true;
  for (const k of CLASSES) if (k !== undefined && k.name === name && !k.isInterface) return false;
  return true;
}

/** Reads an instance field as a `JValue`, by the kind its descriptor names. */
export function getValue(o: Ref, f: JField): JValue {
  switch (f.desc.charCodeAt(0)) {
    case 0x4a: return getLong(o, f.slot); // J
    case 0x46: return getFloat(o, f.slot); // F
    case 0x44: return getDouble(o, f.slot); // D
    case 0x4c: // L
    case 0x5b: return getRef(o, f.slot); // [
    default: return getInt(o, f.slot);
  }
}

/**
 * Writes an instance field from a `JValue`, by the kind its descriptor names; in stress mode a reference must be of
 * the field's declared class (checkStored).
 */
export function setValue(o: Ref, f: JField, v: JValue): void {
  if (STRESS && v !== null && (f.desc.charCodeAt(0) === 0x4c || f.desc.charCodeAt(0) === 0x5b)) checkStored(f.desc, v as Ref);
  putValue(o, f, v);
}

/** Writes an instance field from a `JValue` as setValue does, but with no test of a reference's class: bytecode's putfield and putstatic, which the verifier proves. */
export function putValue(o: Ref, f: JField, v: JValue): void {
  switch (f.desc.charCodeAt(0)) {
    case 0x4a: setLong(o, f.slot, v as bigint); break; // J
    case 0x46: setFloat(o, f.slot, v as number); break; // F
    case 0x44: setDouble(o, f.slot, v as number); break; // D
    case 0x4c: // L
    case 0x5b: writeRef(o, f.slot, v as Ref | null); break; // [
    default: setInt(o, f.slot, v as number);
  }
}

/** Whether the object is an array. */
export function isArray(o: Ref): boolean {
  return classOf(o).componentType !== null;
}

/** The number of elements of an array. */
export function arrayLength(a: Ref): number {
  if (STRESS) check(a);
  return U32[(a >>> 2) + 3]!;
}

/** The elements of a boolean or byte array: a view of the heap made now, stale once anything allocates. */
export function bytes(a: Ref): Int8Array {
  if (STRESS) check(a);
  const at = a + 16;
  return I8.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The elements of a char array: a view of the heap made now, stale once anything allocates. */
export function chars(a: Ref): Uint16Array {
  if (STRESS) check(a);
  const at = (a + 16) >>> 1;
  return U16.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The elements of a short array: a view of the heap made now, stale once anything allocates. */
export function shorts(a: Ref): Int16Array {
  if (STRESS) check(a);
  const at = (a + 16) >>> 1;
  return I16.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The elements of an int array: a view of the heap made now, stale once anything allocates. */
export function ints(a: Ref): Int32Array {
  if (STRESS) check(a);
  const at = (a + 16) >>> 2;
  return I32.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The elements of a float array: a view of the heap made now, stale once anything allocates. */
export function floats(a: Ref): Float32Array {
  if (STRESS) check(a);
  const at = (a + 16) >>> 2;
  return F32.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The elements of a double array: a view of the heap made now, stale once anything allocates. */
export function doubles(a: Ref): Float64Array {
  if (STRESS) check(a);
  const at = (a + 16) >>> 3;
  return F64.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The elements of a long array: a view of the heap made now, stale once anything allocates. */
export function longs(a: Ref): BigInt64Array {
  if (STRESS) check(a);
  const at = (a + 16) >>> 3;
  return I64.subarray(at, at + U32[(a >>> 2) + 3]!);
}

/** The char at index `i` of a char array (the caller has checked the index): a string's char without a view. */
export function charAt(a: Ref, i: number): number {
  if (STRESS) check(a);
  return U16[((a + 16) >>> 1) + i]!;
}

/** Whether the array's elements are references (its component type is a class or an array class). */
export function isRefArray(a: Ref): boolean {
  return !classOf(a).componentType!.isPrimitive;
}

/**
 * The elements of a primitive array whose element type the caller does not know (reflection, Unsafe,
 * System.arraycopy): the view of its primitive type, made now. Throws for an array of references, whose elements are
 * read with refAt and written with setRefAt.
 */
export function elements(a: Ref): ArrayData {
  const component = classOf(a).componentType!;
  switch (component.descriptor) {
    case 'Z':
    case 'B': return bytes(a);
    case 'C': return chars(a);
    case 'S': return shorts(a);
    case 'I': return ints(a);
    case 'F': return floats(a);
    case 'D': return doubles(a);
    case 'J': return longs(a);
    default: throw new Error(`elements of ${classOf(a).name}, an array of references`);
  }
}

/** The element of a reference array at an index. */
export function refAt(a: Ref, i: number): Ref | null {
  if (STRESS) check(a);
  const v = U32[((a + 16) >>> 2) + i]!;
  return v === 0 ? null : (v as Ref);
}

/**
 * Writes an element of a reference array as setRefAt does, with no test of the value's class: a store Java asked for
 * whose class its own rule has tested (Unsafe's put, which counts or refuses one of another class itself).
 */
export function putRefAt(a: Ref, i: number, v: Ref | null): void {
  if (STRESS) {
    check(a);
    if (v !== null) check(v);
  }
  U32[((a + 16) >>> 2) + i] = v === null ? 0 : v;
}

/** Sets the element of a reference array at an index; in stress mode the value must be of the array's component class (checkStored). */
export function setRefAt(a: Ref, i: number, v: Ref | null): void {
  if (STRESS) {
    check(a);
    if (v !== null) checkStored(classOf(a).componentType!.descriptor, v);
  }
  U32[((a + 16) >>> 2) + i] = v === null ? 0 : v;
}

/** Reads a static field of a class as a `JValue`. */
export function getStatic(c: JClass, f: JField): JValue {
  const s = c.statics as Ref;
  return getValue(s, f);
}

/** Writes a static field of a class from a `JValue`; in stress mode a reference must be of its declared class (checkStored). */
export function setStatic(c: JClass, f: JField, v: JValue): void {
  setValue(c.statics as Ref, f, v);
}

/** Writes a static field as setStatic does, with no test of a reference's class: bytecode's putstatic (putValue). */
export function putStatic(c: JClass, f: JField, v: JValue): void {
  putValue(c.statics as Ref, f, v);
}

/**
 * Adds a static field of descriptor `desc` to a class and returns its slot, which holds the field's default (zero or
 * null) once the statics object is made; a reference field's slot is one the collector traces. Statics are laid out
 * while the class is made, before its statics object exists, and never after (JClass.addStatic throws then).
 */
export function declareStatic(c: JClass, desc: string): number {
  const k = desc.charCodeAt(0);
  return c.addStatic(k === 0x4c || k === 0x5b); // L [
}

/** The object's monitor, or null before it has one. */
export function monitorOf(o: Ref): BlockMonitor | null {
  if (STRESS) check(o);
  return monitorAt(o);
}

/**
 * Gives the object a monitor in the state of `m` (or clears it with null): its owner and count are copied into the
 * block's monitor table, its entry and wait sets kept. Throws a RangeError when the heap has no room for it.
 */
export function setMonitor(o: Ref, m: Monitor | null): void {
  if (STRESS) check(o);
  unbindMonitor(o);
  if (m !== null && !bindMonitor(o, m)) throw new RangeError('the heap has no room for a monitor');
}

/**
 * monitorenter's common case for the thread whose token (JThread.token) is `token`: takes `o`'s monitor when it is
 * free, or enters it again when the thread holds it, and answers 1; 0 when another thread holds it; -1 when `o` has
 * no monitor yet and the heap has no room for one; -2 when the thread has entered it as many times as its count holds.
 */
export function tryEnterMonitor(o: Ref, token: number): number {
  if (STRESS) check(o);
  return enterMonitor(o, token);
}

/**
 * monitorexit's common case for the thread whose token is `token`: leaves `o`'s monitor once and answers 1 (freeing it
 * at its last entry when no thread may wait for it); 0 when the thread does not hold it; 2, changing nothing, when the
 * last entry's release must hand the monitor on (the scheduler's to do).
 */
export function tryExitMonitor(o: Ref, token: number): number {
  if (STRESS) check(o);
  return exitMonitor(o, token);
}

/** The data the JVM's natives attached to the object, or null. */
export function nativeData(o: Ref): unknown {
  if (STRESS) check(o);
  if (CLASSES[U32[o >>> 2]!]!.elementBytes > 0) return ARRAY_DATA.get(o) ?? null;
  const i = U32[(o >>> 2) + 3]!;
  return i === 0 ? null : (DATA_VALUES[i] ?? null);
}

/** Attaches data to the object for the JVM's natives. */
export function setNativeData(o: Ref, v: unknown): void {
  if (STRESS) check(o);
  const none = v === null || v === undefined;
  if (CLASSES[U32[o >>> 2]!]!.elementBytes > 0) {
    if (none) ARRAY_DATA.delete(o);
    else ARRAY_DATA.set(o, v);
  } else bindData(o, none ? undefined : v);
}
