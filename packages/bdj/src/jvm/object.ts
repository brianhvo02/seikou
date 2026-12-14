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
import type { ArrayData, JArray, JValue, Ref } from './values';

/** The class of an object (for an array, its array class). */
export function classOf(o: Ref): JClass {
  return o.klass;
}

/** Reads a boolean, byte, char, short or int field by slot. */
export function getInt(o: Ref, slot: number): number {
  return o.fields[slot] as number;
}

/** Reads a float field by slot. */
export function getFloat(o: Ref, slot: number): number {
  return o.fields[slot] as number;
}

/** Reads a double field by slot. */
export function getDouble(o: Ref, slot: number): number {
  return o.fields[slot] as number;
}

/** Reads a long field by slot. */
export function getLong(o: Ref, slot: number): bigint {
  return o.fields[slot] as bigint;
}

/** Reads a reference field by slot. */
export function getRef(o: Ref, slot: number): Ref | null {
  return o.fields[slot] as Ref | null;
}

/** Writes a boolean, byte, char, short or int field by slot. */
export function setInt(o: Ref, slot: number, v: number): void {
  o.fields[slot] = v;
}

/** Writes a float field by slot. */
export function setFloat(o: Ref, slot: number, v: number): void {
  o.fields[slot] = v;
}

/** Writes a double field by slot. */
export function setDouble(o: Ref, slot: number, v: number): void {
  o.fields[slot] = v;
}

/** Writes a long field by slot. */
export function setLong(o: Ref, slot: number, v: bigint): void {
  o.fields[slot] = v;
}

/** Writes a reference field by slot. */
export function setRef(o: Ref, slot: number, v: Ref | null): void {
  o.fields[slot] = v;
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

/** Writes an instance field from a `JValue`, by the kind its descriptor names. */
export function setValue(o: Ref, f: JField, v: JValue): void {
  switch (f.desc.charCodeAt(0)) {
    case 0x4a: setLong(o, f.slot, v as bigint); break; // J
    case 0x46: setFloat(o, f.slot, v as number); break; // F
    case 0x44: setDouble(o, f.slot, v as number); break; // D
    case 0x4c: // L
    case 0x5b: setRef(o, f.slot, v as Ref | null); break; // [
    default: setInt(o, f.slot, v as number);
  }
}

/** Whether the object is an array. */
export function isArray(o: Ref): boolean {
  return (o as Partial<JArray>).data !== undefined;
}

/** The number of elements of an array. */
export function arrayLength(a: Ref): number {
  return (a as JArray).data.length;
}

/** The elements of a boolean or byte array. */
export function bytes(a: Ref): Int8Array {
  return (a as JArray).data as Int8Array;
}

/** The elements of a char array. */
export function chars(a: Ref): Uint16Array {
  return (a as JArray).data as Uint16Array;
}

/** The elements of a short array. */
export function shorts(a: Ref): Int16Array {
  return (a as JArray).data as Int16Array;
}

/** The elements of an int array. */
export function ints(a: Ref): Int32Array {
  return (a as JArray).data as Int32Array;
}

/** The elements of a float array. */
export function floats(a: Ref): Float32Array {
  return (a as JArray).data as Float32Array;
}

/** The elements of a double array. */
export function doubles(a: Ref): Float64Array {
  return (a as JArray).data as Float64Array;
}

/** The elements of a long array. */
export function longs(a: Ref): BigInt64Array {
  return (a as JArray).data as BigInt64Array;
}

/**
 * The elements of an array whose element type the caller does not know (reflection, Unsafe, System.arraycopy): the
 * typed array of its primitive type, or a plain array of references.
 */
export function elements(a: Ref): ArrayData {
  return (a as JArray).data;
}

/** The element of a reference array at an index. */
export function refAt(a: Ref, i: number): Ref | null {
  return ((a as JArray).data as (Ref | null)[])[i]!;
}

/** Sets the element of a reference array at an index. */
export function setRefAt(a: Ref, i: number, v: Ref | null): void {
  ((a as JArray).data as (Ref | null)[])[i] = v;
}

/** Reads a static field of a class as a `JValue`. */
export function getStatic(c: JClass, f: JField): JValue {
  return c.staticValues[f.slot]!;
}

/** Writes a static field of a class from a `JValue`. */
export function setStatic(c: JClass, f: JField, v: JValue): void {
  c.staticValues[f.slot] = v;
}

/** Adds a static field to a class under construction, holding `initial`, and returns its slot. */
export function declareStatic(c: JClass, initial: JValue): number {
  return c.staticValues.push(initial) - 1;
}

/** The object's monitor, or null before it has one. */
export function monitorOf(o: Ref): Monitor | null {
  return o.monitor;
}

/** Gives the object its monitor (or clears it with null). */
export function setMonitor(o: Ref, m: Monitor | null): void {
  o.monitor = m;
}

/** The data the JVM's natives attached to the object, or null. */
export function nativeData(o: Ref): unknown {
  return o.nativeData;
}

/** Attaches data to the object for the JVM's natives. */
export function setNativeData(o: Ref, v: unknown): void {
  o.nativeData = v;
}
