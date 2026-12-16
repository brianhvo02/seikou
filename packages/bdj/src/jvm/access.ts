/*
 * Original code for Seikou: Java's access rules at resolution (JVM Specification, Java SE 8, §5.4.4), for the BD-J
 * virtual machine. Written from the Java Virtual Machine Specification only.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { ACC_PRIVATE, ACC_PROTECTED, ACC_PUBLIC, ACC_STATIC } from './loader';
import type { JClass } from './loader';

/** The class library's base of reflection's generated accessors: its subclasses take no access checks. */
const MAGIC_ACCESSOR = 'sun/reflect/MagicAccessorImpl';

const packageOf = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('/')));

/** An array class's element class (the class itself for any other). */
function element(c: JClass): JClass {
  let e = c;
  while (e.componentType !== null) e = e.componentType;
  return e;
}

/**
 * Whether two classes are in the same run-time package (§5.3): the same package name and the same defining loader.
 * An array class is in its element class's.
 */
export function sameRuntimePackage(a: JClass, b: JClass): boolean {
  const x = element(a);
  const y = element(b);
  return x.loader === y.loader && packageOf(x.name) === packageOf(y.name);
}

/**
 * Whether `c` is exempt from access checks as the class library arranges: a subclass of the class library's own
 * `sun.reflect.MagicAccessorImpl` that is either the class library's (from the boot jars) or an accessor its
 * reflection generated for itself (JClass.reflectionAccessor). A class's name or superclass alone grants nothing: any
 * other class that extends MagicAccessorImpl is a class like any other (and a disc's cannot link, the class being
 * package-private).
 */
function magic(c: JClass): boolean {
  if (!c.fromBootJars && !c.reflectionAccessor) return false;
  for (let s = c.superClass; s !== null; s = s.superClass) if (s.name === MAGIC_ACCESSOR && s.fromBootJars) return true;
  return false;
}

/** `from`, then the host of each anonymous class in turn: an anonymous class has its host's access as well as its own. */
function* accessors(from: JClass): Generator<JClass> {
  for (let c: JClass | null = from; c !== null; c = c.host) yield c;
}

/**
 * Whether class `from` may refer to class `to` (§5.4.4): `to` is public or in `from`'s run-time package; for an
 * array class, its element class is asked; a primitive class is always accessible. Reflection's accessors are exempt
 * and an anonymous class has its host's access.
 */
export function classAccessible(from: JClass, to: JClass): boolean {
  const target = element(to);
  if (target.isPrimitive || (target.access & ACC_PUBLIC) !== 0) return true;
  for (const d of accessors(from)) if (magic(d) || sameRuntimePackage(d, target)) return true;
  return false;
}

/**
 * Whether class `from` may refer to a member with access flags `access` that class `declaring` declares, found
 * through a reference naming class `owner` (§5.4.4): public; private and declared by `from` itself; protected or
 * package-private in `from`'s run-time package; or protected and declared by a superclass of `from`, where an
 * instance member must also be named through `from`, a subclass or a superclass of it (an array's members are
 * Object's, and an array's `clone` is public). Reflection's accessors are exempt and an anonymous class has its host's
 * access.
 */
export function memberAccessible(from: JClass, owner: JClass, declaring: JClass, access: number): boolean {
  if ((access & ACC_PUBLIC) !== 0) return true;
  for (const d of accessors(from)) {
    if (magic(d)) return true;
    if ((access & ACC_PRIVATE) !== 0) {
      if (declaring === d) return true;
      continue;
    }
    if (sameRuntimePackage(d, declaring)) return true;
    if ((access & ACC_PROTECTED) !== 0 && d.isSubclassOf(declaring)) {
      if ((access & ACC_STATIC) !== 0 || owner.componentType !== null) return true;
      if (owner.isSubclassOf(d) || d.isSubclassOf(owner)) return true;
    }
  }
  return false;
}

/**
 * Whether an access `memberAccessible` grants to a protected instance member is one the bytecode verifier proved
 * nothing of: `declaring` is the class library's (from the boot jars), `from` is in a package of the same name but
 * of another loader, and neither `from` nor its host is reflection's. The verifier's protected rule (4.10.1.8) tells a
 * package by its name only, so it took the two for one package and never required the receiver to be `from`'s.
 */
export function protectedAcrossLoaders(from: JClass, declaring: JClass, access: number): boolean {
  if ((access & (ACC_PROTECTED | ACC_STATIC)) !== ACC_PROTECTED || !declaring.fromBootJars) return false;
  for (const d of accessors(from)) {
    if (magic(d) || sameRuntimePackage(d, declaring)) return false;
  }
  return packageOf(element(from).name) === packageOf(declaring.name);
}

/**
 * Whether code of class `from` may write a final field that class `declaring` declares (putfield, putstatic; §6.5):
 * only the declaring class itself does, or an anonymous class hosted by it; reflection's accessors are exempt.
 */
export function finalPutAllowed(from: JClass, declaring: JClass): boolean {
  for (const d of accessors(from)) if (d === declaring || magic(d)) return true;
  return false;
}
