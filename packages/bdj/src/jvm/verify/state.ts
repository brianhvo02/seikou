/*
 * Original code for Seikou: the types the bytecode verifier gives a local variable or an operand stack slot, how two
 * of them merge where paths meet, and whether a value of one may be used as a class. Written from the Java Virtual
 * Machine Specification, Java SE 8 edition (4.10.1.2 for assignability, 4.10.2.2 for the merge), only; no other
 * virtual machine's source was read, copied or paraphrased.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * A slot's type is one 32-bit word. The plain ones are small numbers; three kinds carry a payload under a tag:
 * a reference to a class (the payload is the class's index in the ClassTable of the verification), an object made by
 * `new` and not yet initialised (the pc of that `new`), and a return address (the pc its subroutine starts at).
 *
 * A reference's class is a name, not a loaded class: `new`, a field's or a method's descriptor and a checkcast give a
 * name without loading anything, as the method's own loader would resolve it. A class is looked up only where an
 * answer depends on it: a merge of two different classes, and an assignment to a class that is neither the value's
 * own nor Object. An array type is its descriptor (`[I`, `[Ljava/lang/String;`) and is taken apart here; only its
 * element class is ever looked up.
 *
 * An interface is Object to the verifier (inference cannot name the interfaces a merged value implements): anything
 * is assignable to an interface, and an interface merges with any other class to Object.
 *
 * An opaque class (ClassInfo.opaque: one that can never be loaded, which only facts made from jars answer) has no
 * instances, so a value of its type can only be null and is treated as null is: assignable to every reference type,
 * and merging with another class to that class. Only null or a value of an opaque class is assignable to it, which
 * is what keeps the type empty.
 */

import type { ClassFacts, ClassInfo } from './types';

/** An unusable value: nothing may be done with it but overwrite it or move it on the stack. */
export const T_TOP = 0;
/** An int (boolean, byte, char and short are ints to the verifier). */
export const T_INT = 1;
/** A float. */
export const T_FLOAT = 2;
/** The first slot of a long; the next slot is T_LONG2. */
export const T_LONG = 3;
/** The second slot of a long. */
export const T_LONG2 = 4;
/** The first slot of a double; the next slot is T_DOUBLE2. */
export const T_DOUBLE = 5;
/** The second slot of a double. */
export const T_DOUBLE2 = 6;
/** The null reference: assignable to every class. */
export const T_NULL = 7;
/** `this` in a constructor before the constructor of its class or superclass was called. */
export const T_UNINIT_THIS = 8;

const TAG_MASK = 0x70000000;
const TAG_CLASS = 0x10000000;
const TAG_UNINIT = 0x20000000;
const TAG_RETURN = 0x30000000;
const PAYLOAD_MASK = 0x0fffffff;

/** The word of an object made by the `new` at `pc` and not yet initialised. */
export const uninitWord = (pc: number): number => TAG_UNINIT | pc;
/** The word of a return address of the subroutine that starts at `pc`. */
export const returnWord = (pc: number): number => TAG_RETURN | pc;
/** Whether `w` is a reference to an initialised object of a class (not null). */
export const isClassWord = (w: number): boolean => (w & TAG_MASK) === TAG_CLASS;
/** Whether `w` is an object made by `new` and not yet initialised. */
export const isUninitWord = (w: number): boolean => (w & TAG_MASK) === TAG_UNINIT;
/** Whether `w` is a return address. */
export const isReturnWord = (w: number): boolean => (w & TAG_MASK) === TAG_RETURN;
/** A tagged word's payload: the class index, the pc of the `new`, or the subroutine's pc. */
export const wordPayload = (w: number): number => w & PAYLOAD_MASK;

/** The internal name of the root class. */
export const OBJECT = 'java/lang/Object';

/** Whether a type name is an array type's descriptor. */
const isArrayName = (name: string): boolean => name.charCodeAt(0) === 0x5b; // [

/**
 * The name of an array type's component when that is a class or an array (`[Lp/K;` gives `p/K`, `[[I` gives `[I`);
 * null when the component is primitive.
 */
export function componentName(array: string): string | null {
  const c = array.charCodeAt(1);
  if (c === 0x5b) return array.slice(1);
  if (c === 0x4c) return array.slice(2, -1); // L
  return null;
}

/** The name of the array type whose component is the class or array type `name`. */
export const arrayName = (name: string): string => (isArrayName(name) ? `[${name}` : `[L${name};`);

/**
 * The classes one verification names: each name's index in the class words, and the class the facts gave for it once
 * asked. When an answer needs a class that is not loaded, `needed` is set to its name and stays set: whoever asked
 * reads it and gives up the verification.
 */
export class ClassTable {
  /** The class that must be loaded before the verification can go on; null while none is needed. */
  needed: string | null = null;
  /** The work the merges and assignability checks over this table did: a superclass stepped over, or a pair of names merged, each one. */
  steps = 0;
  private readonly facts: ClassFacts;
  private readonly names: string[] = [];
  private readonly indices = new Map<string, number>();
  private readonly infos: (ClassInfo | null)[] = [];

  /** A table over `facts`, empty. */
  constructor(facts: ClassFacts) {
    this.facts = facts;
  }

  /** The class word of the internal name or array descriptor `name`. Loads and asks nothing. */
  word(name: string): number {
    let index = this.indices.get(name);
    if (index === undefined) {
      index = this.names.length;
      this.names.push(name);
      this.infos.push(null);
      this.indices.set(name, index);
    }
    return TAG_CLASS | index;
  }

  /** The name a class word stands for. */
  nameOf(word: number): string {
    return this.names[word & PAYLOAD_MASK]!;
  }

  /** The class the name of a class or interface means; null, with `needed` set, when it is not loaded. */
  lookup(name: string): ClassInfo | null {
    const index = this.word(name) & PAYLOAD_MASK;
    const had = this.infos[index]!;
    if (had !== null) return had;
    const info = this.facts.lookup(name);
    if (info === 'unloaded') {
      this.needed ??= name;
      return null;
    }
    this.infos[index] = info;
    return info;
  }
}

/**
 * The nearest class both `a` and `b` are, as a name the table's loader gives that very class; null, with `needed` set,
 * when a class must be loaded first.
 */
function commonSuperclass(a: ClassInfo, b: ClassInfo, classes: ClassTable): string | null {
  let da = 0;
  let db = 0;
  for (let c: ClassInfo | null = a; c !== null; c = c.superclass) da++;
  for (let c: ClassInfo | null = b; c !== null; c = c.superclass) db++;
  classes.steps += da + db;
  let x: ClassInfo | null = a;
  let y: ClassInfo | null = b;
  for (; da > db; da--) x = x!.superclass;
  for (; db > da; db--) y = y!.superclass;
  while (x !== null && y !== null && x !== y) {
    x = x.superclass;
    y = y.superclass;
  }
  if (y === null) x = null;
  // the common class is named to the method's loader: a superclass that loader gives another class for is passed over
  for (; x !== null; x = x.superclass) {
    if (x.name === OBJECT) return OBJECT;
    const named = classes.lookup(x.name);
    if (named === null) return null;
    if (named === x) return x.name;
  }
  return OBJECT;
}

/** The merge of two reference types by name; null, with `needed` set, when a class must be loaded first. */
function mergeNames(a: string, b: string, classes: ClassTable): string | null {
  classes.steps++;
  if (a === b) return a;
  if (a === OBJECT || b === OBJECT) return OBJECT;
  const aArray = isArrayName(a);
  const bArray = isArrayName(b);
  if (aArray && bArray) {
    const ca = componentName(a);
    const cb = componentName(b);
    // arrays of different primitives, or of a primitive and a reference, have only Object in common
    if (ca === null || cb === null) return OBJECT;
    const merged = mergeNames(ca, cb, classes);
    return merged === null ? null : arrayName(merged);
  }
  if (aArray || bArray) return OBJECT;
  const ia = classes.lookup(a);
  if (ia === null) return null;
  const ib = classes.lookup(b);
  if (ib === null) return null;
  if (ia === ib) return a;
  // a value of an opaque class is null: the other side stays (of two opaque classes, one by a fixed order, so that
  // the merge gives the same answer whichever path came first)
  if (ia.opaque && ib.opaque) return a < b ? a : b;
  if (ia.opaque) return b;
  if (ib.opaque) return a;
  if (ia.isInterface || ib.isInterface) return OBJECT;
  return commonSuperclass(ia, ib, classes);
}

/**
 * The type of a slot where a path that has `a` in it meets one that has `b` (4.10.2.2): the same type stays; null
 * and a class give the class; two classes give their nearest common superclass (arrays by component; Object when
 * either is an interface; the other class when one is opaque); anything else, two different uninitialised objects and two different return
 * addresses included, gives T_TOP. When the answer needs a class that is not loaded, `classes.needed` names it and
 * the result means nothing.
 */
export function mergeWord(a: number, b: number, classes: ClassTable): number {
  if (a === b) return a;
  const aClass = (a & TAG_MASK) === TAG_CLASS;
  const bClass = (b & TAG_MASK) === TAG_CLASS;
  if (aClass && bClass) {
    const merged = mergeNames(classes.nameOf(a), classes.nameOf(b), classes);
    return merged === null ? T_TOP : classes.word(merged);
  }
  if (a === T_NULL && bClass) return b;
  if (b === T_NULL && aClass) return a;
  return T_TOP;
}

/** Whether a value of the class or array type named `from` may be used as the loaded class or interface `to`. */
function assignableToInfo(from: string, to: ClassInfo, classes: ClassTable): boolean | 'unloaded' {
  if (to.isInterface) return true;
  if (isArrayName(from)) return false;
  const fi = classes.lookup(from);
  if (fi === null) return 'unloaded';
  // a value of an opaque class is null; nothing else may enter a slot of an opaque class
  if (fi.opaque) return true;
  if (to.opaque) return false;
  for (let c: ClassInfo | null = fi; c !== null; c = c.superclass) {
    classes.steps++;
    if (c === to) return true;
  }
  return false;
}

/**
 * Whether a value of the class or array type named `from` may be used as the type named `to` (4.10.1.2): yes, with
 * nothing loaded, when the names are equal or `to` is Object; an array is assignable to an array by its component
 * (primitive components must be equal) and to no class but Object; otherwise `to` is looked up, and when it is an
 * interface the answer is yes; otherwise `from` is looked up, the answer is yes when it is opaque and no when only
 * `to` is, and otherwise its superclasses are walked. `unloaded`, with
 * `classes.needed` naming the class, when one of the two is not loaded.
 */
export function assignableName(from: string, to: string, classes: ClassTable): boolean | 'unloaded' {
  for (;;) {
    if (from === to || to === OBJECT) return true;
    if (!isArrayName(to)) break;
    if (!isArrayName(from)) return false;
    const cf = componentName(from);
    const ct = componentName(to);
    if (cf === null || ct === null) return false;
    from = cf;
    to = ct;
  }
  const ti = classes.lookup(to);
  if (ti === null) return 'unloaded';
  return assignableToInfo(from, ti, classes);
}

/**
 * Whether a slot of type `from` may be used as the loaded class `to` (4.10.1.2): null always; a class by
 * assignableName's rules, with an interface target taken as Object; nothing else. `unloaded`, with `classes.needed`
 * naming the class, when the value's class must be loaded first.
 */
export function assignable(from: number, to: ClassInfo, classes: ClassTable): boolean | 'unloaded' {
  if (from === T_NULL) return true;
  if ((from & TAG_MASK) !== TAG_CLASS) return false;
  const name = classes.nameOf(from);
  if (name === to.name || to.name === OBJECT) return true;
  if (isArrayName(to.name)) return assignableName(name, to.name, classes);
  return assignableToInfo(name, to, classes);
}
