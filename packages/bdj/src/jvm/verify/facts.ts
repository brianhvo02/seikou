/*
 * Original code for Seikou: the facts about classes the bytecode verifier asks for, answered from a set of jars, and
 * a method of a parsed class file as the verifier reads it. Written from the Java Virtual Machine Specification,
 * Java SE 8 edition (chapter 4 for the class file, 5.4.3.2 and 5.4.3.3 for the member a reference names), only; no
 * other virtual machine's source was read, copied or paraphrased.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { parseClassFile, type ClassFile, type MemberInfo } from '../classfile';
import type { Jvm } from '../jvm';
import type { JClass } from '../loader';
import { descriptorSlots } from '../native/code-check';
import { ZipArchive } from '../zip';
import { OBJECT, componentName } from './state';
import type { ClassFacts, ClassInfo, VerifyInput } from './types';

const ACC_PROTECTED = 0x0004;
const ACC_STATIC = 0x0008;
const ACC_INTERFACE = 0x0200;

/**
 * A method of a parsed class file as the verifier reads it; null when the method has no code (abstract or native) or
 * its descriptor is not one.
 */
export function verifyInputOf(cf: ClassFile, m: MemberInfo): VerifyInput | null {
  const code = m.code;
  const slots = descriptorSlots(m.desc);
  if (code === null || slots === null) return null;
  return {
    code: code.code,
    maxStack: code.maxStack,
    maxLocals: code.maxLocals,
    handlers: code.handlers,
    argSlots: slots.args + ((m.access & ACC_STATIC) !== 0 ? 0 : 1),
    desc: m.desc,
    cp: cf.cp,
    className: cf.name,
    superName: cf.superName,
    methodName: m.name,
    access: m.access,
    major: cf.major,
  };
}

/** The class facts of a set of jars, and what the jars lack. */
export type JarFacts = ClassFacts & {
  /**
   * The names of the classes the jars' class files name in a Class constant (an array's element class for an array
   * constant) and the jars do not hold. Read on first use: every class file of the jars is parsed for it.
   */
  readonly missing: ReadonlySet<string>;
  /**
   * Whether the class named cannot be linked from the jars alone: it is not there or cannot be parsed, or a
   * superclass or an interface of it, at any distance, is not or cannot, or its superclass chain is circular. These
   * are the classes `lookup` answers as opaque.
   */
  unlinkable(name: string): boolean;
};

/**
 * Class facts answered from the jars alone, in class-path order (the first jar that holds a name gives its class),
 * for verifying code where no loader runs: at build time and in tools. `lookup` never answers `unloaded`. A class
 * that cannot be linked from the jars (it is not there, its file cannot be parsed or is named otherwise, a superclass
 * or an interface of it at any distance is such a class, or its superclass chain is circular) is opaque: it has no
 * instances, so a value of its type is treated as null is, and only null or such a value is assignable to it.
 *
 * That is sound for the code of the jars of a boot class path, and only on one condition: the loader that defined
 * the code can never load the name (creating an instance, a non-null cast and a catch all resolve the class first
 * and fail), and no non-null value enters a slot of such a type from outside that code: not a class of the same name
 * another loader defines, not a value a native method returns or stores, not an exception matched to a catch type
 * by its name; and no class is defined into that loader at run time under such a name. These are the only facts that answer an opaque class. The facts of a running machine must not: for a
 * method verified as its class links, a class that does not load is `unloaded`, and nothing is assumed about it.
 */
export function jarFacts(jars: readonly Uint8Array[]): JarFacts {
  const zips = jars.map((j) => ZipArchive.open(j));
  /** Each name's parsed class file; null when the jars hold none that parses under that name. */
  const files = new Map<string, ClassFile | null>();
  const infos = new Map<string, ClassInfo>();
  const linkable = new Map<string, boolean>();
  let missing: Set<string> | null = null;

  const parsed = (bytes: Uint8Array): ClassFile | null => {
    try {
      return parseClassFile(bytes);
    } catch {
      return null;
    }
  };
  const file = (name: string): ClassFile | null => {
    let cf = files.get(name);
    if (cf === undefined) {
      cf = null;
      const entry = `${name}.class`;
      for (const zip of zips) {
        if (!zip.entries.has(entry)) continue;
        let bytes: Uint8Array | null = null;
        try {
          bytes = zip.read(entry);
        } catch {
          // an entry that cannot be read is a class that cannot be loaded
        }
        const read = bytes === null ? null : parsed(bytes);
        cf = read !== null && read.name === name ? read : null;
        break;
      }
      files.set(name, cf);
    }
    return cf;
  };
  const opaque = (name: string): ClassInfo => ({ name, isInterface: false, superclass: null, component: null, opaque: true });

  const unlinkable = (name: string): boolean => {
    const had = linkable.get(name);
    if (had !== undefined) return !had;
    const cf = file(name);
    // held unlinkable while its own supertypes are asked, so that a circular chain ends, every class on it unlinkable
    linkable.set(name, false);
    const ok = cf !== null && (cf.superName === null || !unlinkable(cf.superName)) && cf.interfaces.every((i) => !unlinkable(i));
    linkable.set(name, ok);
    return !ok;
  };

  const lookup = (name: string): ClassInfo => {
    const had = infos.get(name);
    if (had !== undefined) return had;
    let info: ClassInfo;
    if (name.charCodeAt(0) === 0x5b) {
      const component = componentName(name);
      info = { name, isInterface: false, superclass: lookup(OBJECT), component: component === null ? null : lookup(component), opaque: false };
    } else {
      const cf = unlinkable(name) ? null : file(name);
      // a linkable class's superclasses are linkable: the chain ends at the root
      info = cf === null ? opaque(name) : { name, isInterface: (cf.access & ACC_INTERFACE) !== 0, superclass: cf.superName === null ? null : lookup(cf.superName), component: null, opaque: false };
    }
    infos.set(name, info);
    return info;
  };

  /** The class that declares field `name:desc` as resolved from the class named `owner` (5.4.3.2); null when none does. */
  const fieldOwner = (owner: string, name: string, desc: string, seen: Set<string>): { cf: ClassFile; m: MemberInfo } | null => {
    if (seen.has(owner)) return null;
    seen.add(owner);
    const cf = file(owner);
    if (cf === null) return null;
    const m = cf.fields.find((f) => f.name === name && f.desc === desc); // not a Java object
    if (m !== undefined) return { cf, m };
    for (const i of cf.interfaces) {
      const found = fieldOwner(i, name, desc, seen);
      if (found !== null) return found;
    }
    return cf.superName === null ? null : fieldOwner(cf.superName, name, desc, seen);
  };
  /** The class that declares method `name:desc` as resolved from the class named `owner` (5.4.3.3): superclasses first. */
  const methodOwner = (owner: string, name: string, desc: string): { cf: ClassFile; m: MemberInfo } | null => {
    const seen = new Set<string>();
    for (let at: string | null = owner; at !== null && !seen.has(at); ) {
      seen.add(at);
      const cf = file(at);
      if (cf === null) return null;
      const m = cf.methods.find((x) => x.name === name && x.desc === desc);
      if (m !== undefined) return { cf, m };
      at = cf.superName;
    }
    // a method found only in a superinterface is public: never protected
    return null;
  };

  return {
    lookup,
    protectedIn(owner, name, desc, field) {
      if (owner.opaque || infos.get(owner.name) !== owner || owner.name.charCodeAt(0) === 0x5b) return null;
      const found = field ? fieldOwner(owner.name, name, desc, new Set()) : methodOwner(owner.name, name, desc);
      if (found === null || (found.m.access & ACC_PROTECTED) === 0) return null;
      const declarer = lookup(found.cf.name);
      return declarer.opaque ? null : declarer;
    },
    unlinkable,
    get missing(): ReadonlySet<string> {
      if (missing === null) {
        missing = new Set<string>();
        for (const zip of zips) {
          for (const entry of zip.names) {
            if (!entry.endsWith('.class')) continue;
            let cf: ClassFile | null = null;
            try {
              const bytes = zip.read(entry);
              cf = bytes === null ? null : parsed(bytes);
            } catch {
              // unreadable: it names nothing
            }
            if (cf === null) continue;
            for (const e of cf.cp) {
              if (e === null || e.tag !== 'class') continue;
              const utf8 = cf.cp[e.name];
              if (utf8 == null || utf8.tag !== 'utf8') continue;
              let named = utf8.value;
              if (named.charCodeAt(0) === 0x5b) {
                // an array constant names its element class, when it has one
                const element = /^\[+L(.+);$/.exec(named);
                if (element === null) continue;
                named = element[1]!;
              }
              if (file(named) === null) missing.add(named);
            }
          }
        }
      }
      return missing;
    },
  };
}

/** Each loaded class as the verifier sees it: one ClassInfo per class, made on first use and never changed. */
const infoOf = new WeakMap<JClass, ClassInfo>();

/**
 * The facts of a running machine for verifying a method of `cls`: a name means the class `cls`'s own defining loader
 * has already loaded or been given under it (Loader.findLoaded: what resolution through that loader would answer
 * without asking it again), and any name it has not is `unloaded`, for the caller to load through that loader and
 * verify again. Never answers an opaque class, and never loads anything.
 */
export function loaderFacts(jvm: Jvm, cls: JClass): ClassFacts {
  const loader = cls.loader;
  const object = jvm.bootClass(OBJECT);
  const classOfInfo = new Map<ClassInfo, JClass>();
  const info = (c: JClass): ClassInfo => {
    let i = infoOf.get(c);
    if (i === undefined) {
      const component = c.componentType;
      i = {
        name: c.name,
        isInterface: c.isInterface,
        // an interface's superclass is Object to the verifier; the class records none
        superclass: c.componentType !== null || c.isInterface ? info(object) : c.superClass === null ? null : info(c.superClass),
        component: component === null || component.isPrimitive ? null : info(component),
        opaque: false,
      };
      infoOf.set(c, i);
    }
    classOfInfo.set(i, c);
    return i;
  };
  return {
    lookup(name) {
      const c = jvm.loader.findLoaded(loader, name);
      return c === null || c.isPrimitive ? 'unloaded' : info(c);
    },
    protectedIn(owner, name, desc, field) {
      const c = classOfInfo.get(owner);
      if (c === undefined || c.componentType !== null) return null;
      let declarer: JClass | null = null;
      let access = 0;
      if (field) {
        const fld = c.findField(name, desc);
        if (fld !== null) {
          declarer = fld.cls;
          access = fld.access;
        }
      } else {
        // a method found only in a superinterface is public: never protected
        const key = name + desc;
        for (let at: JClass | null = c; at !== null; at = at.superClass) {
          const m = at.methods.get(key);
          if (m !== undefined) {
            declarer = at;
            access = m.access;
            break;
          }
        }
      }
      return declarer === null || (access & ACC_PROTECTED) === 0 ? null : info(declarer);
    },
  };
}
