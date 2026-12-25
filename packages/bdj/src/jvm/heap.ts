/*
 * Original code for Seikou: the object heap of the BD-J virtual machine, over the process's block of memory
 * (store.ts), which its own collector reclaims.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JClass } from './loader';
import type { Jvm } from './jvm';
import { JavaThrowable } from './values';
import type { JArray, JObject, Ref } from './values';
import { CLASSES, U16, U32, U8, allocate, allocateObject, inEmergency } from './store';
import { nativeData, setNativeData } from './object';

/**
 * The identity hash's bits in the header's second word; the top bit is reserved and stays 0 (the collector keeps its
 * marks in a bitmap of its own).
 */
const HASH = 0x7fffffff;

/**
 * Allocates objects, arrays and strings, keeps the string intern table and gives identity hashes. One per JVM, used on
 * the BD-J worker only; the objects live in the process's one block (store.ts), whose collector frees them.
 */
export class Heap {
  private readonly interned = new Map<string, JObject>();
  private hashState = 0x2545f491;
  private stringValueSlot = -1;
  private makingError = false;

  constructor(private readonly jvm: Jvm) {}

  /** A new instance of `cls` with every field at its default; no constructor runs and `cls` is not initialized here. */
  newObject(cls: JClass): JObject {
    const at = allocateObject(cls.classId, true);
    if (at === 0) throw this.outOfMemory();
    return at as Ref;
  }

  /** `cls` is an array class; the caller has checked that `length` is not negative. */
  newArray(cls: JClass, length: number): JArray {
    const at = allocate(cls.classId, length, true);
    if (at === 0) throw this.outOfMemory();
    return at as Ref;
  }

  /**
   * An intrinsic's allocations: what newObject, newArray and newString make, or null when the heap has no room (the
   * next safe point collects). An intrinsic declines then, before it has changed anything, and its bytecode runs:
   * the bytecode's own allocation waits for a collection and tries again before it throws OutOfMemoryError.
   */
  tryNewObject(cls: JClass): JObject | null {
    const at = allocateObject(cls.classId, true);
    return at === 0 ? null : (at as Ref);
  }

  /** newArray, or null when the heap has no room (tryNewObject). */
  tryNewArray(cls: JClass, length: number): JArray | null {
    const at = allocate(cls.classId, length, true);
    return at === 0 ? null : (at as Ref);
  }

  /** newString, or null when the heap has no room (tryNewObject); the char array made before a failure is garbage. */
  tryNewString(s: string): JObject | null {
    const loader = this.jvm.loader;
    const stringClass = this.stringClass();
    const value = this.tryNewArray(loader.arrayOf(loader.primitive('C')), s.length);
    if (value === null) return null;
    const at = (value + 16) >>> 1;
    for (let i = 0; i < s.length; i++) U16[at + i] = s.charCodeAt(i);
    const str = this.tryNewObject(stringClass);
    if (str === null) return null;
    U32[(str + 16 + 8 * this.stringValueSlot) >>> 2] = value;
    return str;
  }

  /**
   * The java.lang.OutOfMemoryError a full heap throws (as a JavaThrowable), made from the block's reserve; the next
   * safe point collects.
   */
  outOfMemory(): JavaThrowable {
    if (this.makingError) throw new Error('the BD-J heap has no room left even for an OutOfMemoryError');
    this.makingError = true;
    try {
      return new JavaThrowable(inEmergency(() => this.jvm.throwNew('java/lang/OutOfMemoryError', 'Java heap space').exception));
    } finally {
      this.makingError = false;
    }
  }

  /**
   * A new java.lang.String holding the UTF-16 code units of `s`. Throws a JS Error when java/lang/String is not on the
   * boot class path.
   */
  newString(s: string): JObject {
    const loader = this.jvm.loader;
    const stringClass = this.stringClass();
    const value = this.newArray(loader.arrayOf(loader.primitive('C')), s.length);
    const at = (value + 16) >>> 1;
    for (let i = 0; i < s.length; i++) U16[at + i] = s.charCodeAt(i);
    const str = this.newObject(stringClass);
    U32[(str + 16 + 8 * this.stringValueSlot) >>> 2] = value;
    return str;
  }

  /** The interned java.lang.String for `s`, made on first use; string literals (`ldc`) resolve to these (§5.1). */
  intern(s: string): JObject {
    let str = this.interned.get(s);
    if (!str) {
      str = this.newString(s);
      this.interned.set(s, str);
      this.internedAdd(str);
    }
    return str;
  }

  /** String.intern: the interned string equal to `str`, which becomes the interned one if there is none yet. */
  internObject(str: JObject): JObject {
    const s = this.jsString(str)!;
    const hit = this.interned.get(s);
    if (hit) return hit;
    this.interned.set(s, str);
    this.internedAdd(str);
    return str;
  }

  /** Every interned string, for the collector's roots. */
  internedStrings(): IterableIterator<JObject> {
    return this.interned.values();
  }

  /** The interned strings in the order they were interned (none ever leaves), for the collector to take whole. */
  private internedRefs = new Uint32Array(1024);
  private internedCount = 0;

  private internedAdd(str: JObject): void {
    if (this.internedCount === this.internedRefs.length) {
      const grown = new Uint32Array(2 * this.internedRefs.length);
      grown.set(this.internedRefs);
      this.internedRefs = grown;
    }
    this.internedRefs[this.internedCount++] = str;
  }

  /** Every interned string as a list of references and how many of it are filled: each a live String this heap keeps. */
  internedList(): { readonly list: Uint32Array; readonly count: number } {
    return { list: this.internedRefs, count: this.internedCount };
  }

  /**
   * Object.clone: a shallow copy, its bytes copied, with no identity hash and no monitor yet; VM data goes along, as
   * HotSpot's injected fields do.
   */
  clone(o: JObject): JObject {
    const id = U32[o >>> 2]!;
    const cls = CLASSES[id]!;
    // the fourth header word is an array's length, but a native-data index for any other object: the copy gets its
    // own entry below, never the original's index
    const length = cls.componentType ? U32[(o >>> 2) + 3]! : 0;
    const at = allocate(id, length, true);
    if (at === 0) throw this.outOfMemory();
    const bytes = cls.componentType ? length * cls.elementBytes : 8 * cls.instanceFields.length;
    U8.copyWithin(at + 16, o + 16, o + 16 + bytes);
    if (!cls.componentType) {
      const data = nativeData(o);
      if (data !== null) setNativeData(at as Ref, data);
    }
    return at as Ref;
  }

  /** The text of a java.lang.String; null for a null reference or a string whose value array is null. */
  jsString(str: JObject | null): string | null {
    if (str === null) return null;
    this.stringClass();
    const value = U32[(str + 16 + 8 * this.stringValueSlot) >>> 2]!;
    if (value === 0) return null;
    const length = U32[(value >>> 2) + 3]!;
    const first = (value + 16) >>> 1;
    let out = '';
    for (let i = 0; i < length; i += 8192) out += String.fromCharCode(...U16.subarray(first + i, first + Math.min(length, i + 8192)));
    return out;
  }

  /**
   * Object.hashCode's identity hash, from a xorshift generator, kept in the object's header once given. Never 0 and 31
   * bits wide, as HotSpot's identity hashes are.
   */
  identityHash(o: JObject): number {
    const w = (o >>> 2) + 1;
    const stored = U32[w]! & HASH;
    if (stored !== 0) return stored;
    let x = this.hashState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.hashState = x;
    const h = x & 0x7fffffff || 1;
    U32[w] = ((U32[w]! & ~HASH) | h) >>> 0;
    return h;
  }

  /** The identity hash the object has been given, or 0 if none yet; never gives one or advances the generator. */
  storedHash(o: JObject): number {
    return U32[(o >>> 2) + 1]! & HASH;
  }

  private stringClass(): JClass {
    const cls = this.jvm.loader.loadBoot('java/lang/String');
    if (!cls) throw new Error('java/lang/String is not on the boot class path');
    if (this.stringValueSlot < 0) this.stringValueSlot = cls.declaredField('value', '[C')!.slot;
    return cls;
  }
}

