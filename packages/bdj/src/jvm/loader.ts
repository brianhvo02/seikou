/*
 * Original code for Seikou: class loading, linking and initialisation of the BD-J virtual machine (JVM
 * specification §5.3 to §5.5).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { ClassFormatError, UnsupportedClassVersionError, parseClassFile } from './classfile';
import type { ClassFile, CodeAttr } from './classfile';
import type { EntryInflater, ZipArchive } from './zip';
import { JavaThrowable, isWide } from './values';
import type { JObject, JValue } from './values';
import type { JThread } from './threads';
import type { Jvm, Refusal } from './jvm';
import { Invoke, ThrowResult, andThen } from './interpreter';
import type { NativeResult, Tiny } from './interpreter';
import { classOf, declareStatic, nativeData, setStatic } from './object';
import { STRESS, allocateStatics, registerClass, releaseClassIds } from './store';
import type { NativeFn } from './natives/index';
import type { IntrinsicFn, LoopHook } from './natives/intrinsics/index';
import { HOOKED_GOTO, codeChecksum, guardedHook } from './natives/intrinsics/common';
import { NoRoomForTables, tableClassInitialised, tableClassLinked, withTableRetry } from './native/tables';
import { LoadingConstraints, descriptorNames } from './constraints';
import type { BootAnswer } from './constraints';
import type { VerifyReason } from './verify/types';

/** access_flags bit: declared public (JVM Specification, Java SE 8, §4.1, §4.5, §4.6). */
export const ACC_PUBLIC = 0x0001;
/** access_flags bit: declared private (§4.5, §4.6). */
export const ACC_PRIVATE = 0x0002;
/** access_flags bit: declared protected (§4.5, §4.6). */
export const ACC_PROTECTED = 0x0004;
/** access_flags bit: declared static (§4.5, §4.6). */
export const ACC_STATIC = 0x0008;
/** access_flags bit: declared final (§4.1, §4.5, §4.6). */
export const ACC_FINAL = 0x0010;
/** access_flags bit of a method: declared synchronized (§4.6). The same bit is ACC_SUPER on a class (§4.1). */
export const ACC_SYNCHRONIZED = 0x0020;
/** access_flags bit of a method: declared native (§4.6). */
export const ACC_NATIVE = 0x0100;
/** access_flags bit of a class: an interface (§4.1). */
export const ACC_INTERFACE = 0x0200;
/** access_flags bit: an abstract class (§4.1) or method (§4.6). */
export const ACC_ABSTRACT = 0x0400;

/**
 * Where a class is in its life (§5.3 to §5.5). A class from a class file is `linked` as soon as it is defined (there
 * is no verification, and preparation is done then), so `loaded` is not used; array and primitive classes are
 * `initialized` from the start. `erroneous` is a class whose initialiser failed (§5.5 steps 10 to 12).
 */
export type ClassState = 'loaded' | 'linked' | 'initializing' | 'initialized' | 'erroneous';

/** A field of a linked class (§4.5), laid out when the class is defined (preparation, §5.4.2). */
export interface JField {
  /** The class that declares it. */
  readonly cls: JClass;
  readonly name: string;
  /** The field descriptor (§4.3.2). */
  readonly desc: string;
  /** The field's access_flags. */
  readonly access: number;
  /** Index into the object's `fields` (instance) or the class's `staticValues` (static). */
  readonly slot: number;
  readonly isStatic: boolean;
  /** A long or double, which takes two operand-stack slots. */
  readonly wide: boolean;
}

/**
 * Why a verification under `count` could not be made (verify/verified.ts loadFailure): a class its loader cannot give,
 * a class file it refused, a circular superclass, a class of the wrong kind, another linkage error, a catch type that
 * is no Class constant, or any other failure of a load.
 */
export type LoadFailure = 'missing-class' | 'class-format' | 'class-circularity' | 'class-change' | 'linkage' | 'catch-type-not-class' | 'load-failed';

/** A method of a linked class (§4.6), with what the interpreter caches on it. */
export interface JMethod {
  /** The class that declares it. */
  readonly cls: JClass;
  readonly name: string;
  /** The method descriptor (§4.3.3). */
  readonly desc: string;
  /** The method's access_flags. */
  readonly access: number;
  /** The bytecode, with any loop-hooked gotos rewritten; null for abstract and native methods. */
  readonly code: CodeAttr | null;
  /** Local-variable slots the arguments take, including `this`. */
  readonly argSlots: number;
  /** The parameters' field descriptors, in order. */
  readonly argTypes: readonly string[];
  /** The return descriptor, `V` for void. */
  readonly returnType: string;
  /** The method's index in its class's vtable; -1 for static, private and initialiser methods and interface methods. */
  vtableIndex: number;
  readonly isStatic: boolean;
  /** Declared native, or a Java method the native table replaces (NativeTable.replace). */
  readonly isNative: boolean;
  readonly isAbstract: boolean;
  readonly isSynchronized: boolean;
  /** The native table key, 'java/lang/Object.hashCode()I'. */
  readonly nativeKey: string;
  /** The native function, looked up in the native table on the first call. */
  native: NativeFn | undefined;
  /** A JS fast path the interpreter tries before the bytecode (natives/intrinsics); it may decline. */
  readonly intrinsic?: IntrinsicFn | undefined;
  /** Loop hooks (natives/intrinsics) by the pc of the goto they replace in `code`, each guarded (guardedHook). */
  readonly loopHooks?: ReadonlyMap<number, LoopHook> | undefined;
  /** The interpreter's frameless shape of a trivial method (null: none; undefined: not known yet). */
  tiny?: Tiny | null | undefined;
  /**
   * The interpreter's copy of `code`, at the same pcs, made on the method's first run: instructions whose reference
   * has been resolved are rewritten in it to quick forms (interpreter.ts), with what they resolved in `refs`.
   */
  quick?: Int32Array | undefined;
  /** The fields and methods the quick forms in `quick` refer to, by the index their instruction carries. */
  refs?: unknown[] | undefined;
  /**
   * True once the method is known to be called by pushing a frame and nothing more: bytecode that is not
   * synchronized, with no intrinsic and no frameless shape (the interpreter's cache).
   */
  plain?: boolean | undefined;
  /** How many slots a frame's local variables take (the interpreter's cache; undefined until the first call). */
  frameLocals?: number | undefined;
  /** How many slots a frame takes in all: its local variables, then its operand stack. */
  frameSlots?: number | undefined;
  /**
   * What a call of the method from the C loop needs, made on the first such call (native/driver.ts): kept on the
   * method, so that it goes with it and no other method can be handed it.
   */
  loopCall?: object | undefined;
  /**
   * The address of the method's code in the block once native/tables.ts codeFor has written it (undefined until then):
   * kept on the method, so that repeated lookups need not read its record. Code once written never moves or changes
   * its address while the method's record is live.
   */
  loopCode?: number | undefined;
  /** Per invokedynamic instruction (by pc), the linked call site. */
  callSites?: Map<number, JMethod>;
  /**
   * What verification (verify/verified.ts) decided, once it has: true for a method it accepted, or one it need not
   * verify (the JVM verifies nothing, the class library's own code, a method without code); else the reason it
   * refused, or under `count` the reason a load or resolution its verification needed failed (verified.ts
   * loadFailure: `missing-class` for a class its loader cannot give, and the others). Undefined until then, and after
   * a verification that a class load interrupted or failed.
   */
  verdict?: true | VerifyReason | LoadFailure | undefined;
  /**
   * The ret targets bitmap (the pcs after its jsr and jsr_w; null for none) of a method whose code the bytecode
   * verifier accepted; undefined for any other. Set only by verification: codeFor takes it as the sign of that.
   */
  retTargets?: Uint32Array | null | undefined;
  /**
   * The classes the references crossing into or out of the method from outside verified bytecode are tested against
   * (boundary.ts boundaryOf), made at the first test; undefined until then.
   */
  boundary?: object | undefined;
  /**
   * For a method no class declares that stands for a call site (natives/invoke.ts), the defining loader of the class
   * whose code made the call: its descriptor's classes are that loader's. Undefined for every other method.
   */
  siteLoader?: JObject | null | undefined;
  /**
   * The method's id in the block's method records (native/tables.ts), given when its class is linked in a JVM that
   * keeps them; 0 in one that does not, and for a method no class declares.
   */
  id: number;
}

/**
 * Splits a method descriptor (§4.3.3) into its parameter descriptors and return descriptor:
 * `(ILjava/lang/String;)V` gives `['I', 'Ljava/lang/String;']` and `V`. Throws ClassFormatError on an unterminated
 * class name; other malformed descriptors are not detected.
 */
export function parseMethodDescriptor(desc: string): { args: string[]; ret: string } {
  const args: string[] = [];
  let i = 1;
  while (desc.charCodeAt(i) !== 0x29) {
    const start = i;
    while (desc.charCodeAt(i) === 0x5b) i++;
    i = desc.charCodeAt(i) === 0x4c ? desc.indexOf(';', i) + 1 : i + 1;
    if (i <= start) throw new ClassFormatError(`bad method descriptor ${desc}`);
    args.push(desc.slice(start, i));
  }
  return { args, ret: desc.slice(i + 1) };
}

/** 'java/lang/String' → 'java.lang.String', as Class.getName prints it. */
export const externalName = (name: string): string => name.replace(/\//g, '.');

/** The first 16 hex digits of the FNV-1a 64 hash of `bytes`: how a class file is named where its name may not be. */
export function fnv64Hex(bytes: Uint8Array): string {
  // four 16-bit limbs, low first; the prime is 2^40 + 0x1b3
  let h0 = 0x2325, h1 = 0x8422, h2 = 0x9ce4, h3 = 0xcbf2;
  for (let i = 0; i < bytes.length; i++) {
    h0 ^= bytes[i]!;
    // h * 0x1b3 + (h << 40), mod 2^64: h's bits 0 to 7 land in limb 2's high byte, bits 8 to 23 in limb 3
    const a0 = h0 * 0x1b3;
    const a1 = h1 * 0x1b3 + (a0 >>> 16);
    const a2 = h2 * 0x1b3 + (a1 >>> 16) + ((h0 & 0xff) << 8);
    const a3 = h3 * 0x1b3 + (a2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
    h0 = a0 & 0xffff;
    h1 = a1 & 0xffff;
    h2 = a2 & 0xffff;
    h3 = a3 & 0xffff;
  }
  const hex = (n: number): string => n.toString(16).padStart(4, '0');
  return hex(h3) + hex(h2) + hex(h1) + hex(h0);
}

/** The hash a class's refusals carry when its class file is not known (an array of one, a primitive class). */
const NO_HASH = '0000000000000000';

/**
 * The hash of the class file `c` was made from (fnv64Hex), by which the JVM's reports name a class: an array class
 * gives its element class's. A class made from bytes other than the boot jars' is hashed when it is defined, if the
 * JVM verifies anything (Jvm.verify not `off`); with nothing to hash, sixteen zeros.
 */
export function classHash(c: JClass): string {
  let e = c;
  while (e.componentType !== null) e = e.componentType;
  if (e.fileHash === undefined && e.hashBytes !== undefined) {
    const bytes = e.hashBytes();
    e.fileHash = bytes === null ? NO_HASH : fnv64Hex(bytes);
  }
  return e.fileHash ?? NO_HASH;
}

/**
 * The names under which the class library defines classes into the bootstrap loader at run time, by Unsafe.defineClass
 * or a proxy with no loader: BoundMethodHandle's species, which it spins when it first needs one the jar lacks, and
 * proxies of public interfaces. A definition into the bootstrap loader under any other name is refused, so that no
 * class made at run time can take a name the class library's code names.
 */
const BOOT_GENERATED: readonly RegExp[] = [/^java\/lang\/invoke\/BoundMethodHandle\$Species_[LIJFD][LIJFD0-9]*$/, /^com\/sun\/proxy\/\$Proxy[0-9]+$/];

/**
 * Whether the class library itself defines classes of `name` into the bootstrap loader at run time: by
 * Unsafe.defineClass or a proxy (`host` null), or by Unsafe.defineAnonymousClass with `host`, a class of the bootstrap
 * loader, where the only name it gives is the lambda metafactory's, the host's own name followed by `$$Lambda$` and a
 * number (so in the host's package, never another's).
 */
export function bootGeneratedName(name: string, host: string | null): boolean {
  if (host === null) return BOOT_GENERATED.some((r) => r.test(name));
  const rest = name.startsWith(`${host}$$Lambda$`) ? name.slice(host.length + 9) : '';
  return /^[0-9]+$/.test(rest);
}

/** The names reflection's accessor generator gives the classes it defines (sun.reflect.MethodAccessorGenerator). */
const REFLECTION_ACCESSOR = /^sun\/reflect\/Generated(SerializationConstructor|Constructor|Method)Accessor[0-9]+$/;

/** Where a class's bytes came from, which decides what it is trusted with (JClass.fromBootJars, JClass.reflectionAccessor). */
type Origin = 'boot-jars' | 'reflection-accessor' | 'other';

/** A field descriptor (§4.3.2). */
const FIELD_DESCRIPTOR = /^\[*(?:[BCDFIJSZ]|L[^;[.]+;)$/;
/** A method descriptor (§4.3.3). */
const METHOD_DESCRIPTOR = /^\((?:\[*(?:[BCDFIJSZ]|L[^;[.]+;))*\)(?:V|\[*(?:[BCDFIJSZ]|L[^;[.]+;))$/;

/**
 * A copy of a method's code with each hooked goto rewritten to HOOKED_GOTO; the hooks were written for this exact
 * bytecode, so any other code is a build error.
 */
function hookedCode(key: string, code: CodeAttr, hooks: readonly LoopHook[]): CodeAttr {
  const bytes = code.code.slice();
  for (const h of hooks) {
    if (codeChecksum(code.code) !== h.checksum || bytes[h.pc] !== 0xa7) {
      throw new Error(`loop hook ${key}@${h.pc} does not match the bytecode (checksum ${codeChecksum(code.code).toString(16)})`);
    }
    for (const slot of Object.keys(h.refs ?? {})) {
      if (!(Number(slot) >= 0 && Number(slot) < code.maxLocals)) throw new Error(`loop hook ${key}@${h.pc} names local ${slot}, past the method's ${code.maxLocals}`);
    }
    bytes[h.pc] = HOOKED_GOTO;
  }
  return { ...code, code: bytes };
}

/** Bytes per array element by primitive component descriptor; a reference component is absent (4 bytes, an offset). */
const ELEMENT_BYTES: Readonly<Record<string, number>> = { Z: 1, B: 1, C: 2, S: 2, I: 4, F: 4, J: 8, D: 8 };

const packageOf = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('/')));

interface JClassInit {
  readonly name: string;
  readonly file: ClassFile | null;
  readonly superClass: JClass | null;
  readonly interfaces: readonly JClass[];
  readonly loader: JObject | null;
  readonly protectionDomain: JObject | null;
  readonly componentType: JClass | null;
  readonly primitive: boolean;
  /** For primitive classes, whose name is 'int' but descriptor 'I'. */
  readonly descriptor?: string;
  /** java/lang/Object, which interface method resolution searches (interfaces have no superclass here). */
  readonly objectClass: JClass | null;
  /** Native-table keys of Java methods the VM implements natively instead of running their bytecode. */
  readonly replaced?: ReadonlySet<string>;
  /** Intrinsics by native-table key: Java methods with a JS fast path that falls back to their bytecode. */
  readonly intrinsics?: ReadonlyMap<string, IntrinsicFn>;
  /** Loop hooks by native-table key. */
  readonly loopHooks?: ReadonlyMap<string, readonly LoopHook[]>;
  /** The loader's list of the classes it made, which the new class joins (to release their ids when the JVM goes). */
  readonly classById?: JClass[];
  /** The JVM's list of class ids, which the new class's ids join (Jvm.dispose releases them). */
  readonly ids?: number[];
  /** Whether the bytes came from the boot class path's jars (JClass.fromBootJars). */
  readonly fromBootJars?: boolean;
  /** The host of a class Unsafe.defineAnonymousClass made (JClass.host). */
  readonly host?: JClass | null;
  /** Whether the class is one reflection's accessor generator made (JClass.reflectionAccessor). */
  readonly reflectionAccessor?: boolean;
}

/** A class's statics object found no room in the heap: the loader throws OutOfMemoryError for it. */
class NoRoomForStatics extends Error {
  /** `cls` is the class, made only in part, whose statics found no room. */
  constructor(readonly cls: JClass) {
    super(`no room in the BD-J heap for the static fields of ${cls.name}`);
  }
}

/**
 * A loaded and linked class, array class or primitive class, with its fields laid out, its vtable built and its
 * constant-pool resolutions cached. Classes are identified by name and defining loader (§5.3).
 */
export class JClass {
  /** The internal name (`java/lang/String`, `[I`), or `int` and the like for a primitive class. */
  readonly name: string;
  /** The parsed class file; null for array and primitive classes. */
  readonly file: ClassFile | null;
  /** Null for java/lang/Object, interfaces and primitive classes. */
  readonly superClass: JClass | null;
  /** The direct superinterfaces. */
  readonly interfaces: readonly JClass[];
  /** The defining Java class loader; null for the bootstrap loader. */
  readonly loader: JObject | null;
  /**
   * Whether the class was made from bytes the boot class path's jars returned, by the bootstrap loader's own loading
   * (Loader.loadBoot): the class library, verified when it is built. A class the bootstrap loader is given by any
   * other route (Unsafe.defineClass or a proxy with no loader, an anonymous class of a boot host) is not; nor is an
   * array or primitive class. What is trusted as the class library's code asks this, never `loader === null`.
   */
  readonly fromBootJars: boolean;
  /**
   * Whether the class is a test's stand-in for a class of the library (Loader.defineLibraryClass): it binds and is
   * trusted as fromBootJars says, except that its code, which no build verified, is given the structural check before
   * the C loop runs it (codeFor), as any other class's is.
   */
  libraryStandIn = false;
  /** The host class of a class made by Unsafe.defineAnonymousClass, whose access it shares; null for any other. */
  readonly host: JClass | null;
  /**
   * Whether the class is one the class library's reflection made for itself: an accessor its generator defined, by
   * Unsafe.defineClass, into one of its own DelegatingClassLoaders (Loader.defineAtRunTime). Such a class, like the
   * class library's own subclasses of MagicAccessorImpl, takes no access checks (access.ts); no other class does,
   * whatever its name or superclass.
   */
  readonly reflectionAccessor: boolean;
  /** The class file's hash once known (classHash); undefined until then. */
  fileHash: string | undefined = undefined;
  /** Reads the class file again from the boot jars, for the hash of a class made from them (classHash). */
  hashBytes: (() => Uint8Array | null) | undefined = undefined;
  /** The ProtectionDomain the class was defined with, for AccessController; null for boot classes. */
  readonly protectionDomain: JObject | null;
  state: ClassState = 'linked';
  /** The thread running the initialiser while `initializing`. */
  initThread: JThread | null = null;
  /** The exception the failed initialiser threw, once `erroneous`. */
  initError: JObject | null = null;
  /** Every instance field, the superclass's first, in slot order. */
  readonly instanceFields: readonly JField[];
  /**
   * The offset of the object in the heap holding the class's own static fields by slot, laid out as an instance's
   * fields are (object.ts getStatic); 0 for a class with none. A root of the collector.
   */
  statics = 0;
  /** The class id of the statics object's shape; 0 with no statics object. */
  staticsId = 0;
  /** Virtual methods by vtable index, for invokevirtual; empty for interfaces. */
  readonly vtable: JMethod[];
  /** The declared methods, keyed by name and descriptor (`toString()Ljava/lang/String;`). */
  readonly methods: ReadonlyMap<string, JMethod>;
  /** The java.lang.Class instance, made by Jvm.mirror on first use. */
  mirror: JObject | null = null;
  /** Class.setSigners. */
  signers: JObject | null = null;
  /** The component class of an array class; null otherwise. */
  readonly componentType: JClass | null;
  readonly isInterface: boolean;
  readonly isPrimitive: boolean;
  /** The class's access_flags; public, final and abstract for array and primitive classes. */
  readonly access: number;
  /** The field descriptor naming this class: 'I', '[I', 'Ljava/lang/String;'. */
  readonly descriptor: string;
  /** Per constant-pool index, the resolved class, field, method or interned string. */
  readonly resolved: unknown[];
  /**
   * The objects `resolved` holds besides interned strings (method types and handles that ldc resolved, an anonymous
   * class's patches): roots of the collector for the class's life.
   */
  readonly constantRefs: JObject[] = [];
  /** The number identifying the class in the heap's class table (store.ts), unique across every live JVM; never 0. */
  readonly classId: number;
  /** Bytes per element of an array class's instances (1, 2, 4 or 8, a reference taking 4); 0 for other classes. */
  readonly elementBytes: number;
  /** The slots of the instance fields that hold references (descriptors starting `L` or `[`), the superclass's first. */
  readonly refSlots: Int32Array;
  /** The array class whose components are this class, once created. */
  arrayType: JClass | null = null;
  /** Receiver-class dispatch cache for interface methods. */
  readonly dispatch = new Map<JMethod, JMethod>();
  private readonly declared = new Map<string, JField>();
  private readonly objectClass: JClass | null;
  private ifaceSet: Set<JClass> | null = null;
  /** Per static slot, whether it holds a reference. */
  private readonly staticRefs: boolean[] = [];
  /** Whether the statics are laid out (makeStatics has run): no static may be added after. */
  private staticsLaidOut = false;
  private readonly ids: number[] | undefined;
  private supersToInit: readonly JClass[] | null = null;

  constructor(init: JClassInit) {
    this.name = init.name;
    this.file = init.file;
    this.superClass = init.superClass;
    this.interfaces = init.interfaces;
    this.loader = init.loader;
    this.fromBootJars = init.fromBootJars === true;
    this.host = init.host ?? null;
    this.reflectionAccessor = init.reflectionAccessor === true;
    this.protectionDomain = init.protectionDomain;
    this.componentType = init.componentType;
    this.isPrimitive = init.primitive;
    this.objectClass = init.objectClass;
    const file = init.file;
    this.access = file ? file.access : ACC_PUBLIC | ACC_FINAL | ACC_ABSTRACT;
    this.isInterface = file !== null && (file.access & ACC_INTERFACE) !== 0;
    this.descriptor = init.descriptor ?? (init.componentType ? init.name : `L${init.name};`);
    this.resolved = file ? new Array<unknown>(file.cp.length) : [];
    if (!file) this.state = 'initialized';

    const instanceFields = init.superClass ? [...init.superClass.instanceFields] : [];
    for (const f of file?.fields ?? []) { // not a Java object
      const isStatic = (f.access & ACC_STATIC) !== 0;
      const slot = isStatic ? declareStatic(this, f.desc) : instanceFields.length;
      const field: JField = { cls: this, name: f.name, desc: f.desc, access: f.access, slot, isStatic, wide: isWide(f.desc) };
      this.declared.set(f.name + f.desc, field);
      if (!isStatic) instanceFields.push(field);
    }
    this.instanceFields = instanceFields;
    const refSlots: number[] = [];
    for (const f of instanceFields) {
      const c = f.desc.charCodeAt(0);
      if (c === 0x4c || c === 0x5b) refSlots.push(f.slot);
    }
    this.refSlots = Int32Array.from(refSlots);
    const component = init.componentType?.descriptor;
    this.elementBytes = component === undefined ? 0 : (ELEMENT_BYTES[component] ?? 4);
    this.classId = registerClass(this, {
      slots: instanceFields.length,
      refSlots: this.refSlots,
      elementBytes: this.elementBytes,
      refElements: component !== undefined && ELEMENT_BYTES[component] === undefined,
    });
    init.classById?.push(this);
    this.ids = init.ids;
    this.ids?.push(this.classId);
    this.makeStatics();

    const methods = new Map<string, JMethod>();
    for (const m of file?.methods ?? []) {
      const { args, ret } = parseMethodDescriptor(m.desc);
      const isStatic = (m.access & ACC_STATIC) !== 0;
      let argSlots = isStatic ? 0 : 1;
      for (const a of args) argSlots += isWide(a) ? 2 : 1;
      const key = `${init.name}.${m.name}${m.desc}`;
      // intrinsics and loop hooks are written for the class library's own classes, never for a disc's class that
      // happens to have the same name, nor for one defined at run time into the bootstrap loader
      const boot = this.fromBootJars;
      const hooks = boot ? init.loopHooks?.get(key) : undefined;
      methods.set(m.name + m.desc, {
        cls: this,
        name: m.name,
        desc: m.desc,
        access: m.access,
        code: hooks && m.code ? hookedCode(key, m.code, hooks) : m.code,
        argSlots,
        argTypes: args,
        returnType: ret,
        vtableIndex: -1,
        isStatic,
        isNative: (m.access & ACC_NATIVE) !== 0 || init.replaced?.has(`${init.name}.${m.name}${m.desc}`) === true,
        isAbstract: (m.access & ACC_ABSTRACT) !== 0,
        isSynchronized: (m.access & ACC_SYNCHRONIZED) !== 0,
        nativeKey: `${init.name}.${m.name}${m.desc}`,
        native: undefined,
        intrinsic: boot ? init.intrinsics?.get(key) : undefined,
        loopHooks: hooks ? new Map(hooks.map((h) => [h.pc, guardedHook(h)])) : undefined,
        plain: undefined,
        frameLocals: undefined,
        frameSlots: undefined,
        loopCall: undefined,
        loopCode: undefined,
        tiny: undefined,
        quick: undefined,
        refs: undefined,
        verdict: undefined,
        retTargets: undefined,
        id: 0,
      });
    }
    this.methods = methods;
    this.vtable = this.isInterface ? [] : this.buildVtable(methods);
    for (const key of init.replaced ?? []) {
      if (!key.startsWith(`${init.name}.`)) continue;
      // A replacement whose key no longer names a Java method would silently leave the bytecode running.
      const m = methods.get(key.slice(init.name.length + 1));
      if (!m?.code) throw new Error(`replaced native ${key} names no method with code in ${init.name}`);
    }
    for (const key of this.fromBootJars ? (init.intrinsics?.keys() ?? []) : []) {
      if (!key.startsWith(`${init.name}.`)) continue;
      // An intrinsic whose key no longer names a Java method would silently stop applying; one on a synchronized
      // method would skip its monitor.
      const m = methods.get(key.slice(init.name.length + 1));
      if (!m?.code || m.isSynchronized) throw new Error(`intrinsic ${key} names no unsynchronized method with code in ${init.name}`);
    }
  }

  /**
   * Adds a static slot and returns it (object.ts declareStatic). Statics are laid out while the class is made, before
   * its statics object exists, and never after: quickened getstatic and putstatic hold the statics object's address,
   * so it must never be replaced. Throws once the statics object has been made.
   */
  addStatic(isRef: boolean): number {
    if (this.staticsLaidOut) throw new Error(`${this.name} has its statics object already: a static field cannot be added to it`);
    this.staticRefs.push(isRef);
    return this.staticRefs.length - 1;
  }

  /**
   * Makes the statics object for the slots laid out; ends the layout. Throws NoRoomForStatics when the heap has no
   * room for it, even in its reserve.
   */
  private makeStatics(): void {
    this.staticsLaidOut = true;
    const n = this.staticRefs.length;
    if (n === 0) return;
    const refSlots: number[] = [];
    this.staticRefs.forEach((r, i) => r && refSlots.push(i));
    const made = allocateStatics(n, Int32Array.from(refSlots));
    if (made === null) throw new NoRoomForStatics(this);
    this.statics = made.at;
    this.staticsId = made.id;
    this.ids?.push(made.id);
  }

  /** Overriding (§5.4.5) by name and descriptor; a package-private method is overridden only from its runtime package. */
  private buildVtable(methods: ReadonlyMap<string, JMethod>): JMethod[] {
    const vtable = this.superClass ? [...this.superClass.vtable] : [];
    const byKey = new Map<string, number[]>();
    vtable.forEach((m, i) => {
      const k = m.name + m.desc;
      const list = byKey.get(k);
      if (list) list.push(i);
      else byKey.set(k, [i]);
    });
    for (const m of methods.values()) {
      if (m.isStatic || (m.access & ACC_PRIVATE) !== 0 || m.name === '<init>' || m.name === '<clinit>') continue;
      for (const i of byKey.get(m.name + m.desc) ?? []) {
        const sm = vtable[i]!;
        if ((sm.access & (ACC_PUBLIC | ACC_PROTECTED)) !== 0 || this.samePackage(sm.cls)) {
          vtable[i] = m;
          if (m.vtableIndex < 0) m.vtableIndex = i;
        }
      }
      if (m.vtableIndex < 0) {
        m.vtableIndex = vtable.length;
        vtable.push(m);
      }
    }
    return vtable;
  }

  /** Whether both classes are in the same runtime package (§5.3): the same defining loader and package name. */
  samePackage(other: JClass): boolean {
    return this.loader === other.loader && packageOf(this.name) === packageOf(other.name);
  }

  /** Every superinterface, direct or not, of this class, its superclasses and their interfaces. */
  allInterfaces(): ReadonlySet<JClass> {
    if (!this.ifaceSet) {
      const set = new Set<JClass>(this.superClass?.allInterfaces());
      for (const i of this.interfaces) {
        set.add(i);
        for (const j of i.allInterfaces()) set.add(j);
      }
      this.ifaceSet = set;
    }
    return this.ifaceSet;
  }

  /** Assignability as checkcast and instanceof define it (§6.5), including interfaces and arrays. */
  isSubclassOf(other: JClass): boolean {
    if (this === other) return true;
    if (other.isPrimitive || this.isPrimitive) return false;
    if (other.isInterface) return this.allInterfaces().has(other);
    if (other.superClass === null && !other.componentType) return true; // java/lang/Object
    if (this.componentType) {
      const a = this.componentType;
      const b = other.componentType;
      if (!b) return false;
      return a.isPrimitive || b.isPrimitive ? a === b : a.isSubclassOf(b);
    }
    for (let c = this.superClass; c; c = c.superClass) if (c === other) return true;
    return false;
  }

  /** Method resolution (§5.4.3.3): this class, its superclasses, then the maximally specific superinterface method. */
  findMethod(name: string, desc: string): JMethod | null {
    const key = name + desc;
    for (let c: JClass | null = this; c; c = c.superClass) {
      const m = c.methods.get(key);
      if (m) return m;
    }
    return maximallySpecific(this.allInterfaces(), key, true);
  }

  /** Interface method resolution (§5.4.3.4): this interface, public methods of Object, then superinterfaces. */
  findInterfaceMethod(name: string, desc: string): JMethod | null {
    const key = name + desc;
    const own = this.methods.get(key);
    if (own) return own;
    const om = this.objectClass?.methods.get(key);
    if (om && (om.access & ACC_PUBLIC) !== 0 && !om.isStatic) return om;
    return maximallySpecific(this.allInterfaces(), key, true);
  }

  /** Field resolution (§5.4.3.2): this class, its superinterfaces, then its superclasses in turn; null when none declares it. */
  findField(name: string, desc: string): JField | null {
    const key = name + desc;
    for (let c: JClass | null = this; c; c = c.superClass) {
      const f = c.declared.get(key);
      if (f) return f;
      for (const i of c.interfaces) {
        const g = i.findField(name, desc);
        if (g) return g;
      }
    }
    return null;
  }

  /** A field this class itself declares, static or not. */
  declaredField(name: string, desc: string): JField | undefined {
    return this.declared.get(name + desc);
  }

  /** The fields this class itself declares, in class-file order. */
  get declaredFields(): IterableIterator<JField> {
    return this.declared.values();
  }

  /** The superclass and the superinterfaces with non-abstract instance methods, initialised before this class (§5.5 step 7). */
  get initSupers(): readonly JClass[] {
    if (!this.supersToInit) {
      const list: JClass[] = [];
      if (!this.isInterface) {
        if (this.superClass) list.push(this.superClass);
        const seen = new Set<JClass>();
        const visit = (i: JClass): void => {
          for (const j of i.interfaces) visit(j);
          if (seen.has(i)) return;
          seen.add(i);
          for (const m of i.methods.values()) {
            if (!m.isStatic && !m.isAbstract) {
              list.push(i);
              break;
            }
          }
        };
        for (const i of this.interfaces) visit(i);
      }
      this.supersToInit = list;
    }
    return this.supersToInit;
  }
}

/** The one non-abstract candidate that no other candidate overrides; else, when allowed, any abstract candidate. */
function maximallySpecific(ifaces: ReadonlySet<JClass>, key: string, allowAbstract: boolean, work?: SelectionWork): JMethod | null {
  const found: JMethod[] = [];
  let abstract: JMethod | null = null;
  for (const i of ifaces) {
    const m = i.methods.get(key);
    if (!m || (m.access & (ACC_PRIVATE | ACC_STATIC)) !== 0) continue;
    if (m.isAbstract) abstract ??= m;
    else found.push(m);
  }
  if (work !== undefined) work.units += ifaces.size + 2 * found.length;
  if (found.length === 0) return allowAbstract ? abstract : null;
  // the one maximally specific method, when there is one, is the one every other's interface is a superinterface of:
  // the scan ends at it, and the check that follows says whether it is that
  let best = found[0]!;
  for (const n of found) if (n !== best && n.cls.isSubclassOf(best.cls)) best = n;
  if (found.every((m) => m === best || best.cls.isSubclassOf(m.cls))) return best;
  if (!allowAbstract) return null;
  // two or more: resolution takes the first of them
  const specific = found.filter((m) => !found.some((n) => n !== m && n.cls.isSubclassOf(m.cls)));
  return specific[0] ?? abstract;
}

/**
 * Method selection for invokeinterface and for interface methods reached by invokevirtual, as those instructions
 * describe it (§6.5): the receiver's class and its superclasses, then the maximally specific superinterface method.
 * Null when there is none (the caller throws AbstractMethodError). Cached per receiver class.
 */
export function selectMethod(receiver: JClass, resolved: JMethod): JMethod | null {
  const hit = receiver.dispatch.get(resolved);
  if (hit) return hit;
  const selected = selectUncached(receiver, resolved);
  if (selected) receiver.dispatch.set(resolved, selected);
  return selected;
}

/** selectMethod's choice, made afresh and not cached. */
function selectUncached(receiver: JClass, resolved: JMethod): JMethod | null {
  return selectByKey(receiver, resolved.name + resolved.desc);
}

/** selectMethod's choice for a method of name and descriptor `key`, counting its steps in `work`. */
function selectByKey(receiver: JClass, key: string, work?: SelectionWork): JMethod | null {
  let selected: JMethod | null = null;
  for (let c: JClass | null = receiver; c && !selected; c = c.superClass) {
    if (work !== undefined) work.units++;
    const m = c.methods.get(key);
    if (m && !m.isStatic) selected = m;
  }
  return selected ?? maximallySpecific(receiver.allInterfaces(), key, false, work);
}

/** The steps `selections` has taken, for a bound on them. */
export interface SelectionWork {
  units: number;
}

/**
 * The pairs of a method the interpreters may run for a call on an instance of `cls` and a method the call may have
 * resolved to, where the two differ and `cls`'s superclass, linked before it, did not already give the pair, asked of
 * the code the interpreters select with. invokevirtual of a class's method runs the vtable's entry at its index;
 * invokespecial from a subclass runs `findMethod`'s answer; invokeinterface, invokevirtual of an interface's method,
 * the C loop's interface tables and reflection run selectMethod's choice. So:
 * - for each index of the superclass's vtable whose entry `cls` replaces: the new entry with the superclass's (which
 *   was paired, as the superclass linked, with every earlier declaration at that index);
 * - for each method `cls` declares: it with the nearest instance method of its name and descriptor a superclass
 *   declares (paired in turn with the next one up as its own class linked);
 * - for each name and descriptor `cls` declares, or an interface new to `cls` (not one of the superclass's) declares:
 *   selectMethod's choice with every superinterface's method of it. Any other's choice and declarations are the
 *   superclass's, paired as it linked.
 * The loading constraints are an equivalence per class name, so pairs chained this way bind every declaration up the
 * hierarchy to what runs. An interface is never a receiver's class and gives none. `work`, when given, counts the
 * steps: the superclass's vtable, plus for each method `cls` declares the superclasses walked, plus for each name and
 * descriptor looked at the superclasses walked and twice the superinterfaces, so linear in the hierarchy for each.
 */
export function selections(cls: JClass, work?: SelectionWork): [selected: JMethod, resolved: JMethod][] {
  const pairs: [JMethod, JMethod][] = [];
  if (cls.isInterface || cls.isPrimitive || cls.componentType !== null) return pairs;
  const instance = (m: JMethod): boolean => !m.isStatic && (m.access & ACC_PRIVATE) === 0 && m.name !== '<init>' && m.name !== '<clinit>';
  const sup = cls.superClass;
  const inherited = sup?.vtable ?? [];
  if (work !== undefined) work.units += inherited.length;
  for (let i = 0; i < inherited.length; i++) {
    const v = cls.vtable[i];
    if (v !== undefined && v !== inherited[i]) pairs.push([v, inherited[i]!]);
  }
  const keys = new Set<string>();
  for (const m of cls.methods.values()) {
    if (m.name === '<init>' || m.name === '<clinit>') continue;
    const key = m.name + m.desc;
    keys.add(key);
    for (let c = sup; c !== null; c = c.superClass) {
      if (work !== undefined) work.units++;
      const d = c.methods.get(key);
      if (d !== undefined && instance(d)) {
        pairs.push([m, d]);
        break;
      }
    }
  }
  const all = cls.allInterfaces();
  const before = sup?.allInterfaces();
  for (const i of all) {
    if (before?.has(i) === true) continue;
    for (const im of i.methods.values()) if (im.name !== '<clinit>') keys.add(im.name + im.desc);
  }
  for (const key of keys) {
    const s = selectByKey(cls, key, work);
    if (s === null) continue;
    if (work !== undefined) work.units += all.size;
    for (const i of all) {
      const im = i.methods.get(key);
      if (im !== undefined && im !== s && !im.isStatic && (im.access & ACC_PRIVATE) === 0) pairs.push([s, im]);
    }
  }
  return pairs;
}

/**
 * The boot class path: jars searched in order, the first holding an entry wins. Deflated entries go through
 * `inflater` when one is given (ZipArchive.read).
 */
export class ClassPath {
  constructor(
    private readonly jars: readonly ZipArchive[],
    private readonly inflater?: EntryInflater,
  ) {}

  /** The bytes of a class file such as `java/lang/Object.class`; null when no jar has it. */
  find(classFileName: string): Uint8Array | null {
    return this.findResource(classFileName);
  }

  /** The bytes of a jar entry by its path in the jar; null when no jar has it. Throws ZipError on a corrupt entry. */
  findResource(name: string): Uint8Array | null {
    for (const jar of this.jars) {
      const data = jar.read(name, this.inflater);
      if (data) return data;
    }
    return null;
  }
}

/**
 * Thrown by class resolution from a class a Java class loader defined, when that loader has not loaded the name yet:
 * the caller runs `work` (the loader's loadClass) and then retries what it was doing.
 */
export class LoadPending {
  constructor(readonly work: NativeResult) {}
}

/** Runs `fn`, and again after each class load it has to wait for. */
export function retrying(fn: () => NativeResult): NativeResult {
  try {
    return fn();
  } catch (e) {
    if (e instanceof LoadPending) return andThen(e.work, () => retrying(fn));
    throw e;
  }
}

const PRIMITIVE_NAMES = { I: 'int', J: 'long', F: 'float', D: 'double', Z: 'boolean', B: 'byte', C: 'char', S: 'short', V: 'void' } as const;
type PrimitiveCode = keyof typeof PRIMITIVE_NAMES;

/**
 * Loads, links and initialises classes (§5.3 to §5.5): the bootstrap loader over the boot class path, classes Java
 * class loaders define, array and primitive classes, and the record of which loader initiated which name. One per
 * JVM. Its errors are Java exceptions thrown as JavaThrowable; resolution through a Java class loader throws
 * LoadPending.
 */
export class Loader {
  /** Every class this loader has made, in the order made; their ids are in the heap's class table (store.ts). */
  readonly classById: JClass[] = [];
  private readonly boot = new Map<string, JClass>();
  /** Per Java class loader (its offset), the classes it defined or initiated loading of (§5.3). The keys are roots. */
  private readonly byLoader = new Map<number, Map<string, JClass>>();
  private readonly defining = new Set<string>();
  private readonly primitives = new Map<string, JClass>();
  private anonymousCount = 0;
  private booleans = 0;
  /** Classes defined from class files, and the class-file bytes they keep (memory accounting). */
  private definedClasses = 0;
  private classFileBytes = 0;
  private overBudget = false;
  /** Per protection domain, the classes ClassLoader.checkPackageAccess has passed for it (packageAccessCheck). */
  private readonly packageChecked = new Map<JObject, Set<JClass>>();
  /**
   * The loading constraints (§5.3.4), kept when the JVM verifies anything (Jvm.verify not `off`); empty otherwise. The
   * loaders it names are roots, as this loader's own table's are.
   */
  readonly constraints: LoadingConstraints;
  /** The names the bootstrap loader has been found never to load (bootAnswer): the boot jars are fixed. */
  private readonly bootNever = new Set<string>();
  /** The steps every `selections` of this loader's links has taken (a bound tests hold it to). */
  readonly selectionWork: SelectionWork = { units: 0 };

  constructor(
    private readonly jvm: Jvm,
    readonly bootPath: ClassPath,
    /** The class ids of every class this loader makes and of their statics objects, as the heap's table has them. */
    readonly ids: number[] = [],
  ) {
    this.constraints = new LoadingConstraints(
      (loader, name) => this.byLoader.get(loader)?.get(name) ?? null,
      (name) => this.bootAnswer(name),
    );
  }

  /**
   * The bootstrap loader's class of `name` for a loading constraint, asked as the bootstrap loader joins one: the class
   * it has, else the class it loads from the boot jars now (loading defines and links, it initialises nothing and asks
   * no Java code), else `none` when the jars do not hold the name or the class cannot link (its superclass or an
   * interface is missing at some distance): the jars are fixed, so it can never load one. A name the class library
   * defines into the bootstrap loader at run time (bootGeneratedName) is not decided until it is defined (null).
   */
  private bootAnswer(name: string): BootAnswer {
    const hit = this.boot.get(name);
    if (hit !== undefined) return hit;
    if (this.bootNever.has(name)) return 'none';
    // the jars first: a name they hold is theirs, whatever its shape
    if (this.bootPath.find(`${name}.class`) === null) {
      if (bootGeneratedName(name, null)) return null;
      this.bootNever.add(name);
      return 'none';
    }
    let c: JClass | null;
    try {
      c = this.loadBoot(name);
    } catch (e) {
      // what the jars hold that cannot link is NoClassDefFoundError or another LinkageError; anything else (no room
      // for the class) is not an answer
      const linkage = this.boot.get('java/lang/LinkageError');
      if (!(e instanceof JavaThrowable) || linkage === undefined || !classOf(e.obj).isSubclassOf(linkage)) throw e;
      c = null;
    }
    if (c !== null) return c;
    this.bootNever.add(name);
    return 'none';
  }

  /**
   * The collector's roots this loader holds: each class's mirror, initialisation error, signers, statics object,
   * defining loader and protection domain, the objects its constant pool resolved to besides interned strings (method
   * types and handles, an anonymous class's patches), and the Java class loaders its table is kept by.
   */
  roots(exact: (at: number) => void): void {
    for (const c of this.classById) {
      if (c.mirror !== null) exact(c.mirror);
      if (c.initError !== null) exact(c.initError);
      if (c.signers !== null) exact(c.signers);
      if (c.statics !== 0) exact(c.statics);
      if (c.loader !== null) exact(c.loader);
      if (c.protectionDomain !== null) exact(c.protectionDomain);
      for (const r of c.constantRefs) exact(r);
    }
    for (const l of this.byLoader.keys()) exact(l);
    for (const l of this.constraints.loaders()) exact(l);
  }

  /** The class id of boolean[] (bastore stores the low bit only into one), made on first use. */
  get booleanArrayId(): number {
    return (this.booleans ||= this.arrayOf(this.primitive('Z')).classId);
  }

  /** The boot loader's class `name` when it is loaded already; undefined otherwise, and nothing is loaded. */
  bootLoaded(name: string): JClass | undefined {
    return this.boot.get(name);
  }

  /** Bootstrap loading (§5.3.1); null when the class path has no such class. Throws ClassFormatError and the like for a bad class file. */
  loadBoot(name: string): JClass | null {
    const hit = this.boot.get(name);
    if (hit) return hit;
    if (name.charCodeAt(0) === 0x5b) {
      const component = this.bootComponent(name.slice(1));
      return component ? this.arrayOf(component) : null;
    }
    const bytes = this.bootPath.find(`${name}.class`);
    return bytes ? this.defineFrom(name, bytes, null, null, 'boot-jars') : null;
  }

  private bootComponent(desc: string): JClass | null {
    const c = desc.charCodeAt(0);
    if (c === 0x4c) return this.loadBoot(desc.slice(1, -1));
    if (c === 0x5b) return this.loadBoot(desc);
    return desc.length === 1 && desc in PRIMITIVE_NAMES && desc !== 'V' ? this.primitive(desc as PrimitiveCode) : null;
  }

  /**
   * Resolves a class name as seen from `from` (§5.4.3.1); throws NoClassDefFoundError, or LoadPending when
   * `from`'s Java class loader has to be asked first.
   */
  resolveClass(from: JClass, name: string): JClass {
    return this.resolveIn(from.loader, name);
  }

  /** The class `loader` has defined or loaded under `name`, if any; arrays of such classes too. */
  findLoaded(loader: JObject | null, name: string): JClass | null {
    if (loader === null) return this.boot.get(name) ?? null;
    if (name.charCodeAt(0) === 0x5b) {
      const component = this.componentIn(loader, name.slice(1), false);
      return component ? this.arrayOf(component) : null;
    }
    return this.byLoader.get(loader)?.get(name) ?? null;
  }

  /** Resolution in a given loader's name space (null: the bootstrap loader). */
  resolveIn(loader: JObject | null, name: string): JClass {
    if (loader === null) {
      const c = this.loadBoot(name);
      if (!c) throw this.error('java/lang/NoClassDefFoundError', name);
      return c;
    }
    if (name.charCodeAt(0) === 0x5b) return this.arrayOf(this.componentIn(loader, name.slice(1), true)!);
    const hit = this.byLoader.get(loader)?.get(name);
    if (hit) return hit;
    throw new LoadPending(this.loadVia(loader, name, true));
  }

  private componentIn(loader: JObject, desc: string, resolve: boolean): JClass | null {
    const c = desc.charCodeAt(0);
    if (c === 0x4c) {
      const inner = desc.slice(1, -1);
      return resolve ? this.resolveIn(loader, inner) : this.findLoaded(loader, inner);
    }
    if (c === 0x5b) return resolve ? this.resolveIn(loader, desc) : this.findLoaded(loader, desc);
    if (desc.length === 1 && desc in PRIMITIVE_NAMES && desc !== 'V') return this.primitive(desc as PrimitiveCode);
    throw this.error('java/lang/NoClassDefFoundError', `[${desc}`);
  }

  /**
   * Asks a Java class loader for a class (`loader.loadClass(name)`) and records the loader as an initiating loader of
   * the result. For resolution, a ClassNotFoundException becomes NoClassDefFoundError, as in HotSpot; a class of
   * another name given back is NoClassDefFoundError for resolution and ClassNotFoundException otherwise
   * (Class.forName), whatever the verification switch.
   */
  loadVia(loader: JObject, name: string, forResolution: boolean): NativeResult {
    const base = this.loadBoot('java/lang/ClassLoader')!.methods.get('loadClass(Ljava/lang/String;)Ljava/lang/Class;')!;
    const target = classOf(loader).vtable[base.vtableIndex] ?? base;
    return new Invoke(
      target,
      [loader, this.jvm.heap.newString(externalName(name))],
      (ret) => {
        if (ret === null || ret === undefined) return this.jvm.throwNew('java/lang/NoClassDefFoundError', name);
        const c = nativeData(ret as JObject) as JClass;
        // the class a loader gives for a name is the class of that name (§5.3.2): any other, a primitive class
        // included, is no answer, as HotSpot treats it: for resolution NoClassDefFoundError, and for Class.forName a
        // class not found (ClassNotFoundException), as when the loader finds none
        if (c.name !== name) {
          const why = `${forResolution ? name : externalName(name)} (the class loader gave ${externalName(c.name)})`;
          return this.jvm.throwNew(forResolution ? 'java/lang/NoClassDefFoundError' : 'java/lang/ClassNotFoundException', why);
        }
        if (this.jvm.verify !== 'off') {
          // a second load of the name by this loader, in flight beside the first (another thread, or a loadClass that
          // loads the name through itself), ended first and was recorded: code resolved since holds its class, so the
          // loader cannot now be said to give the name another
          const before = this.byLoader.get(loader)?.get(name);
          if (before !== undefined && before !== c && this.jvm.refuse({ kind: 'loading-constraint', reason: 'initiated-twice', classHash: classHash(c) })) {
            return this.jvm.throwNew('java/lang/LinkageError', `loader constraint violated: the class loader was already given another class named ${externalName(name)}`);
          }
          // the loader gives the name a class: the constraints on what it may give it (§5.3.4)
          const violation = this.constraints.defined(name, loader, c);
          if (violation !== null && this.jvm.refuse({ kind: 'loading-constraint', reason: 'class-loaded', classHash: classHash(c) })) {
            return this.jvm.throwNew('java/lang/LinkageError', violation);
          }
        }
        this.record(loader, name, c);
        return ret;
      },
      (e) => {
        const cnfe = this.loadBoot('java/lang/ClassNotFoundException');
        if (forResolution && cnfe && classOf(e).isSubclassOf(cnfe)) {
          const ncdfe = this.jvm.throwNew('java/lang/NoClassDefFoundError', name);
          this.jvm.setField(ncdfe.exception, 'cause', 'Ljava/lang/Throwable;', e);
          return ncdfe;
        }
        return new ThrowResult(e);
      },
    );
  }

  /**
   * Records `c` as the class `loader` gives `name`. The one writer of a Java loader's table, called by loadVia's
   * completion and by a definition (defineFrom), each of which refuses a different class for a name the loader has
   * (`initiated-twice`), synchronously before it calls this. So when the JVM verifies (`on`) an entry once recorded
   * never changes: code resolved through it, and every array class of it, keep meaning that class. Under `count` and
   * `off` the second class replaces the first, as before.
   */
  private record(loader: JObject, name: string, c: JClass): void {
    let map = this.byLoader.get(loader);
    if (!map) this.byLoader.set(loader, (map = new Map()));
    const before = map.get(name);
    if (before !== undefined && before !== c && this.jvm.verify === 'on') throw new Error(`the class loader's ${name} would change`);
    map.set(name, c);
  }

  /**
   * Defines a class (§5.3.5) in `loader` (null: the bootstrap loader). Throws NoClassDefFoundError when the file
   * names another class, LinkageError on a second definition, ClassCircularityError, IncompatibleClassChangeError and
   * the class-file errors; the superclass and interfaces are resolved through `loader`, so this may throw LoadPending.
   */
  define(name: string, bytes: Uint8Array, loader: JObject | null, protectionDomain: JObject | null, origin: Origin = 'other'): JClass {
    return this.defineFrom(name, bytes, loader, protectionDomain, origin === 'reflection-accessor' ? origin : 'other');
  }

  /**
   * `define` for Java code defining a class while it runs (ClassLoader.defineClass, Unsafe.defineClass, a proxy's
   * definition), with the rules that keep such a class apart from the class library's: into the bootstrap loader, only
   * under a name the boot jars do not hold and of a shape the class library itself defines this way
   * (bootGeneratedName), else LinkageError; into any other loader, never in a `java` package (SecurityException, as
   * ClassLoader.preDefineClass answers for its own route). Each is a refusal (Jvm.refuse): counted, and thrown only
   * when the JVM verifies (`on`).
   *
   * `byUnsafe` says the definition is Unsafe.defineClass's. A class so defined into an instance of the class library's
   * own `sun.reflect.DelegatingClassLoader`, under a name its accessor generator gives, is reflection's accessor
   * (JClass.reflectionAccessor): only the class library reaches that pair. Unsafe is the class library's alone
   * (`getUnsafe` asks for a caller of the bootstrap loader, `theUnsafe` is private), and DelegatingClassLoader is a
   * package-private class of a restricted package, so no disc's class makes, extends or names one.
   */
  defineAtRunTime(name: string, bytes: Uint8Array, loader: JObject | null, protectionDomain: JObject | null, byUnsafe = false): JClass {
    const delegating = byUnsafe && loader !== null ? this.boot.get('sun/reflect/DelegatingClassLoader') : undefined;
    const accessor = delegating !== undefined && delegating.fromBootJars && classOf(loader!) === delegating && REFLECTION_ACCESSOR.test(name);
    if (this.jvm.verify !== 'off') {
      const hash = (): string => this.knownHashes.get(bytes) ?? fnv64Hex(bytes);
      if (loader === null) {
        const held = this.bootPath.find(`${name}.class`) !== null;
        if (held || !bootGeneratedName(name, null)) {
          const reason = held ? 'boot-name-held' : 'boot-name-not-generated';
          if (this.jvm.refuse({ kind: 'loading-constraint', reason, classHash: hash() })) {
            throw this.error('java/lang/LinkageError', `a class cannot be defined into the bootstrap loader under the name ${externalName(name)}`);
          }
        }
      } else if (name.startsWith('java/') && this.jvm.refuse({ kind: 'access', reason: 'prohibited-package', classHash: hash() })) {
        throw this.error('java/lang/SecurityException', `Prohibited package name: ${externalName(packageOf(name))}`);
      }
    }
    return this.define(name, bytes, loader, protectionDomain, accessor ? 'reflection-accessor' : 'other');
  }

  /**
   * Defines `bytes` in the bootstrap loader as a class of the class library, as if read from the boot jars
   * (fromBootJars: its intrinsics and loop hooks bind, and it is trusted as the library's code). For tests' stand-ins
   * for library classes only: nothing in the package calls it (a test checks), and no Java code reaches it (Java's
   * definitions go through defineAtRunTime).
   *
   * @internal
   */
  defineLibraryClass(name: string, bytes: Uint8Array): JClass {
    const cls = this.defineFrom(name, bytes, null, null, 'boot-jars');
    cls.libraryStandIn = true;
    cls.hashBytes = undefined;
    cls.fileHash = fnv64Hex(bytes);
    return cls;
  }

  private defineFrom(name: string, bytes: Uint8Array, loader: JObject | null, protectionDomain: JObject | null, origin: Origin): JClass {
    const fromBootJars = origin === 'boot-jars';
    const file = this.parse(name, bytes);
    // a class named as an array type would be taken for one, `this` included (4.2.1; HotSpot: ClassFormatError)
    if (file.name.charCodeAt(0) === 0x5b || file.superName?.charCodeAt(0) === 0x5b) {
      throw this.error('java/lang/ClassFormatError', `a class or its superclass named as an array type in class file ${name}`);
    }
    if (file.name !== name) throw this.error('java/lang/NoClassDefFoundError', `${name} (wrong name: ${file.name})`);
    if (this.findDefined(loader, name)) throw this.error('java/lang/LinkageError', `duplicate class definition for name: "${name}"`);
    const hash = this.hashFor(bytes, fromBootJars);
    // a loader already given another loader's class of the name (it delegated, then defines): §5.3.5's first step,
    // the loader already being an initiating loader of the name, is LinkageError. Nothing between this and the record
    // below runs Java code (a class load link waits for is thrown out, and the definition made again from its start).
    if (loader !== null && this.jvm.verify !== 'off' && this.byLoader.get(loader)?.has(name) === true) {
      if (this.jvm.refuse({ kind: 'loading-constraint', reason: 'initiated-twice', classHash: hash ?? NO_HASH })) {
        throw this.error('java/lang/LinkageError', `loader constraint violated: the class loader was already given another class named ${externalName(name)}`);
      }
    }
    if (!fromBootJars) this.checkFormat(file, hash);
    const cls = this.link(file, loader, protectionDomain, file.name, origin, null, hash);
    if (fromBootJars) cls.hashBytes = () => this.bootPath.find(`${name}.class`);
    else cls.fileHash = hash;
    if (loader === null) this.boot.set(name, cls);
    else this.record(loader, name, cls);
    // link checked the constraints for a new class of the name; the sets that hold the loader now give it this one
    if (this.jvm.verify !== 'off' && !fromBootJars) this.constraints.defined(name, loader, cls);
    this.setConstants(cls);
    this.counted(file);
    return cls;
  }

  /**
   * The hash a class's refusals carry: for bytes that came from anywhere but the boot jars, when the JVM verifies
   * anything, the one taken in C as Java handed them over (knownHashes), or computed now.
   */
  private hashFor(bytes: Uint8Array, fromBootJars: boolean): string | undefined {
    return fromBootJars || this.jvm.verify === 'off' ? undefined : (this.knownHashes.get(bytes) ?? fnv64Hex(bytes));
  }

  /**
   * Hashes of class files (fnv64Hex's), taken by the C module as a native copied them from Java's array
   * (natives/lang.ts classFileBytes), by the copy: the loader's hash of a class defined from that copy.
   */
  readonly knownHashes = new WeakMap<Uint8Array, string>();

  /**
   * What the class-file parser leaves (§4.3, §4.5, §4.6), for a class from anywhere but the boot jars when the JVM
   * verifies anything: two fields or two methods of one name and descriptor, and a malformed descriptor, are
   * ClassFormatError (a refusal of kind `verify`).
   */
  private checkFormat(file: ClassFile, hash: string | undefined): void {
    if (this.jvm.verify === 'off') return;
    const seen = new Set<string>();
    let bad = false;
    for (const f of file.fields) { // not a Java object
      bad ||= seen.has(`f ${f.name} ${f.desc}`) || !FIELD_DESCRIPTOR.test(f.desc);
      seen.add(`f ${f.name} ${f.desc}`);
    }
    for (const m of file.methods) {
      bad ||= seen.has(`m ${m.name} ${m.desc}`) || !METHOD_DESCRIPTOR.test(m.desc);
      seen.add(`m ${m.name} ${m.desc}`);
    }
    if (bad && this.jvm.refuse({ kind: 'verify', reason: 'class-format', classHash: hash ?? NO_HASH })) {
      throw this.error('java/lang/ClassFormatError', `a duplicate member or a malformed descriptor in class file ${file.name}`);
    }
  }

  /**
   * Unsafe.defineAnonymousClass: a class no loader finds by name, in the host's loader; `patches` replace
   * constant-pool entries (for a String entry the object ldc pushes, for a Class entry a mirror). With a host of the
   * bootstrap loader, only a class of a name the class library gives its own (bootGeneratedName) is made; any other is
   * a refusal (Jvm.refuse), LinkageError when the JVM verifies.
   */
  defineAnonymous(host: JClass, bytes: Uint8Array, patches: readonly (JObject | null)[] | null): JClass {
    const file = this.parse('anonymous class', bytes);
    const hash = this.hashFor(bytes, false);
    if (
      host.loader === null &&
      this.jvm.verify !== 'off' &&
      !bootGeneratedName(file.name, host.name) &&
      this.jvm.refuse({ kind: 'loading-constraint', reason: 'boot-name-not-generated', classHash: hash ?? NO_HASH })
    ) {
      throw this.error('java/lang/LinkageError', `an anonymous class of a host of the bootstrap loader cannot be named ${externalName(file.name)}`);
    }
    this.checkFormat(file, hash);
    const cls = this.link(file, host.loader, host.protectionDomain, `${file.name}/${++this.anonymousCount}`, 'other', host, hash);
    cls.fileHash = hash;
    // No loader finds the class by name, so its own Class entries resolve to it directly.
    file.cp.forEach((e, i) => {
      if (e?.tag === 'class' && file.cp[e.name]?.tag === 'utf8' && (file.cp[e.name] as { value: string }).value === file.name) cls.resolved[i] = cls;
    });
    for (let i = 0; patches && i < patches.length; i++) {
      const p = patches[i];
      if (!p) continue;
      const isClass = file.cp[i]?.tag === 'class' && classOf(p).name === 'java/lang/Class';
      cls.resolved[i] = isClass ? nativeData(p) : p;
      if (!isClass) cls.constantRefs.push(p);
    }
    this.setConstants(cls);
    this.counted(file);
    return cls;
  }

  /**
   * The call of `ClassLoader.checkPackageAccess(target, domain)` the JDK expects of the VM when a class a Java class
   * loader defined, with protection domain `domain`, resolves `target` (an array's element class: pass that), on
   * that defining loader, `loader`: under a security manager it applies the JDK's rule for restricted packages (`sun.*`
   * among them) with the same Java code as on HotSpot; a refusal carries the hash `classHash` answers, the resolving
   * class's, asked for only then (a class library class's hash means reading its class file again). Null when
   * no call is due: there is no loader or no domain,
   * `target` is primitive or of that loader and domain, or the check has passed for that domain and class
   * before. An exception it throws is a refusal (Jvm.refuse), thrown on when the JVM verifies; asked only when it
   * verifies anything.
   */
  packageAccessCheck(loader: JObject | null, domain: JObject | null, classHash: () => string, target: JClass): NativeResult | null {
    if (loader === null || domain === null || target.isPrimitive || (target.loader === loader && target.protectionDomain === domain)) return null;
    if (this.packageChecked.get(domain)?.has(target) === true) return null;
    const check = this.loadBoot('java/lang/ClassLoader')?.methods.get('checkPackageAccess(Ljava/lang/Class;Ljava/security/ProtectionDomain;)V');
    if (check === undefined) return null;
    const passed = (): undefined => {
      let set = this.packageChecked.get(domain);
      if (set === undefined) this.packageChecked.set(domain, (set = new Set()));
      set.add(target);
      return undefined;
    };
    return new Invoke(check, [loader, this.jvm.mirror(target), domain], passed, (e) =>
      this.jvm.refuse({ kind: 'access', reason: 'package-access', classHash: classHash() }) ? new ThrowResult(e) : passed(),
    );
  }

  /** Classes defined so far and the bytes of their class files they keep (Jvm.memoryStats). */
  get classStats(): { readonly classes: number; readonly retainedBytes: number } {
    return { classes: this.definedClasses, retainedBytes: this.classFileBytes };
  }

  private counted(file: ClassFile): void {
    this.definedClasses++;
    this.classFileBytes += file.retainedBytes;
    const budget = this.jvm.opts.classBytesBudget ?? Infinity;
    if (this.classFileBytes > budget && !this.overBudget) {
      this.overBudget = true;
      const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1);
      this.jvm.opts.warn?.(`BD-J: classes keep ${mb(this.classFileBytes)} MB of class files, over the memory budget of ${mb(budget)} MB`);
    }
  }

  /** The name a class file declares; ClassFormatError if it does not parse. */
  className(bytes: Uint8Array): string {
    return this.parse('class', bytes).name;
  }

  private findDefined(loader: JObject | null, name: string): JClass | undefined {
    const c = loader === null ? this.boot.get(name) : this.byLoader.get(loader)?.get(name);
    return c && c.loader === loader ? c : undefined;
  }

  private parse(name: string, bytes: Uint8Array): ClassFile {
    try {
      return parseClassFile(bytes);
    } catch (e) {
      if (e instanceof UnsupportedClassVersionError) throw this.error('java/lang/UnsupportedClassVersionError', `${name}: ${e.message}`);
      if (e instanceof ClassFormatError) throw this.error('java/lang/ClassFormatError', `${e.message} in class file ${name}`);
      throw e;
    }
  }

  private link(
    file: ClassFile,
    loader: JObject | null,
    protectionDomain: JObject | null,
    key: string,
    origin: Origin,
    host: JClass | null,
    hash: string | undefined,
  ): JClass {
    const name = file.name;
    const fromBootJars = origin === 'boot-jars';
    // Per thread, as HotSpot's placeholders are: another thread may be defining the same class at the same time.
    const thread = this.jvm.currentThread?.id ?? -1;
    const busy = `${thread}:${loader === null ? '' : this.jvm.heap.identityHash(loader)}:${key}`;
    if (this.defining.has(busy)) throw this.error('java/lang/ClassCircularityError', name);
    this.defining.add(busy);
    let superClass: JClass | null = null;
    let interfaces: JClass[];
    try {
      if (file.superName !== null) {
        superClass = this.resolveIn(loader, file.superName);
        if (superClass.isInterface) {
          throw this.error('java/lang/IncompatibleClassChangeError', `class ${externalName(name)} has interface ${externalName(superClass.name)} as super class`);
        }
      }
      interfaces = file.interfaces.map((n) => {
        const i = this.resolveIn(loader, n);
        if (!i.isInterface) {
          throw this.error('java/lang/IncompatibleClassChangeError', `class ${externalName(name)} can not implement ${externalName(n)}, because it is not an interface`);
        }
        return i;
      });
    } catch (e) {
      // The class stays busy while its loader fetches a supertype, so a chain that comes back to it is circular.
      if (e instanceof LoadPending) {
        const done = (): void => void this.defining.delete(busy);
        throw new LoadPending(andThen(e.work, (r) => (done(), r), (x) => (done(), new ThrowResult(x))));
      }
      this.defining.delete(busy);
      throw e;
    }
    this.defining.delete(busy);
    if (origin === 'other' && this.jvm.verify !== 'off') this.checkSupertypes(file, superClass, interfaces, loader, protectionDomain, host, hash);
    if (!fromBootJars && this.jvm.verify !== 'off') this.checkFinals(file, superClass, loader, hash);
    const isInterface = (file.access & ACC_INTERFACE) !== 0;
    const objectClass = name === 'java/lang/Object' ? null : this.objectClass();
    let made: JClass;
    try {
      made = this.makeClass(file, superClass, interfaces, isInterface, loader, protectionDomain, objectClass, origin, host);
    } catch (e) {
      if (e instanceof NoRoomForStatics) this.forget(e.cls);
      if (e instanceof NoRoomForStatics) throw this.jvm.heap.outOfMemory();
      throw e;
    }
    // what the class made is held to: nothing but this loader's class list has it yet, and it leaves that when refused
    let undo = (): void => {};
    if (!fromBootJars && this.jvm.verify !== 'off') {
      try {
        undo = this.checkConstraints(made, key === name, hash);
      } catch (e) {
        this.forget(made);
        throw e;
      }
    }
    try {
      return this.linked(made);
    } catch (e) {
      undo();
      if (e instanceof NoRoomForTables) throw this.jvm.heap.outOfMemory();
      throw e;
    }
  }

  /**
   * The superclass and each superinterface of a class from anywhere but the boot jars, resolved as class references
   * of the class (§5.3.5, §5.4.3.1): each is accessible to it (public, or in its run-time package or its host's), else
   * a refusal of kind `access`, IllegalAccessError when the JVM verifies; and for a class a Java class loader defines
   * with a protection domain, ClassLoader.checkPackageAccess (packageAccessCheck), through LoadPending, the definition
   * being made again once it has run. Reflection's own accessors, which extend the class library's package-private
   * bases from their own loaders, are not asked (JClass.reflectionAccessor).
   */
  private checkSupertypes(
    file: ClassFile,
    superClass: JClass | null,
    interfaces: readonly JClass[],
    loader: JObject | null,
    protectionDomain: JObject | null,
    host: JClass | null,
    hash: string | undefined,
  ): void {
    const pkg = packageOf(file.name);
    const accessible = (s: JClass): boolean => {
      if ((s.access & ACC_PUBLIC) !== 0 || (s.loader === loader && packageOf(s.name) === pkg)) return true;
      for (let h = host; h !== null; h = h.host) if (s.loader === h.loader && packageOf(s.name) === packageOf(h.name)) return true;
      return false;
    };
    const supertypes: [JClass, 'superclass' | 'superinterface'][] = interfaces.map((i) => [i, 'superinterface']);
    if (superClass !== null) supertypes.unshift([superClass, 'superclass']);
    for (const [s, what] of supertypes) {
      if (!accessible(s) && this.jvm.refuse({ kind: 'access', reason: `${what}-not-accessible`, classHash: hash ?? NO_HASH })) {
        throw this.error('java/lang/IllegalAccessError', `class ${externalName(file.name)} cannot access its ${what} ${externalName(s.name)}`);
      }
    }
    for (const [s] of supertypes) {
      const check = this.packageAccessCheck(loader, protectionDomain, () => hash ?? NO_HASH, s);
      if (check !== null) throw new LoadPending(check);
    }
  }

  /**
   * The class-level rules (§4.10, §5.4.5), checked as a class links: its superclass is not final, and none of its
   * methods overrides a final method of a superclass. Either is a refusal of kind `final` (Jvm.refuse), VerifyError when
   * the JVM verifies.
   */
  private checkFinals(file: ClassFile, superClass: JClass | null, loader: JObject | null, hash: string | undefined): void {
    if (superClass === null || (file.access & ACC_INTERFACE) !== 0) return;
    const refuse = (reason: Refusal['reason'], message: string): void => {
      if (this.jvm.refuse({ kind: 'final', reason, classHash: hash ?? NO_HASH })) throw this.error('java/lang/VerifyError', message);
    };
    if ((superClass.access & ACC_FINAL) !== 0) refuse('final-class-subclassed', `Cannot inherit from final class ${externalName(superClass.name)}`);
    for (const m of file.methods) {
      if ((m.access & (ACC_STATIC | ACC_PRIVATE)) !== 0 || m.name === '<init>' || m.name === '<clinit>') continue;
      for (let c: JClass | null = superClass; c !== null; c = c.superClass) {
        const sm = c.methods.get(m.name + m.desc);
        if (sm === undefined || (sm.access & (ACC_STATIC | ACC_PRIVATE)) !== 0) continue;
        const visible = (sm.access & (ACC_PUBLIC | ACC_PROTECTED)) !== 0 || (c.loader === loader && packageOf(c.name) === packageOf(file.name));
        if (visible && (sm.access & ACC_FINAL) !== 0) {
          refuse('final-method-overridden', `class ${externalName(file.name)} overrides final method ${m.name}${m.desc}`);
        }
      }
    }
  }

  /**
   * The loading constraints of a class just made (§5.3.4), from anywhere but the boot jars, when the JVM verifies
   * anything, before anything but the loader's class list has it: for a class found by its name (`named`), its loader
   * must be free to give the name a new class (a refusal `class-defined`); and for every pair of a method the
   * interpreters may select on an instance of it and the method a call was resolved to (selections), declared by
   * classes of two loaders, each class name of the descriptor must be one class to both (`override`). Recorded all or
   * none; a refusal is LinkageError when the JVM verifies. Answers what undoes the record, for a link that fails after.
   */
  private checkConstraints(cls: JClass, named: boolean, hash: string | undefined): () => void {
    const refuse = (reason: Refusal['reason'], violation: string): void => {
      if (this.jvm.refuse({ kind: 'loading-constraint', reason, classHash: hash ?? NO_HASH })) throw this.error('java/lang/LinkageError', violation);
    };
    // asked first, and alone: `defined` with no class records nothing
    const taken = named ? this.constraints.defined(cls.name, cls.loader, null) : null;
    if (taken !== null) refuse('class-defined', taken);
    const pairs: [string, JObject | null, JObject | null][] = [];
    for (const [selected, resolved] of selections(cls, this.selectionWork)) {
      const a = selected.cls.loader;
      const b = resolved.cls.loader;
      if (a !== b) for (const n of descriptorNames(resolved.desc)) pairs.push([n, a, b]);
    }
    if (pairs.length === 0) return () => {};
    const { violation, undo } = this.constraints.recordUndoable(pairs, named && taken === null ? { name: cls.name, loader: cls.loader } : undefined);
    if (violation !== null) refuse('override', violation);
    return undo;
  }

  /**
   * Writes a class just made into the block's tables when the JVM keeps them (native/tables.ts), and returns it; with
   * no room for them, a collection (the class is one of the loader's, so a root, while it runs) and one more try. May
   * throw NoRoomForTables, having written nothing; the class is then not one of the loader's.
   */
  private linked(cls: JClass): JClass {
    const tables = this.jvm.tables;
    if (tables !== undefined) {
      try {
        withTableRetry(STRESS && this.jvm.onLoop, () => tableClassLinked(tables, cls));
      } catch (e) {
        if (e instanceof NoRoomForTables) this.forget(cls);
        throw e;
      }
    }
    return cls;
  }

  /**
   * Takes back a class made and never seen (refused, or with no room for its statics or tables): it leaves the class
   * list, so nothing roots its loader or protection domain and code over the block never meets a class with no
   * record. Nothing else holds it, since the link threw before any cache or table took it. Its class id and its
   * statics object's leave the JVM's list and are released once a collection finds no object with them (the statics
   * object, held only by the class, is freed by that collection), so refused definitions repeated in a loop keep
   * nothing.
   */
  private forget(cls: JClass): void {
    const i = this.classById.lastIndexOf(cls);
    if (i >= 0) this.classById.splice(i, 1);
    const ids = cls.staticsId !== 0 ? [cls.classId, cls.staticsId] : [cls.classId];
    for (const id of ids) {
      const at = this.ids.lastIndexOf(id);
      if (at >= 0) this.ids.splice(at, 1);
    }
    releaseClassIds(ids);
  }

  /** `linked`, for a class whose tables find no room: OutOfMemoryError. */
  private linkedOrOutOfMemory(cls: JClass): JClass {
    try {
      return this.linked(cls);
    } catch (e) {
      if (e instanceof NoRoomForTables) throw this.jvm.heap.outOfMemory();
      throw e;
    }
  }

  private makeClass(
    file: ClassFile,
    superClass: JClass | null,
    interfaces: JClass[],
    isInterface: boolean,
    loader: JObject | null,
    protectionDomain: JObject | null,
    objectClass: JClass | null,
    origin: Origin,
    host: JClass | null,
  ): JClass {
    const name = file.name;
    return new JClass({
      name,
      file,
      superClass: isInterface ? null : superClass,
      interfaces,
      loader,
      fromBootJars: origin === 'boot-jars',
      reflectionAccessor: origin === 'reflection-accessor',
      host,
      protectionDomain,
      componentType: null,
      primitive: false,
      objectClass,
      replaced: this.jvm.natives.replaced,
      intrinsics: this.jvm.natives.intrinsics,
      loopHooks: this.jvm.natives.loopHooks,
      classById: this.classById,
      ids: this.ids,
    });
  }

  private setConstants(cls: JClass): void {
    const file = cls.file!;
    for (const f of file.fields) { // not a Java object
      const field = cls.declaredField(f.name, f.desc);
      if (field?.isStatic && f.constantValue !== null) setStatic(field.cls, field, this.constant(cls, f.constantValue));
    }
  }

  private constant(cls: JClass, index: number): JValue {
    const cp = cls.file!.cp;
    const e = cp[index];
    switch (e?.tag) {
      case 'int':
      case 'float':
      case 'long':
      case 'double':
        return e.value;
      case 'string': {
        const u = cp[e.utf8];
        if (u?.tag === 'utf8') return this.jvm.heap.intern(u.value);
        break;
      }
    }
    throw this.error('java/lang/ClassFormatError', `bad ConstantValue index ${index} in class file ${cls.name}`);
  }

  private objectClass(): JClass {
    const o = this.loadBoot('java/lang/Object');
    if (!o) throw new Error('java/lang/Object is not on the boot class path');
    return o;
  }

  /** The array class of `component` (§5.3.3), made once and kept on the component class. */
  arrayOf(component: JClass): JClass {
    if (component.arrayType) return component.arrayType;
    const iface = (n: string): JClass => {
      const c = this.loadBoot(n);
      if (!c) throw new Error(`${n} is not on the boot class path`);
      return c;
    };
    const object = this.objectClass();
    const cls = new JClass({
      name: `[${component.descriptor}`,
      file: null,
      superClass: object,
      interfaces: [iface('java/lang/Cloneable'), iface('java/io/Serializable')],
      loader: component.loader,
      protectionDomain: null,
      componentType: component,
      primitive: false,
      objectClass: object,
      classById: this.classById,
      ids: this.ids,
    });
    // cached only once its records are written: a class the loader returns always has them
    component.arrayType = this.linkedOrOutOfMemory(cls);
    return cls;
  }

  /** byte[]'s class if it has been made, else null; this makes nothing and loads nothing. */
  madeByteArray(): JClass | null {
    return this.primitives.get('B')?.arrayType ?? null;
  }

  /** The primitive class for a descriptor letter (`I` gives `int`), as `int.class` stands for it. */
  primitive(code: PrimitiveCode): JClass {
    let cls = this.primitives.get(code);
    if (!cls) {
      cls = new JClass({
        name: PRIMITIVE_NAMES[code],
        file: null,
        superClass: null,
        interfaces: [],
        loader: null,
        protectionDomain: null,
        componentType: null,
        primitive: true,
        descriptor: code,
        objectClass: null,
        classById: this.classById,
        ids: this.ids,
      });
      this.primitives.set(code, this.linkedOrOutOfMemory(cls));
    }
    return cls;
  }

  /**
   * Class initialisation (§5.5). Null when the class is ready for this thread now; otherwise the work to do
   * (an Invoke chain running the initialisers, a wait for the thread initialising it, or the exception), after which
   * the caller retries.
   */
  initialize(t: JThread, c: JClass): NativeResult | null {
    switch (c.state) {
      case 'initialized':
        return null;
      case 'initializing':
        if (c.initThread === t) return null;
        return this.jvm.threads.awaitInit(t, c);
      case 'erroneous':
        return this.jvm.throwNew('java/lang/NoClassDefFoundError', `Could not initialize class ${externalName(c.name)}`);
    }
    c.state = 'initializing';
    c.initThread = t;
    return this.initFrom(t, c, 0);
  }

  private initFrom(t: JThread, c: JClass, from: number): NativeResult {
    const supers = c.initSupers;
    for (let i = from; i < supers.length; i++) {
      const r = this.initialize(t, supers[i]!);
      if (r !== null && r !== undefined) {
        return andThen(r, () => this.initFrom(t, c, i), (e) => this.initFailed(c, e));
      }
    }
    const clinit = c.methods.get('<clinit>()V');
    if (!clinit) return this.initDone(c);
    return new Invoke(clinit, [], () => this.initDone(c), (e) => this.initFailed(c, this.initError(e)));
  }

  private initDone(c: JClass): undefined {
    c.state = 'initialized';
    c.initThread = null;
    const tables = this.jvm.tables;
    if (tables !== undefined) tableClassInitialised(c);
    this.jvm.threads.initFinished(c);
    return undefined;
  }

  private initFailed(c: JClass, e: JObject): ThrowResult {
    c.state = 'erroneous';
    c.initThread = null;
    c.initError = e;
    this.jvm.threads.initFinished(c);
    return new ThrowResult(e);
  }

  private initError(e: JObject): JObject {
    const error = this.loadBoot('java/lang/Error');
    if (error && classOf(e).isSubclassOf(error)) return e;
    const wrapper = this.jvm.throwNew('java/lang/ExceptionInInitializerError').exception;
    this.jvm.setField(wrapper, 'exception', 'Ljava/lang/Throwable;', e);
    return wrapper;
  }

  private error(cls: string, message: string): JavaThrowable {
    return new JavaThrowable(this.jvm.throwNew(cls, message).exception);
  }
}
