/*
 * Original code for Seikou: Java values and objects of the BD-J virtual machine.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { classOf } from './object';

/**
 * A Java value (JVM Specification, Java SE 8, §2.2 to §2.4): int, short, byte, char, boolean, float and double are
 * numbers; long is a bigint; a reference is a Ref or null. A returnAddress (§2.3.3), which `jsr` pushes and `ret`
 * reads, is a number: the bytecode offset to return to.
 */
export type JValue = number | bigint | Ref | null;

/**
 * A reference to a Java object: the object's byte offset in the heap's block of memory (`store.ts`), never 0 and
 * always a multiple of 8. Outside the storage files a null reference is `null`, never 0. Code outside `object.ts`,
 * `heap.ts`, `store.ts` and the interpreter reaches an object's contents only through the accessors of `object.ts`.
 */
export type Ref = number & { readonly __ref: unique symbol };

/** A Java object on the heap (`heap.ts`): a Ref. */
export type JObject = Ref;

/** A Java array (§2.4): a Ref to an object whose elements follow its header. */
export type JArray = Ref;

/**
 * The elements of a primitive array, by component type, as a view of the heap: boolean and byte in Int8Array, char in
 * Uint16Array, short in Int16Array, int in Int32Array, float in Float32Array, double in Float64Array and long in
 * BigInt64Array. A view is made at each call and goes stale when the heap grows: never keep one across an allocation.
 */
export type ArrayData = Int8Array | Uint16Array | Int16Array | Int32Array | Float32Array | Float64Array | BigInt64Array;

/** Carries a Java exception through JS frames (loader and native code) to the interpreter. */
export class JavaThrowable extends Error {
  constructor(readonly obj: JObject) {
    super(classOf(obj).name);
  }
}

/** Default value of a field or array element with this descriptor (§2.3, §2.4): 0, 0n for long, null for references. */
export function defaultValue(desc: string): JValue {
  const c = desc.charCodeAt(0);
  if (c === 0x4a) return 0n; // J
  if (c === 0x4c || c === 0x5b) return null; // L, [
  return 0;
}

/** Whether a descriptor is long or double, which take two local-variable and operand-stack slots (§2.6.1, §2.6.2). */
export const isWide = (desc: string): boolean => desc === 'J' || desc === 'D';
