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
 * Names are compared once. The ClassTable gives every type a number the first time its name is seen, and an array
 * type holds the number of its component, so that from then on two types are the same when their numbers are, an
 * array's component is a look-up, and no merge or assignability check reads a name again. Reading a name the first
 * time is counted by its length in the table's `steps`, as every superclass stepped over is: the verifier's work
 * budget (flow.ts) is a bound on time only while each operation here costs what it counts.
 *
 * An interface is Object to the verifier (inference cannot name the interfaces a merged value implements): anything
 * is assignable to an interface, and an interface merges with any other class to Object.
 *
 * An opaque class (ClassInfo.opaque: one that can never be loaded, which only facts made from jars answer) has no
 * instances, so a value of its type can only be null and is treated as null is: assignable to every reference type,
 * and merging with another class to that class. Only null or a value of an opaque class is assignable to it, which
 * is what keeps the type empty.
 *
 * What the facts answer is not trusted to have the shape of classes. A class's name becomes a type here (a merge
 * names the common superclass; a class handed in is found by its name), so a class the facts gave under an array
 * type's name, at any distance up a chain, would make an array of something that is none. Every class is held to
 * the shape below (ClassTable.admit) where it enters, before anything is read from it or walked from it; when one
 * breaks it, `refused` says so, every answer from then on means nothing, and the verification is to be given up as
 * refused. No answer here depends on the facts being honest about a name.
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
const TAG_DEAD = 0x40000000;
const PAYLOAD_MASK = 0x0fffffff;

/** The word of an object made by the `new` at `pc` and not yet initialised. */
export const uninitWord = (pc: number): number => TAG_UNINIT | pc;
/** The word of a return address of the subroutine that starts at `pc`. */
export const returnWord = (pc: number): number => TAG_RETURN | pc;
/** Whether `w` is a reference to an initialised object of a class (not null). */
export const isClassWord = (w: number): boolean => (w & TAG_MASK) === TAG_CLASS;
/** Whether `w` is an object made by `new` and not yet initialised. */
export const isUninitWord = (w: number): boolean => (w & TAG_MASK) === TAG_UNINIT;
/**
 * The word of a return address of the subroutine that starts at `pc` whose activation has ended or was lost sight
 * of: it may be moved and stored as any return address may, and no ret may go through it.
 */
export const deadWord = (pc: number): number => TAG_DEAD | pc;
/** Whether `w` is a return address a ret may still go through (a dead one is not). */
export const isReturnWord = (w: number): boolean => (w & TAG_MASK) === TAG_RETURN;
/** Whether `w` is a return address, usable or dead: what astore takes beside a reference. */
export const isAddressWord = (w: number): boolean => (w & TAG_MASK) === TAG_RETURN || (w & TAG_MASK) === TAG_DEAD;
/** A tagged word's payload: the class index, the pc of the `new`, or the subroutine's pc. */
export const wordPayload = (w: number): number => w & PAYLOAD_MASK;

/** The internal name of the root class. */
export const OBJECT = 'java/lang/Object';

/**
 * Whether `name` is a class's or interface's name in internal form (4.2.1): identifiers divided by slashes, none of
 * them empty, with no `.`, `;` or `[` anywhere. An array type's descriptor is not one.
 */
export function legalClassName(name: string): boolean {
  let segment = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c === 0x2e || c === 0x3b || c === 0x5b) return false; // . ; [
    if (c === 0x2f) {
      if (segment === 0) return false;
      segment = 0;
    } else {
      segment++;
    }
  }
  return segment > 0;
}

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

/** What passing one dimension of two array types counts for in `steps`. */
const ARRAY_LEVEL = 3;

/** What a table entry is. */
const KIND_CLASS = 0;
const KIND_ARRAY = 1;
/** A primitive type, which only an array's component can be: never a slot's word. */
const KIND_PRIMITIVE = 2;

/**
 * The types one verification names. Each has an index, which a class word carries: equal names have equal indices,
 * and an array type's entry holds its component's, so types are compared and taken apart without reading a name.
 * The class the facts gave for a name is kept once asked. When an answer needs a class that is not loaded, `needed`
 * is set to its name and stays set: whoever asked reads it and gives up the verification. When the facts answer
 * something that has not the shape of a class, `refused` is set and stays set, and the verification is given up as
 * refused.
 */
export class ClassTable {
  /** The class that must be loaded before the verification can go on; null while none is needed. */
  needed: string | null = null;
  /**
   * Why the facts' answers cannot be used: a class they gave has not the shape `admit` holds every class to. Null
   * while every answer had it. Once set, whatever the table and the functions over it answer means nothing (a
   * look-up answers null, a merge 0 or Object, assignability `unloaded` or false, with `needed` left as it was).
   */
  refused: string | null = null;
  /**
   * The work done over this table: a superclass stepped over, a pair of types merged and a type entered each count
   * one, a dimension of two array types passed three, and a name read for the first time (entered, asked of the
   * facts, or checked as a class the facts gave) its length.
   */
  steps = 0;
  private readonly facts: ClassFacts;
  /** Each entry's name; null for an array type made from its component and not named yet. */
  private readonly names: (string | null)[] = [];
  private readonly kinds: number[] = [];
  /** An array entry's component entry; -1 for any other. */
  private readonly components: number[] = [];
  /** The entry of the array type whose component an entry is; -1 while there is none. */
  private readonly arrays: number[] = [];
  /** An array entry's dimensions; 0 for any other. */
  private readonly depths: number[] = [];
  private readonly infos: (ClassInfo | null)[] = [];
  /** Entries by name, for every name `word` was given. */
  private readonly indices = new Map<string, number>();
  /** Entries by the class the facts gave, for classes reached through a superclass and not by name. */
  private readonly byInfo = new Map<ClassInfo, number>();
  /** The classes `admit` found well shaped, each with its whole chain of superclasses. */
  private readonly admitted = new Set<ClassInfo>();
  /** The primitive types' entries by their descriptor's character. */
  private readonly primitives = new Map<number, number>();
  /** The word of `java/lang/Object`. */
  readonly object: number;

  /** A table over `facts`, holding only Object. */
  constructor(facts: ClassFacts) {
    this.facts = facts;
    this.object = this.word(OBJECT);
  }

  private add(name: string | null, kind: number, component: number): number {
    const index = this.names.length;
    this.names.push(name);
    this.kinds.push(kind);
    this.components.push(component);
    this.arrays.push(-1);
    this.depths.push(kind === KIND_ARRAY ? this.depths[component]! + 1 : 0);
    this.infos.push(null);
    this.steps++;
    return index;
  }

  private arrayIndex(component: number): number {
    let index = this.arrays[component]!;
    if (index < 0) {
      index = this.add(null, KIND_ARRAY, component);
      this.arrays[component] = index;
    }
    return index;
  }

  /** The class word of the internal name or array descriptor `name`. Loads and asks nothing. */
  word(name: string): number {
    let index = this.indices.get(name);
    if (index === undefined) {
      this.steps += name.length;
      if (name.charCodeAt(0) !== 0x5b) {
        index = this.add(name, KIND_CLASS, -1);
      } else {
        let depth = 1;
        while (name.charCodeAt(depth) === 0x5b) depth++;
        const c = name.charCodeAt(depth);
        if (c === 0x4c && name.length > depth + 2) {
          index = this.word(name.slice(depth + 1, -1)) & PAYLOAD_MASK;
        } else {
          let primitive = this.primitives.get(c);
          if (primitive === undefined) {
            primitive = this.add(name.slice(depth), KIND_PRIMITIVE, -1);
            this.primitives.set(c, primitive);
          }
          index = primitive;
        }
        for (let i = 0; i < depth; i++) index = this.arrayIndex(index);
        this.names[index] ??= name;
      }
      this.indices.set(name, index);
    }
    return TAG_CLASS | index;
  }

  /** The name a class word stands for. */
  nameOf(word: number): string {
    const index = word & PAYLOAD_MASK;
    let name = this.names[index]!;
    if (name === null) {
      let element = index;
      while (this.kinds[element] === KIND_ARRAY) element = this.components[element]!;
      const of = this.names[element]!;
      name = '['.repeat(this.depths[index]!) + (this.kinds[element] === KIND_PRIMITIVE ? of : `L${of};`);
      this.names[index] = name;
    }
    return name;
  }

  /** Whether a class word is an array type. */
  isArray(word: number): boolean {
    return this.kinds[word & PAYLOAD_MASK] === KIND_ARRAY;
  }

  /** The dimensions of a class word's array type; 0 when it is not one. */
  dimensions(word: number): number {
    return this.depths[word & PAYLOAD_MASK]!;
  }

  /** The class word of an array type's component when that is a class or an array; 0 when the word is no array or its component is primitive. */
  component(word: number): number {
    const index = word & PAYLOAD_MASK;
    if (this.kinds[index] !== KIND_ARRAY) return 0;
    const component = this.components[index]!;
    return this.kinds[component] === KIND_PRIMITIVE ? 0 : TAG_CLASS | component;
  }

  /** The class word of the array type whose component is the class or array type of `word`. */
  arrayOf(word: number): number {
    return TAG_CLASS | this.arrayIndex(word & PAYLOAD_MASK);
  }

  /** Gives up on the facts: sets `refused` to `why` unless it is set already. Answers false. */
  refuse(why: string): false {
    this.refused ??= why;
    return false;
  }

  /** How many classes were admitted: no chain of superclasses of an admitted class is longer. */
  get admittedCount(): number {
    return this.admitted.size;
  }

  /**
   * Holds a class the facts gave, and every superclass above it, to the shape of a class; false, with `refused`
   * set, when one has it not. `asked` is the name the facts were asked for, when they were asked by name: the class
   * must have that name. A class that is not opaque has a class's name (4.2.1: never an array type's), and either
   * is named `java/lang/Object` and has no superclass, or has one; an opaque class has none. A superclass, at any
   * distance, is a class of that shape that is neither opaque nor an interface, so the chain is one of classes with
   * classes' names, ends at a class named Object, and does end: a chain that comes back to itself is refused at the
   * first class met twice. Each class is walked once a table, counted by its name's length.
   *
   * No class's fields may contradict each other, since each rule here leans on one field and another rule on
   * another: an opaque class is no interface (anything is assignable to an interface, and a value of an opaque
   * class is taken as any class: together any value would be any class), is not Object and has no array type's
   * name; an interface's superclass is Object and nothing else (its chain is walked like a class's, so an
   * interface under a class would make any value that class); and no class answered has a component, which only
   * an array class has.
   */
  admit(info: ClassInfo, asked: string | null): boolean {
    if (this.refused !== null) return false;
    if (asked !== null && info.name !== asked) return this.refuse(`the class answered for ${asked} has another name`);
    if (this.admitted.has(info)) return true;
    const walked = new Set<ClassInfo>();
    let c: ClassInfo | null = info;
    while (c !== null && !this.admitted.has(c)) {
      if (walked.has(c)) return this.refuse(`the superclasses of ${info.name} come back to ${c.name}`);
      walked.add(c);
      const name = c.name;
      // read once: what is checked is what is walked
      const up: ClassInfo | null = c.superclass;
      this.steps += 1 + name.length;
      if (c.component !== null) return this.refuse(`${name} is answered as a class and has an array's component`);
      if (c.opaque) {
        if (c !== info) return this.refuse(`a superclass of ${info.name} is a class that cannot be loaded`);
        if (up !== null) return this.refuse(`${name} cannot be loaded and has a superclass`);
        if (c.isInterface) return this.refuse(`${name} cannot be loaded and is an interface`);
        if (name === OBJECT || isArrayName(name)) return this.refuse(`${name} is answered as a class that cannot be loaded`);
      } else {
        if (!legalClassName(name)) return this.refuse(`a class of the chain of ${info.name} has a name that is no class name`);
        if ((name === OBJECT) !== (up === null)) return this.refuse(`the superclasses of ${info.name} do not end at ${OBJECT}`);
        if (c.isInterface) {
          if (c !== info) return this.refuse(`a superclass of ${info.name} is an interface`);
          if (up === null || up.name !== OBJECT) return this.refuse(`the interface ${name} has another superclass than ${OBJECT}`);
        }
      }
      c = up;
    }
    // the walk met a class admitted before, with its chain: here it is a superclass
    if (c !== null && c !== info && (c.opaque || c.isInterface)) return this.refuse(`a superclass of ${info.name} is no class that can be one`);
    for (const w of walked) this.admitted.add(w);
    return true;
  }

  /**
   * The class word of the name the facts gave `info` under: its own entry, found without reading the name again.
   * Never an array type's: for a class named as one, `refused` is set and the word is Object's.
   */
  wordOf(info: ClassInfo): number {
    let index = this.byInfo.get(info);
    if (index === undefined) {
      index = this.word(info.name) & PAYLOAD_MASK;
      if (this.kinds[index] !== KIND_CLASS) {
        this.refuse('a class is named as an array type');
        return this.object;
      }
      this.byInfo.set(info, index);
    }
    return TAG_CLASS | index;
  }

  /**
   * The class the class word of a class or interface means, held to the shape of a class (`admit`); null when it
   * is not loaded, with `needed` set, or when it or the word is not of that shape, with `refused` set.
   */
  info(word: number): ClassInfo | null {
    if (this.refused !== null) return null;
    const index = word & PAYLOAD_MASK;
    const had = this.infos[index]!;
    if (had !== null) return had;
    if (this.kinds[index] !== KIND_CLASS) {
      this.refuse('an array type is asked for as a class');
      return null;
    }
    const name = this.nameOf(word);
    this.steps += name.length;
    const info = this.facts.lookup(name);
    if (info === 'unloaded') {
      this.needed ??= name;
      return null;
    }
    if (!this.admit(info, name)) return null;
    this.infos[index] = info;
    return info;
  }

  /** The class the name of a class or interface means; null as `info` answers it. */
  lookup(name: string): ClassInfo | null {
    return this.info(this.word(name));
  }
}

/**
 * The nearest class both `a` and `b` are, as the word the table's loader gives that very class; 0, with `needed`
 * or `refused` set, when a class must be loaded first or the facts cannot be used. Both classes were admitted, so
 * every class of either chain has a class's name: the word is never an array type's (`wordOf` answers Object for
 * one all the same, which ends the walk there).
 */
function commonSuperclass(a: ClassInfo, b: ClassInfo, classes: ClassTable): number {
  const ca = chainOf(a, classes);
  if (ca === null) return 0;
  const cb = chainOf(b, classes);
  if (cb === null) return 0;
  classes.steps += ca.length + cb.length;
  // the two chains end alike from their common class up
  let i = ca.length;
  let j = cb.length;
  while (i > 0 && j > 0 && ca[i - 1] === cb[j - 1]) {
    i--;
    j--;
  }
  // the common class is named to the method's loader: a superclass that loader gives another class for is passed over
  for (; i < ca.length; i++) {
    const x = ca[i]!;
    classes.steps++;
    // both chains were admitted as chains of classes: one that holds anything else now has changed since
    if (x.opaque || x.isInterface) {
      classes.refuse(`a superclass of ${a.name} is no class that can be one`);
      return 0;
    }
    const word = classes.wordOf(x);
    if (word === classes.object) return word;
    const named = classes.info(word);
    if (named === null) return 0;
    if (named === x) return word;
  }
  return classes.object;
}

/**
 * An admitted class and its superclasses, nearest first, each superclass read once; null, with `refused` set, when
 * the walk passes more classes than were admitted: every class of an admitted chain was admitted, so a longer walk
 * is over a chain that changed since and may never end.
 */
function chainOf(of: ClassInfo, classes: ClassTable): ClassInfo[] | null {
  const limit = classes.admittedCount;
  const chain: ClassInfo[] = [];
  for (let c: ClassInfo | null = of; c !== null; c = c.superclass) {
    if (chain.length >= limit) {
      classes.refuse(`the superclasses of ${of.name} are more than the classes answered`);
      return null;
    }
    chain.push(c);
  }
  return chain;
}

/** The merge of two different class words; 0, with `needed` or `refused` set, when a class must be loaded first or the facts cannot be used. */
function mergeClasses(a: number, b: number, classes: ClassTable): number {
  classes.steps++;
  if (a === b) return a;
  if (a === classes.object || b === classes.object) return classes.object;
  const aArray = classes.isArray(a);
  const bArray = classes.isArray(b);
  if (aArray && bArray) {
    const ca = classes.component(a);
    const cb = classes.component(b);
    // arrays of different primitives, or of a primitive and a reference, have only Object in common
    if (ca === 0 || cb === 0) return classes.object;
    // a dimension costs more than a step elsewhere: it is passed on the way in and again as the result is put together
    classes.steps += ARRAY_LEVEL - 1;
    const merged = mergeClasses(ca, cb, classes);
    return merged === 0 ? 0 : classes.arrayOf(merged);
  }
  if (aArray || bArray) return classes.object;
  const ia = classes.info(a);
  if (ia === null) return 0;
  const ib = classes.info(b);
  if (ib === null) return 0;
  if (ia === ib) return a;
  // a value of an opaque class is null: the other side stays (of two opaque classes, the one named first, so that
  // the merge gives the same answer whichever path came first)
  if (ia.opaque && ib.opaque) return a < b ? a : b;
  if (ia.opaque) return b;
  if (ib.opaque) return a;
  if (ia.isInterface || ib.isInterface) return classes.object;
  return commonSuperclass(ia, ib, classes);
}

/**
 * The type of a slot where a path that has `a` in it meets one that has `b` (4.10.2.2): the same type stays; null
 * and a class give the class; two classes give their nearest common superclass (arrays by component; Object when
 * either is an interface; the other class when one is opaque); a return address of a subroutine and a dead one of
 * the same subroutine give the dead one; anything else, return addresses of two subroutines and two different
 * uninitialised objects included, gives T_TOP. When the answer needs a class that is not loaded,
 * `classes.needed` names it and the result means nothing; so it is when the facts gave a class that has not the
 * shape of one, and `classes.refused` says why.
 */
export function mergeWord(a: number, b: number, classes: ClassTable): number {
  if (a === b) return a;
  const aClass = (a & TAG_MASK) === TAG_CLASS;
  const bClass = (b & TAG_MASK) === TAG_CLASS;
  if (aClass && bClass) return mergeClasses(a, b, classes);
  if (a === T_NULL && bClass) return b;
  if (b === T_NULL && aClass) return a;
  if (isAddressWord(a) && isAddressWord(b) && ((a ^ b) & PAYLOAD_MASK) === 0) return TAG_DEAD | (a & PAYLOAD_MASK);
  return T_TOP;
}

/**
 * Whether a value of the class word `from` may be used as the loaded class or interface `to`. An interface takes
 * any object of a class. Of arrays it takes those of a primitive type, and an array of references only when it is
 * Cloneable or java.io.Serializable, the two every array implements (HotSpot 8, measured: an array of references
 * is refused as any other interface, an array of ints is not).
 */
function assignableToInfo(from: number, to: ClassInfo, classes: ClassTable): boolean | 'unloaded' {
  if (to.isInterface) return !classes.isArray(from) || classes.component(from) === 0 || to.name === 'java/lang/Cloneable' || to.name === 'java/io/Serializable';
  if (classes.isArray(from)) return false;
  const fi = classes.info(from);
  if (fi === null) return 'unloaded';
  // a value of an opaque class is null; nothing else may enter a slot of an opaque class
  if (fi.opaque) return true;
  if (to.opaque) return false;
  // an admitted chain holds only admitted classes: a longer walk is over one that changed since and may never end
  let left = classes.admittedCount;
  for (let c: ClassInfo | null = fi; c !== null; c = c.superclass) {
    classes.steps++;
    if (c === to) return true;
    if (left-- === 0) {
      classes.refuse(`the superclasses of ${fi.name} are more than the classes answered`);
      return 'unloaded';
    }
  }
  return false;
}

/**
 * Whether a value of the class word `from` may be used as the type of the class word `to` (4.10.1.2): yes, with
 * nothing loaded, when the two are the same type or `to` is Object; an array is assignable to an array by its
 * component (primitive components must be equal) and to no class but Object; otherwise `to` is looked up, and when
 * it is an interface the answer is yes for any class, for an array of a primitive type, and for an array of
 * references only when the interface is Cloneable or java.io.Serializable; otherwise `from` is looked up, the answer is yes when it is opaque and no
 * when only `to` is, and otherwise its superclasses are walked. `unloaded`, with `classes.needed` naming the class,
 * when one of the two is not loaded; and `unloaded` with `classes.refused` set when the facts gave a class that has
 * not the shape of one.
 */
export function assignableWord(from: number, to: number, classes: ClassTable): boolean | 'unloaded' {
  for (;;) {
    classes.steps++;
    if (from === to || to === classes.object) return true;
    if (!classes.isArray(to)) break;
    if (!classes.isArray(from)) return false;
    const cf = classes.component(from);
    const ct = classes.component(to);
    if (cf === 0 || ct === 0) return false;
    classes.steps += ARRAY_LEVEL - 1;
    from = cf;
    to = ct;
  }
  const ti = classes.info(to);
  if (ti === null) return 'unloaded';
  return assignableToInfo(from, ti, classes);
}

/** `assignableWord` for two types given by name. */
export function assignableName(from: string, to: string, classes: ClassTable): boolean | 'unloaded' {
  return assignableWord(classes.word(from), classes.word(to), classes);
}

/**
 * Whether a slot of type `from` may be used as the loaded class `to` (4.10.1.2): null always; a class by
 * assignableWord's rules, with an interface target taken as Object; nothing else. `unloaded`, with `classes.needed`
 * naming the class, when the value's class must be loaded first. `to` is held to the shape of a class as every
 * class the facts give is: false, with `classes.refused` set, when it has it not (a class named as an array type
 * is never taken for that array type).
 */
export function assignable(from: number, to: ClassInfo, classes: ClassTable): boolean | 'unloaded' {
  if (!classes.admit(to, null)) return false;
  if (from === T_NULL) return true;
  if ((from & TAG_MASK) !== TAG_CLASS) return false;
  const target = classes.wordOf(to);
  if (classes.refused !== null) return false;
  if (from === target || target === classes.object) return true;
  return assignableToInfo(from, to, classes);
}
