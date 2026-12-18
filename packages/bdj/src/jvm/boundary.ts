/*
 * Original code for Seikou: what crosses into verified code from somewhere a bytecode verifier cannot see
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.1a (b) and 7.7). Verified code trusts a
 * reference it is given to be null or of its declared class; these are the tests that make it so where the reference
 * comes from TypeScript: the checked return path (a native's, an intrinsic's or a continuation's result, a loop hook's
 * write of a reference local), the class test of an Invoke's arguments, the declared class of a reference TypeScript
 * stores in stress mode, and the caller test of the natives that reach memory unchecked (Unsafe's, the method-handle
 * internals). Every test is counted under `count` (Jvm.refuse) and enforced under `on`; under `off` none is made.
 *
 * A declared class is the class of the descriptor's name in the defining loader of the method's class (for a method
 * standing for a call site, the caller's: JMethod.siteLoader). As the verifier treats it, an interface (and an array
 * whose element class is one) is `Object`, so no test is made for one, nor for `Object` itself. A class its loader has
 * not loaded is tested by name against the object's class, its superclasses and interfaces; a class of the bootstrap
 * loader that its jars lack has no instance, so only null is of it.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { Jvm } from './jvm';
import { parseClassFile } from './classfile';
import { ACC_INTERFACE, bootGeneratedName, classHash, type ClassPath, type JClass, type JMethod } from './loader';
import { frameCount, frameMethod } from './native/frames';
import { classOf, isObject } from './object';
import type { LoopHook } from './natives/intrinsics/common';
import type { JThread } from './threads';
import type { JObject, JValue } from './values';

/** A declared class: the class when its loader has it, else the descriptor, tested by name. */
type Declared = JClass | string;

/** The tests a method's boundary makes, made once per method (JMethod.boundary). */
interface Boundary {
  /** Its result's declared class; null for no test. */
  ret: Declared | null;
  /** Per argument (the receiver first for an instance method), its declared class; null when no argument is tested. */
  args: (Declared | null)[] | null;
}

/** The boundary of a method whose JVM verifies nothing, and of one with nothing to test. */
const NONE: Boundary = { ret: null, args: null };

/** Whether `desc` names a reference type. */
const isRef = (desc: string): boolean => desc.charCodeAt(0) === 0x4c || desc.charCodeAt(0) === 0x5b;

/** The defining loader of the classes `m`'s descriptor names. */
const loaderOf = (m: JMethod): JObject | null => (m.siteLoader !== undefined ? m.siteLoader : m.cls.loader);

/**
 * The class a value of descriptor `desc` must be of, in `loader`'s name space: null for no test (a primitive, void,
 * Object, an interface, an array whose element class is an interface); the class when the loader has it; the
 * descriptor when it does not.
 */
function declared(jvm: Jvm, loader: JObject | null, desc: string): Declared | null {
  if (!isRef(desc) || desc === 'Ljava/lang/Object;') return null;
  let dims = 0;
  while (desc.charCodeAt(dims) === 0x5b) dims++;
  // an array of a primitive type
  if (desc.charCodeAt(dims) !== 0x4c) return jvm.loader.findLoaded(null, desc) ?? desc;
  const leaf = jvm.loader.findLoaded(loader, desc.slice(dims + 1, -1));
  if (leaf === null) return desc;
  if (leaf.isInterface) return dims === 0 ? null : leafArray(dims);
  // an array class already made, else tested by name: making one here could collect (see bootInterface)
  let a: JClass | null = leaf;
  for (let i = 0; i < dims && a !== null; i++) a = a.arrayType ?? null;
  return a ?? desc;
}

/** The declared class standing for an array of `dims` dimensions of an interface: any array of references that deep. */
const leafArray = (dims: number): string => `${'['.repeat(dims)}*`;

/** `m`'s boundary, made at its first test: under `off` none. */
function boundaryOf(jvm: Jvm, m: JMethod): Boundary {
  if (jvm.verify === 'off') return (m.boundary = NONE);
  const loader = loaderOf(m);
  const ret = declared(jvm, loader, m.returnType);
  let args: (Declared | null)[] | null = null;
  const n = (m.isStatic ? 0 : 1) + m.argTypes.length;
  const at = (i: number, d: Declared | null): void => {
    if (d === null) return;
    args ??= new Array<Declared | null>(n).fill(null);
    args[i] = d;
  };
  if (!m.isStatic && !m.cls.isInterface && m.cls.superClass !== null) at(0, m.cls);
  for (let i = 0; i < m.argTypes.length; i++) at(i + (m.isStatic ? 0 : 1), declared(jvm, loader, m.argTypes[i]!));
  const b: Boundary = ret === null && args === null ? NONE : { ret, args };
  m.boundary = b;
  return b;
}

/**
 * Whether an object of class `c` is of declared class `d` as the verifier assigns (an interface is Object, and so is an
 * array's element class that is one), `d` a loaded class.
 */
function fits(c: JClass, d: JClass): boolean {
  if (c === d) return true;
  let a = c;
  let b = d;
  while (b.componentType !== null) {
    if (a.componentType === null) return false;
    a = a.componentType;
    b = b.componentType;
    if (a.isPrimitive || b.isPrimitive) return a === b;
  }
  if (b.isInterface) return !a.isPrimitive;
  return a.isSubclassOf(b);
}

/** Whether `c` or one of its superclasses or interfaces is named `name`. */
function named(c: JClass, name: string): boolean {
  for (let s: JClass | null = c; s !== null; s = s.superClass) if (s.name === name) return true;
  for (const i of c.allInterfaces()) if (i.name === name) return true;
  return false;
}

/** Whether an object of class `c` is of the class descriptor `desc` names, tested by name (see the file's head). */
function fitsByName(jvm: Jvm, c: JClass, desc: string): boolean {
  let a = c;
  let i = 0;
  while (desc.charCodeAt(i) === 0x5b) {
    if (a.componentType === null) return false;
    a = a.componentType;
    i++;
    if (a.isPrimitive) return desc.length === i + 1 && a.descriptor === desc[i];
  }
  // an array of an interface: any array of references as deep
  if (desc.charCodeAt(i) === 0x2a) return true;
  if (desc.charCodeAt(i) !== 0x4c) return false;
  const name = desc.slice(i + 1, -1);
  if (named(a, name)) return true;
  // not among the object's own classes: of no class of that name, unless the name is an interface's, which the
  // bootstrap loader is asked for (a class its jars lack has no instance). A name only a Java loader could give is not
  // loaded where the object's classes are, so the object is of no class of it (an interface it implements is loaded)
  return bootInterface(jvm, name);
}

/** What the boot jars' class files say of names not yet loaded (bootInterface), per class path. */
const bootInterfaces = new WeakMap<ClassPath, Map<string, boolean>>();

/**
 * Whether the bootstrap loader's class `name` is an interface: the loaded class's flag, else its class file's
 * access_flags read from the boot jars without defining it. A test never loads a class: loading may collect (a table
 * that finds no room), and the values being tested are held by nothing yet. A name the jars lack, or a class file that
 * cannot be read, is no interface.
 */
function bootInterface(jvm: Jvm, name: string): boolean {
  const loaded = jvm.loader.findLoaded(null, name);
  if (loaded !== null) return loaded.isInterface;
  const path = jvm.loader.bootPath;
  let known = bootInterfaces.get(path);
  if (known === undefined) bootInterfaces.set(path, (known = new Map()));
  const hit = known.get(name);
  if (hit !== undefined) return hit;
  let answer = false;
  try {
    const bytes = path.find(`${name}.class`);
    answer = bytes !== null && (parseClassFile(bytes).access & ACC_INTERFACE) !== 0;
  } catch {
    answer = false;
  }
  known.set(name, answer);
  return answer;
}

/** Whether `v`, a non-null reference, is of declared class `d` (tested by name when `d` is a descriptor). */
function isOf(jvm: Jvm, v: number, d: Declared): boolean {
  if (!isObject(v)) return false;
  const c = classOf(v as JObject);
  if (c === d) return true;
  return typeof d === 'string' ? fitsByName(jvm, c, d) : fits(c, d);
}

/** How many tests of each kind this process has made (counted only while `counting`; measured, not enforced). */
export const boundaryStats = { counting: false, returns: 0, args: 0, stores: 0 };

/**
 * The checked return path: null when `v`, what native, intrinsic or continuation `m` answers (for a
 * signature-polymorphic call, the call site's descriptor), may reach Java (null, no reference, or an object of `m`'s
 * declared return class); else the VerifyError's message, the refusal counted, when the JVM verifies (`on`), and null
 * under `count` (counted only). Made once per method; a method returning no class but `Object` costs one comparison.
 */
export function wrongReturn(jvm: Jvm, m: JMethod, v: JValue | undefined): string | null {
  const b = (m.boundary as Boundary | undefined) ?? boundaryOf(jvm, m);
  const d = b.ret;
  if (d === null || v === null || v === undefined) return null;
  if (boundaryStats.counting) boundaryStats.returns++;
  if (isOf(jvm, v as number, d)) return null;
  if (!jvm.refuse({ kind: 'verify', reason: 'wrong-return', classHash: classHash(m.cls) })) return null;
  return `${describe(m)} returned ${what(v as number)}, not ${typeof d === 'string' ? d : d.name}`;
}

/**
 * The class test of an Invoke's arguments `args` for `m` (the receiver first), made wherever an Invoke enters a
 * method, whoever made it: null when each is null or of its declared class; else the VerifyError's message, the
 * refusal counted, under `on`, and null under `count`.
 */
export function wrongArgument(jvm: Jvm, m: JMethod, args: readonly (JValue | undefined)[]): string | null {
  const b = (m.boundary as Boundary | undefined) ?? boundaryOf(jvm, m);
  const ds = b.args;
  if (ds === null) return null;
  if (boundaryStats.counting) boundaryStats.args++;
  for (let i = 0; i < ds.length; i++) {
    const d = ds[i]!;
    const v = args[i];
    if (d === null || v === null || v === undefined) continue;
    // a reference is a number (an offset); any other value where one is declared is no object
    if (typeof v === 'number' && isOf(jvm, v, d)) continue;
    if (!jvm.refuse({ kind: 'verify', reason: 'wrong-argument', classHash: classHash(m.cls) })) return null;
    return `${describe(m)} given ${typeof v === 'number' ? what(v) : `a ${typeof v}, which is no object`} as its ${i === 0 && !m.isStatic ? 'receiver' : `argument ${m.isStatic ? i : i - 1}`}, not ${typeof d === 'string' ? d : d.name}`;
  }
  return null;
}

/**
 * Whether a loop hook of `m` may leave `v` in a local of descriptor `desc` (the receiver's `L`, a parameter's, or the
 * array type the hook names): a hook writes only references it read from the frame, which this holds it to. Counted
 * and enforced as wrongReturn is.
 */
export function wrongHookLocal(jvm: Jvm, m: JMethod, slot: number, desc: string, v: JValue | undefined): string | null {
  if (jvm.verify === 'off' || v === null || v === undefined || typeof v !== 'number' || !isRef(desc)) return null;
  const d = slot === 0 && !m.isStatic && desc === 'L' ? m.cls : declared(jvm, loaderOf(m), desc);
  if (d === null || isOf(jvm, v, d)) return null;
  if (!jvm.refuse({ kind: 'verify', reason: 'wrong-hook-local', classHash: classHash(m.cls) })) return null;
  return `a loop hook of ${describe(m)} left ${what(v)} in local ${slot}, not ${typeof d === 'string' ? d : d.name}`;
}

/**
 * Whether `v` may be stored where descriptor `desc` is declared in `loader`'s name space (a field of a class of that
 * loader) or, `component` given, into an array of that component class: true when it is null or of the class.
 */
export function storeFits(jvm: Jvm, loader: JObject | null, desc: string | null, component: JClass | null, v: JValue): boolean {
  if (v === null || typeof v !== 'number') return true;
  if (component !== null) {
    if (component.isPrimitive) return false;
    return isObject(v) && fits(classOf(v as JObject), component);
  }
  const d = desc === null ? null : declared(jvm, loader, desc);
  return d === null ? true : isOf(jvm, v, d);
}

/** A method as an error names it. */
const describe = (m: JMethod): string => `${m.cls.name.replace(/\//g, '.')}.${m.name}${m.desc}`;

/** An object as an error names it: its class, or that it is no object. */
const what = (v: number): string => (isObject(v) ? `an object of class ${classOf(v as JObject).name}` : `${v | 0}, which is no object`);

/**
 * Whether `c` is the class library's own for the caller tests of Unsafe and the method-handle internals: a class of
 * the boot jars, an anonymous class one of them hosts (lambda forms, which only the class library can make), or a
 * class of java.lang.invoke the library spins into the bootstrap loader under a name only it gives
 * (BoundMethodHandle's species, loader.ts bootGeneratedName), which calls invokeBasic. Defining any of the last two
 * takes Unsafe, whose natives refuse every other caller.
 */
export function isLibraryClass(c: JClass): boolean {
  if (c.fromBootJars || c.host?.fromBootJars === true) return true;
  return c.loader === null && c.host === null && c.name.startsWith('java/lang/invoke/') && bootGeneratedName(c.name, null);
}

/** Frames the caller tests and Reflection.getCallerClass pass over: Method.invoke and the method accessors. */
export function ignoredFrame(jvm: Jvm, m: JMethod): boolean {
  if (m.cls.name === 'java/lang/reflect/Method' && m.cls.fromBootJars && m.name === 'invoke') return true;
  const accessor = jvm.loader.loadBoot('sun/reflect/MethodAccessorImpl');
  return accessor !== null && m.cls.isSubclassOf(accessor);
}

/**
 * Whether a frame of `m` is one the caller tests pass over: reflection's (ignoredFrame) when its class is the class
 * library's or reflection's generated accessor. A disc's class extending MethodAccessorImpl is not passed over: it is
 * the caller (Reflection.getCallerClass passes over it, as HotSpot's does, but a caller test must not).
 */
function passedOver(jvm: Jvm, m: JMethod): boolean {
  return ignoredFrame(jvm, m) && (isLibraryClass(m.cls) || m.cls.reflectionAccessor);
}

/**
 * The caller of native `native` running on `t` when it is not the class library's (isLibraryClass), else null: the
 * class whose frame made the call, reflection's frames passed over as Reflection.getCallerClass passes them, so that
 * a disc calling through Method.invoke is the caller. The native's marker frame is passed over when it is on top
 * (it is, while the native runs). A call with no Java frame under it (the runtime's own) has none.
 */
export function foreignCaller(jvm: Jvm, t: JThread, native: JMethod): JClass | null {
  let i = frameCount(t) - 1;
  if (i >= 0 && frameMethod(t, i) === native) i--;
  for (; i >= 0; i--) {
    const m = frameMethod(t, i);
    if (passedOver(jvm, m)) continue;
    return isLibraryClass(m.cls) ? null : m.cls;
  }
  return null;
}

/** Whether the caller of native `native` running on `t` is the class library's (foreignCaller finds none). */
export function callerIsLibrary(jvm: Jvm, t: JThread, native: JMethod): boolean {
  return foreignCaller(jvm, t, native) === null;
}

/**
 * The class of the innermost frame on `t`'s stack that is not the class library's (isLibraryClass, or reflection's
 * generated accessor), else null: whether any class outside the library is a caller, however far down.
 */
export function foreignOnStack(t: JThread): JClass | null {
  for (let i = frameCount(t) - 1; i >= 0; i--) {
    const c = frameMethod(t, i).cls;
    if (!isLibraryClass(c) && !c.reflectionAccessor) return c;
  }
  return null;
}

/** The local variables' descriptors each loop hook reads (hookLocalDescs), made once per hook. */
const hookLocals = new WeakMap<LoopHook, readonly (string | null)[]>();

/**
 * The descriptor of each of `m`'s local variables as its loop hook `hook` reads them: the receiver's (`L`), the
 * arguments' (a long's or a double's second slot null), then for the rest of its max locals the descriptor `hook.refs`
 * gives a reference, and int for any other. Made once per hook and kept.
 */
export function hookLocalDescs(m: JMethod, hook: LoopHook): readonly (string | null)[] {
  const known = hookLocals.get(hook);
  if (known !== undefined) return known;
  const count = Math.max(m.code!.maxLocals, m.argSlots);
  const descs: (string | null)[] = [];
  if (!m.isStatic) descs.push('L');
  for (const a of m.argTypes) {
    descs.push(a);
    if (a === 'J' || a === 'D') descs.push(null);
  }
  while (descs.length < count) descs.push(hook.refs?.[descs.length] ?? 'I');
  hookLocals.set(hook, descs);
  return descs;
}
