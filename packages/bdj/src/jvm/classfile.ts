/*
 * Original code for Seikou: Java class-file parsing (JVM specification, chapter 4).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/**
 * One constant-pool entry (JVM Specification, Java SE 8, §4.4), with its references to other entries kept as pool
 * indices. Tags: Utf8 (§4.4.7, decoded from modified UTF-8), Integer and Float (§4.4.4), Long and Double (§4.4.5),
 * Class (§4.4.1, `name` the Utf8 index of its internal name), String (§4.4.3), Fieldref, Methodref and
 * InterfaceMethodref (§4.4.2, `cls` the Class index, `nat` the NameAndType index), NameAndType (§4.4.6), MethodHandle
 * (§4.4.8, `kind` the reference kind 1 to 9), MethodType (§4.4.9) and InvokeDynamic (§4.4.10, `bsm` an index into the
 * BootstrapMethods attribute, not into the pool).
 */
export type CpEntry =
  | { readonly tag: 'utf8'; readonly value: string }
  | { readonly tag: 'int'; readonly value: number }
  | { readonly tag: 'float'; readonly value: number }
  | { readonly tag: 'long'; readonly value: bigint }
  | { readonly tag: 'double'; readonly value: number }
  | { readonly tag: 'class'; readonly name: number }
  | { readonly tag: 'string'; readonly utf8: number }
  | { readonly tag: 'fieldref' | 'methodref' | 'imethodref'; readonly cls: number; readonly nat: number }
  | { readonly tag: 'nat'; readonly name: number; readonly desc: number }
  | { readonly tag: 'mhandle'; readonly kind: number; readonly ref: number }
  | { readonly tag: 'mtype'; readonly desc: number }
  | { readonly tag: 'indy'; readonly bsm: number; readonly nat: number }
  | null; // index 0 and the slot after a Long or Double, which take two entries (§4.4.5)

/**
 * One row of a Code attribute's exception_table (§4.7.3): the handler at `handlerPc` covers the bytecode offsets from
 * `startPc` (inclusive) to `endPc` (exclusive).
 */
export interface ExceptionHandler {
  /** First bytecode offset the handler covers. */
  readonly startPc: number;
  /** Bytecode offset after the last one the handler covers. */
  readonly endPc: number;
  /** Bytecode offset of the handler's first instruction. */
  readonly handlerPc: number;
  /** Constant-pool index of the class, 0 for catch-all. */
  readonly catchType: number;
}

/** A method's Code attribute (§4.7.3). Of its own attributes only LineNumberTable (§4.7.12) is kept. */
export interface CodeAttr {
  /** max_stack: the deepest the operand stack gets, in slots (a long or double takes two). */
  readonly maxStack: number;
  /** max_locals: local variable slots, parameters included (a long or double takes two). */
  readonly maxLocals: number;
  /** The bytecode, in a buffer shared with the class's other kept bytes (see `ClassFile.retainedBytes`). */
  readonly code: Uint8Array;
  readonly handlers: readonly ExceptionHandler[];
  /** The LineNumberTable (§4.7.12) as (start pc, line) pairs, flattened; empty when the method has none. */
  readonly lineNumbers: Uint16Array;
}

/** A field_info (§4.5) or method_info (§4.6) with the attributes the JVM uses; other attributes are skipped. */
export interface MemberInfo {
  /** access_flags (§4.5, §4.6): the `ACC_*` bits in `loader.ts`. */
  readonly access: number;
  readonly name: string;
  /** The field or method descriptor (§4.3.2, §4.3.3), such as `(ILjava/lang/String;)V`. */
  readonly desc: string;
  /** The Code attribute (§4.7.3); null for abstract and native methods and for fields. */
  readonly code: CodeAttr | null;
  /** Constant-pool index from the ConstantValue attribute (§4.7.2), for a static field's initial value. */
  readonly constantValue: number | null;
  /** Internal names of the classes in the Exceptions attribute (§4.7.5), the checked exceptions a method declares. */
  readonly exceptions: readonly string[];
  /** The Signature attribute (§4.7.9): the generic signature, for reflection. */
  readonly signature: string | null;
  /**
   * Raw RuntimeVisibleAnnotations (§4.7.16), RuntimeVisibleParameterAnnotations (§4.7.18) and AnnotationDefault
   * (§4.7.22) attribute bodies, as reflection hands them to Java's annotation parser.
   */
  readonly annotations: Uint8Array | null;
  readonly parameterAnnotations: Uint8Array | null;
  readonly annotationDefault: Uint8Array | null;
}

/** One entry of the BootstrapMethods attribute (§4.7.23), which `invokedynamic` call sites name. */
export interface BootstrapMethod {
  /** Constant-pool index of the bootstrap method's MethodHandle. */
  readonly ref: number;
  /** Constant-pool indices of the static arguments passed to it. */
  readonly args: readonly number[];
}

/** A parsed class file (§4.1). Class names are internal names with slashes (§4.2.1). */
export interface ClassFile {
  /** major_version: 45 to 52 (Java SE 8) are accepted. */
  readonly major: number;
  readonly minor: number;
  /** The constant pool, indexed as the class file indexes it: entry 0 is null. */
  readonly cp: readonly CpEntry[];
  /** access_flags of the class (§4.1): the `ACC_*` bits in `loader.ts`. */
  readonly access: number;
  readonly name: string;
  /** The superclass's internal name; null when super_class is 0, as it is for `java/lang/Object`. */
  readonly superName: string | null;
  readonly interfaces: readonly string[];
  readonly fields: readonly MemberInfo[];
  readonly methods: readonly MemberInfo[];
  /** The BootstrapMethods attribute (§4.7.23); empty when the class has none. */
  readonly bootstrapMethods: readonly BootstrapMethod[];
  /** The SourceFile attribute (§4.7.10), for stack traces. */
  readonly sourceFile: string | null;
  /**
   * The InnerClasses attribute (§4.7.6): each nested class, the class it is a member of (null for a local or anonymous
   * class), its simple name (null when anonymous) and its inner_class_access_flags.
   */
  readonly innerClasses: readonly {
    readonly inner: string;
    readonly outer: string | null;
    readonly name: string | null;
    readonly access: number;
  }[];
  /** The class's Signature attribute (§4.7.9). */
  readonly signature: string | null;
  /** The class's raw RuntimeVisibleAnnotations attribute body (§4.7.16). */
  readonly annotations: Uint8Array | null;
  /** EnclosingMethod (§4.7.7): the class and the NameAndType index (0 when not in a method). */
  readonly enclosingMethod: { readonly cls: string; readonly nat: number } | null;
  /**
   * Bytes of the class file the parsed class keeps (code and annotations), copied into one buffer of their own so the
   * class file itself is not kept.
   */
  readonly retainedBytes: number;
}

/** A class file that breaks the format of chapter 4: bad magic, truncation, a wrong constant type. The loader turns it into Java's `ClassFormatError`. */
export class ClassFormatError extends Error {}
/** A class file newer than major version 52 (Java SE 8). The loader turns it into Java's `UnsupportedClassVersionError`. */
export class UnsupportedClassVersionError extends Error {}

/**
 * Decodes modified UTF-8 (§4.4.7) to a JavaScript string: one-, two- and three-byte forms only, each giving one UTF-16
 * code unit, so a supplementary character arrives as its two surrogates encoded separately and NUL as `C0 80`. Throws
 * ClassFormatError on a truncated sequence or a byte that starts no form (including the four-byte form of standard
 * UTF-8). Continuation bytes are not checked.
 */
export function decodeModifiedUtf8(bytes: Uint8Array): string {
  const units: number[] = [];
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i++]!;
    if (b < 0x80) units.push(b);
    else if ((b & 0xe0) === 0xc0) {
      if (i >= bytes.length) throw new ClassFormatError('truncated UTF-8 sequence');
      units.push(((b & 0x1f) << 6) | (bytes[i++]! & 0x3f));
    } else if ((b & 0xf0) === 0xe0) {
      if (i + 1 >= bytes.length) throw new ClassFormatError('truncated UTF-8 sequence');
      units.push(((b & 0x0f) << 12) | ((bytes[i]! & 0x3f) << 6) | (bytes[i + 1]! & 0x3f));
      i += 2;
    } else throw new ClassFormatError('invalid modified UTF-8 byte');
    if (units.length >= 4096) {
      out += String.fromCharCode(...units);
      units.length = 0;
    }
  }
  return out + String.fromCharCode(...units);
}

const NO_LINES = new Uint16Array(0);
/** The `exceptions` of every member that declares none: one array, frozen, so no result can change another's. */
const NO_EXCEPTIONS: readonly string[] = Object.freeze([]);
/** At most this many bytes go to one String.fromCharCode call, well within any engine's argument limit. */
const ASCII_CHUNK = 1024;

function truncated(): never {
  throw new ClassFormatError('truncated class file');
}

/**
 * The Utf8 constant of `len` bytes at `at`: an all-ASCII one (nearly every name and descriptor) straight from the
 * bytes, any other through decodeModifiedUtf8.
 */
function utf8At(b: Uint8Array, at: number, len: number): string {
  const end = at + len;
  for (let i = at; i < end; i++) if (b[i]! >= 0x80) return decodeModifiedUtf8(b.subarray(at, end));
  if (len <= ASCII_CHUNK) return String.fromCharCode.apply(null, b.subarray(at, end) as unknown as number[]);
  let s = '';
  for (let i = at; i < end; i += ASCII_CHUNK) {
    s += String.fromCharCode.apply(null, b.subarray(i, Math.min(end, i + ASCII_CHUNK)) as unknown as number[]);
  }
  return s;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * Parses a class file (§4.1): magic, version, constant pool (§4.4), access flags, this and super class, interfaces,
 * fields (§4.5), methods (§4.6) and the class attributes it uses (§4.7). It checks structure only (no verification,
 * §4.10). Throws ClassFormatError on a malformed file and UnsupportedClassVersionError on a version over 52. The result
 * keeps no reference to `bytes`.
 *
 * Written for engines with no JIT: bytes are read straight from the array with one bounds check per item, and no
 * function is made per member. The parts the result keeps (code, annotations) are read as views of the class file,
 * then copied all together into one buffer of their own, so the class file is not kept alive by them.
 */
export function parseClassFile(bytes: Uint8Array): ClassFile {
  const b = bytes;
  const n = b.length;
  const view = new DataView(b.buffer, b.byteOffset, n);
  let p = 0;

  // the header in the order its checks were always made: a short file is truncated only where a read runs out
  if (n < 4) truncated();
  if (view.getUint32(0) !== 0xcafebabe) throw new ClassFormatError('bad magic number');
  if (n < 8) truncated();
  const minor = (b[4]! << 8) | b[5]!;
  const major = (b[6]! << 8) | b[7]!;
  if (major < 45) throw new ClassFormatError(`bad class file version ${major}.${minor}`);
  if (major > 52) throw new UnsupportedClassVersionError(`class file version ${major}.${minor} is not supported`);
  if (n < 10) truncated();
  const cpCount = (b[8]! << 8) | b[9]!;
  p = 10;
  if (cpCount === 0) throw new ClassFormatError('empty constant pool');
  const cp = new Array<CpEntry>(cpCount);
  cp[0] = null;
  for (let i = 1; i < cpCount; i++) {
    if (p >= n) truncated();
    const tag = b[p++]!;
    switch (tag) {
      case 1: {
        if (p + 2 > n) truncated();
        const len = (b[p]! << 8) | b[p + 1]!;
        p += 2;
        if (p + len > n) truncated();
        cp[i] = { tag: 'utf8', value: utf8At(b, p, len) };
        p += len;
        break;
      }
      case 3:
        if (p + 4 > n) truncated();
        cp[i] = { tag: 'int', value: view.getInt32(p) };
        p += 4;
        break;
      case 4:
        if (p + 4 > n) truncated();
        cp[i] = { tag: 'float', value: view.getFloat32(p) };
        p += 4;
        break;
      case 5:
      case 6:
        if (i + 1 >= cpCount) throw new ClassFormatError('long/double constant at the end of the pool');
        if (p + 8 > n) truncated();
        cp[i] = tag === 5 ? { tag: 'long', value: view.getBigInt64(p) } : { tag: 'double', value: view.getFloat64(p) };
        p += 8;
        // the slot after a long or double is unusable (§4.4.5)
        cp[++i] = null;
        break;
      case 7:
        if (p + 2 > n) truncated();
        cp[i] = { tag: 'class', name: (b[p]! << 8) | b[p + 1]! };
        p += 2;
        break;
      case 8:
        if (p + 2 > n) truncated();
        cp[i] = { tag: 'string', utf8: (b[p]! << 8) | b[p + 1]! };
        p += 2;
        break;
      case 9:
      case 10:
      case 11:
      case 12:
      case 18: {
        if (p + 4 > n) truncated();
        const x = (b[p]! << 8) | b[p + 1]!;
        const y = (b[p + 2]! << 8) | b[p + 3]!;
        p += 4;
        cp[i] =
          tag === 9 ? { tag: 'fieldref', cls: x, nat: y }
          : tag === 10 ? { tag: 'methodref', cls: x, nat: y }
          : tag === 11 ? { tag: 'imethodref', cls: x, nat: y }
          : tag === 12 ? { tag: 'nat', name: x, desc: y }
          : { tag: 'indy', bsm: x, nat: y };
        break;
      }
      case 15: {
        if (p + 3 > n) truncated();
        cp[i] = { tag: 'mhandle', kind: b[p]!, ref: (b[p + 1]! << 8) | b[p + 2]! };
        p += 3;
        break;
      }
      case 16:
        if (p + 2 > n) truncated();
        cp[i] = { tag: 'mtype', desc: (b[p]! << 8) | b[p + 1]! };
        p += 2;
        break;
      default:
        throw new ClassFormatError(`unknown constant pool tag ${tag}`);
    }
  }

  // Helpers for the reads after the constant pool. They are made here, after its loop, and that loop reads inline:
  // with a function that moves `p` called in or around it, JavaScriptCore's optimising JIT ran the parser at about
  // half its speed.
  const u2 = (): number => {
    if (p + 2 > n) truncated();
    const v = (b[p]! << 8) | b[p + 1]!;
    p += 2;
    return v;
  };
  const u4 = (): number => {
    if (p + 4 > n) truncated();
    const v = view.getUint32(p);
    p += 4;
    return v;
  };

  const utf8 = (i: number): string => {
    const e = cp[i];
    if (!e || e.tag !== 'utf8') throw new ClassFormatError(`constant ${i} is not a Utf8`);
    return e.value;
  };
  const className = (i: number): string => {
    const e = cp[i];
    if (!e || e.tag !== 'class') throw new ClassFormatError(`constant ${i} is not a Class`);
    return utf8(e.name);
  };

  // the views the result keeps, and how to point each owner at its copy
  const keptViews: Uint8Array[] = [];
  const keptSet: ((copy: Uint8Array) => void)[] = [];
  let keptTotal = 0;

  const access = u2();
  const name = className(u2());
  const superIndex = u2();
  const superName = superIndex === 0 ? null : className(superIndex);
  const interfaceCount = u2();
  const interfaces = new Array<string>(interfaceCount);
  for (let k = 0; k < interfaceCount; k++) interfaces[k] = className(u2());

  const members = (): MemberInfo[] => {
    const count = u2();
    const list = new Array<MemberInfo>(count);
    for (let m = 0; m < count; m++) {
      const macc = u2();
      const mname = utf8(u2());
      const desc = utf8(u2());
      let code: Mutable<CodeAttr> | null = null;
      let constantValue: number | null = null;
      let exceptions: readonly string[] = NO_EXCEPTIONS;
      let signature: string | null = null;
      let annotations: Uint8Array | null = null;
      let parameterAnnotations: Uint8Array | null = null;
      let annotationDefault: Uint8Array | null = null;
      for (let a = u2(); a > 0; a--) {
        const aname = utf8(u2());
        const len = u4();
        const end = p + len;
        if (end > n) truncated();
        switch (aname) {
          case 'Code': {
            const maxStack = u2();
            const maxLocals = u2();
            const codeLength = u4();
            if (p + codeLength > n) truncated();
            const codeView = b.subarray(p, p + codeLength);
            p += codeLength;
            const handlerCount = u2();
            if (p + handlerCount * 8 > n) truncated();
            const handlers = new Array<ExceptionHandler>(handlerCount);
            for (let h = 0; h < handlerCount; h++, p += 8) {
              handlers[h] = {
                startPc: (b[p]! << 8) | b[p + 1]!,
                endPc: (b[p + 2]! << 8) | b[p + 3]!,
                handlerPc: (b[p + 4]! << 8) | b[p + 5]!,
                catchType: (b[p + 6]! << 8) | b[p + 7]!,
              };
            }
            // a Code attribute may hold several LineNumberTables (§4.7.12): their pairs join in order
            let tables: Uint16Array[] | null = null;
            let pairs = 0;
            for (let ca = u2(); ca > 0; ca--) {
              const cname = utf8(u2());
              const cend = u4() + p;
              if (cend > n) truncated();
              if (cname === 'LineNumberTable') {
                const lineCount = u2();
                if (p + lineCount * 4 > n) truncated();
                const table = new Uint16Array(lineCount * 2);
                for (let k = 0; k < table.length; k++, p += 2) table[k] = (b[p]! << 8) | b[p + 1]!;
                (tables ??= []).push(table);
                pairs += lineCount;
              }
              p = cend;
            }
            let lineNumbers: Uint16Array = NO_LINES;
            if (tables !== null && pairs > 0) {
              if (tables.length === 1) lineNumbers = tables[0]!;
              else {
                lineNumbers = new Uint16Array(pairs * 2);
                let at = 0;
                for (const t of tables) {
                  lineNumbers.set(t, at);
                  at += t.length;
                }
              }
            }
            const attr: Mutable<CodeAttr> = { maxStack, maxLocals, code: codeView, handlers, lineNumbers };
            if (codeLength > 0) {
              keptViews.push(codeView);
              keptSet.push((c) => (attr.code = c));
              keptTotal += codeLength;
            }
            code = attr;
            break;
          }
          case 'ConstantValue':
            constantValue = u2();
            break;
          case 'Exceptions': {
            const list: string[] = [];
            for (let k = u2(); k > 0; k--) list.push(className(u2()));
            exceptions = list;
            break;
          }
          case 'Signature':
            signature = utf8(u2());
            break;
          case 'RuntimeVisibleAnnotations':
            annotations = b.subarray(p, end);
            break;
          case 'RuntimeVisibleParameterAnnotations':
            parameterAnnotations = b.subarray(p, end);
            break;
          case 'AnnotationDefault':
            annotationDefault = b.subarray(p, end);
            break;
        }
        p = end;
      }
      const member: Mutable<MemberInfo> = { access: macc, name: mname, desc, code, constantValue, exceptions, signature, annotations, parameterAnnotations, annotationDefault };
      if (annotations !== null && annotations.length > 0) {
        keptViews.push(annotations);
        keptSet.push((c) => (member.annotations = c));
        keptTotal += annotations.length;
      }
      if (parameterAnnotations !== null && parameterAnnotations.length > 0) {
        keptViews.push(parameterAnnotations);
        keptSet.push((c) => (member.parameterAnnotations = c));
        keptTotal += parameterAnnotations.length;
      }
      if (annotationDefault !== null && annotationDefault.length > 0) {
        keptViews.push(annotationDefault);
        keptSet.push((c) => (member.annotationDefault = c));
        keptTotal += annotationDefault.length;
      }
      list[m] = member;
    }
    return list;
  };

  const fields = members();
  const methods = members();

  const bootstrapMethods: BootstrapMethod[] = [];
  const innerClasses: { inner: string; outer: string | null; name: string | null; access: number }[] = [];
  let sourceFile: string | null = null;
  let signature: string | null = null;
  let annotations: Uint8Array | null = null;
  let enclosingMethod: { cls: string; nat: number } | null = null;
  for (let a = u2(); a > 0; a--) {
    const aname = utf8(u2());
    const len = u4();
    const end = p + len;
    if (end > n) truncated();
    switch (aname) {
      case 'SourceFile':
        sourceFile = utf8(u2());
        break;
      case 'Signature':
        signature = utf8(u2());
        break;
      case 'RuntimeVisibleAnnotations':
        annotations = b.subarray(p, end);
        break;
      case 'EnclosingMethod':
        enclosingMethod = { cls: className(u2()), nat: u2() };
        break;
      case 'BootstrapMethods':
        for (let k = u2(); k > 0; k--) {
          const ref = u2();
          const args: number[] = [];
          for (let j = u2(); j > 0; j--) args.push(u2());
          bootstrapMethods.push({ ref, args });
        }
        break;
      case 'InnerClasses':
        for (let k = u2(); k > 0; k--) {
          const inner = className(u2());
          const outerIndex = u2();
          const outer = outerIndex === 0 ? null : className(outerIndex);
          const nameIndex = u2();
          const iname = nameIndex === 0 ? null : utf8(nameIndex);
          innerClasses.push({ inner, outer, name: iname, access: u2() });
        }
        break;
    }
    p = end;
  }

  const classAnnotations = annotations as Uint8Array | null;
  if (classAnnotations !== null && classAnnotations.length > 0) {
    keptViews.push(classAnnotations);
    keptSet.push((c) => (annotations = c));
    keptTotal += classAnnotations.length;
  }
  if (keptTotal > 0) {
    const out = new Uint8Array(keptTotal);
    let at = 0;
    for (let k = 0; k < keptViews.length; k++) {
      const v = keptViews[k]!;
      out.set(v, at);
      keptSet[k]!(out.subarray(at, at + v.length));
      at += v.length;
    }
  }
  return { major, minor, cp, access, name, superName, interfaces, fields, methods, bootstrapMethods, sourceFile, innerClasses, signature, annotations, enclosingMethod, retainedBytes: keptTotal };
}
