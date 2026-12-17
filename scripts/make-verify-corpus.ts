/*
 * Original code for Seikou: a corpus of small class files, most broken in one way, for comparing the BD-J verifier's
 * verdicts with HotSpot's. Each case is written from the Java Virtual Machine Specification, Java SE 8 (4.9, 4.10,
 * 5.4 and chapter 6), as the rule it breaks or keeps; no other JVM's source was read. HotSpot's verdicts are recorded
 * by tools/bdj-classlib/oracle.sh, which only runs these files.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/**
 * npx tsx scripts/make-verify-corpus.ts (npm run bdj-verify:corpus)
 *
 * Writes tests/bdj/verify/cases.json and tests/bdj/verify/corpus/*.class, deterministically: every case's class file
 * (`<id>.class`) and the support classes some cases need (`support-<name>.class`, named in the case's `needs`). Class
 * files of the corpus folder that are no longer generated are deleted. Each case's class has a public static method
 * (the case's `method`) that the oracle calls with default arguments once the class is linked. Every name in it is
 * made up.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleClass, type AsmClassOptions, type Const } from '../tests/helpers/jvm-asm';

/** The family of rules a case tests. */
export type CaseFamily = 'types' | 'stack' | 'init' | 'return' | 'merge' | 'handler' | 'subroutine' | 'protected' | 'access' | 'class' | 'missing' | 'valid';

/** One case of cases.json. */
export interface VerifyCase {
  readonly id: string;
  /** The case's class file in the corpus folder. */
  readonly file: string;
  readonly major: number;
  readonly family: CaseFamily;
  /** The public static method the oracle calls. */
  readonly method: string;
  /** Other class files of the corpus folder the case's class may load. */
  readonly needs?: readonly string[];
}

/** The generated corpus: the cases and every class file by its file name. */
export interface VerifyCorpus {
  readonly cases: readonly VerifyCase[];
  readonly files: ReadonlyMap<string, Uint8Array>;
}

// ---- a small layer over the test assembler: labels, branches and switches ----

type Item =
  | number
  | { readonly c: Const }
  | { readonly c1: Const }
  | { readonly l: string }
  | { readonly j: number; readonly to: string }
  | { readonly ts: readonly [low: number, def: string, targets: readonly string[]] }
  | { readonly ls: readonly [def: string, pairs: readonly (readonly [number, string])[]] };

type Handler = readonly [start: string, end: string, handler: string, type: string | null];

interface Method {
  readonly name: string;
  readonly desc: string;
  readonly code?: readonly Item[];
  readonly access?: number;
  readonly maxStack?: number;
  readonly maxLocals?: number;
  readonly handlers?: readonly Handler[];
}

const L = (l: string): Item => ({ l });
const J = (op: number, to: string): Item => ({ j: op, to });
const C = (c: Const): Item => ({ c });

/** Lays out `items`: label positions, then the assembler's items with every branch and switch offset filled in. */
function layout(items: readonly Item[]): { code: (number | { c: Const } | { c1: Const })[]; at: Map<string, number> } {
  const at = new Map<string, number>();
  const size = (it: Item, pc: number): number => {
    if (typeof it === 'number') return 1;
    if ('c' in it) return 2;
    if ('c1' in it) return 1;
    if ('l' in it) return 0;
    if ('j' in it) return it.j === 0xc8 || it.j === 0xc9 ? 5 : 3;
    const pad = 3 - (pc % 4);
    if ('ts' in it) return 1 + pad + 12 + 4 * it.ts[2].length;
    return 1 + pad + 8 + 8 * it.ls[1].length;
  };
  let pc = 0;
  for (const it of items) {
    if (typeof it === 'object' && 'l' in it) {
      if (at.has(it.l)) throw new Error(`label ${it.l} twice`);
      at.set(it.l, pc);
    }
    pc += size(it, pc);
  }
  const target = (l: string): number => {
    const t = at.get(l);
    if (t === undefined) throw new Error(`no label ${l}`);
    return t;
  };
  const out: (number | { c: Const } | { c1: Const })[] = [];
  const u4 = (v: number): void => void out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  pc = 0;
  for (const it of items) {
    const here = pc;
    pc += size(it, here);
    if (typeof it === 'number') out.push(it);
    else if ('c' in it || 'c1' in it) out.push(it);
    else if ('l' in it) continue;
    else if ('j' in it) {
      const off = target(it.to) - here;
      out.push(it.j);
      if (it.j === 0xc8 || it.j === 0xc9) u4(off);
      else out.push((off >> 8) & 0xff, off & 0xff);
    } else {
      out.push('ts' in it ? 0xaa : 0xab);
      for (let i = 0; i < 3 - (here % 4); i++) out.push(0);
      if ('ts' in it) {
        const [low, def, targets] = it.ts;
        u4(target(def) - here); u4(low); u4(low + targets.length - 1);
        for (const t of targets) u4(target(t) - here);
      } else {
        const [def, pairs] = it.ls;
        u4(target(def) - here); u4(pairs.length);
        for (const [k, t] of pairs) { u4(k); u4(target(t) - here); }
      }
    }
  }
  return { code: out, at };
}

/** Assembles a class from methods written with labels. */
function cls(name: string, methods: readonly Method[], o: {
  major: number; superName?: string; staticFields?: readonly [string, string][]; opts?: Omit<AsmClassOptions, 'major'>;
  fieldAccess?: Readonly<Record<string, number>>;
}): Uint8Array {
  const asm = methods.map((m) => {
    if (!m.code) return { name: m.name, desc: m.desc, access: m.access, maxStack: m.maxStack, maxLocals: m.maxLocals };
    const { code, at } = layout(m.code);
    const pcOf = (l: string): number => {
      const v = at.get(l);
      if (v === undefined) throw new Error(`no label ${l}`);
      return v;
    };
    return {
      name: m.name, desc: m.desc, code, access: m.access, maxStack: m.maxStack, maxLocals: m.maxLocals,
      handlers: (m.handlers ?? []).map(([s, e, h, t]) => [pcOf(s), pcOf(e), pcOf(h), t] as const),
    };
  });
  const bytes = assembleClass(name, asm, o.staticFields ?? [], o.superName ?? 'java/lang/Object', { ...o.opts, major: o.major });
  return o.fieldAccess ? withFieldAccess(bytes, o.fieldAccess) : bytes;
}

/** Rewrites the access flags of the named fields (the test assembler writes public ones only). */
function withFieldAccess(bytes: Uint8Array, access: Readonly<Record<string, number>>): Uint8Array {
  const b = bytes.slice();
  const v = new DataView(b.buffer);
  let p = 8;
  const count = v.getUint16(p); p += 2;
  const utf8 = new Map<number, string>();
  for (let i = 1; i < count; i++) {
    const tag = v.getUint8(p++);
    if (tag === 1) {
      const n = v.getUint16(p);
      utf8.set(i, new TextDecoder().decode(b.subarray(p + 2, p + 2 + n)));
      p += 2 + n;
    } else if (tag === 5 || tag === 6) { p += 8; i++; }
    else if (tag === 7 || tag === 8 || tag === 16) p += 2;
    else if (tag === 15) p += 3;
    else p += 4;
  }
  p += 6;
  p += 2 + 2 * v.getUint16(p);
  const fields = v.getUint16(p); p += 2;
  const left = new Set(Object.keys(access));
  for (let i = 0; i < fields; i++) {
    const name = utf8.get(v.getUint16(p + 2))!;
    if (name in access) { v.setUint16(p, access[name]!); left.delete(name); }
    p += 6;
    const n = v.getUint16(p); p += 2;
    for (let a = 0; a < n; a++) p += 6 + v.getUint32(p + 2);
  }
  if (left.size > 0) throw new Error(`no field ${[...left].join(', ')}`);
  return b;
}

// ---- opcodes ----

const ACONST_NULL = 0x01, ICONST_0 = 0x03, ICONST_1 = 0x04, ICONST_2 = 0x05, ICONST_3 = 0x06, ICONST_5 = 0x08;
const LCONST_0 = 0x09, LCONST_1 = 0x0a, FCONST_0 = 0x0b, FCONST_1 = 0x0c, DCONST_1 = 0x0f, BIPUSH = 0x10, SIPUSH = 0x11;
const LDC = 0x12, LDC_W = 0x13, LDC2_W = 0x14;
const ILOAD = 0x15, ILOAD_0 = 0x1a, ILOAD_1 = 0x1b, ILOAD_3 = 0x1d, LLOAD_0 = 0x1e, LLOAD_1 = 0x1f, FLOAD_0 = 0x22, DLOAD_0 = 0x26;
const ALOAD_0 = 0x2a, ALOAD_1 = 0x2b, ALOAD_2 = 0x2c, ALOAD_3 = 0x2d;
const IALOAD = 0x2e, LALOAD = 0x2f, DALOAD = 0x31, AALOAD = 0x32, BALOAD = 0x33;
const ISTORE = 0x36, ISTORE_0 = 0x3b, ISTORE_1 = 0x3c, ISTORE_2 = 0x3d, LSTORE_0 = 0x3f, LSTORE_1 = 0x40, ISTORE_3 = 0x3e, FSTORE_0 = 0x43;
const ASTORE = 0x3a, ASTORE_0 = 0x4b, ASTORE_1 = 0x4c, ASTORE_2 = 0x4d, ASTORE_3 = 0x4e;
const IASTORE = 0x4f, AASTORE = 0x53, CASTORE = 0x55;
const POP = 0x57, POP2 = 0x58, DUP = 0x59, DUP_X1 = 0x5a, DUP_X2 = 0x5b, DUP2 = 0x5c, SWAP = 0x5f;
const IADD = 0x60, LADD = 0x61, FADD = 0x62, DADD = 0x63, IMUL = 0x68, IDIV = 0x6c, INEG = 0x74, LSHL = 0x79, IINC = 0x84;
const I2L = 0x85, I2F = 0x86, L2I = 0x88, F2D = 0x8d, D2F = 0x90, I2B = 0x91;
const LCMP = 0x94, FCMPL = 0x95, DCMPG = 0x98;
const IFEQ = 0x99, IFNE = 0x9a, IF_ICMPEQ = 0x9f, IF_ICMPNE = 0xa0, IF_ICMPLT = 0xa1, IF_ICMPGE = 0xa2, IF_ACMPEQ = 0xa5;
const GOTO = 0xa7, JSR = 0xa8, RET = 0xa9;
const IRETURN = 0xac, LRETURN = 0xad, DRETURN = 0xaf, ARETURN = 0xb0, RETURN = 0xb1;
const GETSTATIC = 0xb2, PUTSTATIC = 0xb3, GETFIELD = 0xb4, PUTFIELD = 0xb5;
const INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, INVOKEINTERFACE = 0xb9;
const NEW = 0xbb, NEWARRAY = 0xbc, ANEWARRAY = 0xbd, ARRAYLENGTH = 0xbe, ATHROW = 0xbf, CHECKCAST = 0xc0, INSTANCEOF = 0xc1;
const MONITORENTER = 0xc2, MONITOREXIT = 0xc3, WIDE = 0xc4, MULTIANEWARRAY = 0xc5, IFNULL = 0xc6, IFNONNULL = 0xc7, JSR_W = 0xc9;
const T_INT = 10, T_FLOAT = 6, T_SHORT = 9;

const OBJ = 'java/lang/Object';
const STR = 'java/lang/String';
const ACC_PUBLIC = 0x0001, ACC_PRIVATE = 0x0002, ACC_PROTECTED = 0x0004, ACC_STATIC = 0x0008, ACC_FINAL = 0x0010;
const PUBLIC_STATIC = ACC_PUBLIC | ACC_STATIC;

const objInit = C(['method', OBJ, '<init>', '()V']);
const newObject: Item[] = [NEW, C(['class', OBJ]), DUP, INVOKESPECIAL, objInit];
const hashCode = C(['method', OBJ, 'hashCode', '()I']);
const length = C(['method', STR, 'length', '()I']);
const str = (s: string): Item[] => [LDC_W, C(['string', s])];
/** An Integer: a live object of a class that is not a String. */
const boxed: Item[] = [ICONST_1, INVOKESTATIC, C(['method', 'java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;'])];
/** A constructor that only calls Object's. */
const plainInit: Method = { name: '<init>', desc: '()V', access: ACC_PUBLIC, code: [ALOAD_0, INVOKESPECIAL, objInit, RETURN] };
const initOf = (superName: string): Method => ({ name: '<init>', desc: '()V', access: ACC_PUBLIC, code: [ALOAD_0, INVOKESPECIAL, C(['method', superName, '<init>', '()V']), RETURN] });

/** The class name of a case: `corpus/` and the id in Pascal case. */
const className = (id: string): string => 'corpus/' + id.split('-').map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');

interface CaseSpec {
  readonly id: string;
  readonly family: CaseFamily;
  readonly major: number;
  /** The case's methods; `run` is the one called. */
  readonly methods: readonly Method[];
  readonly name?: string;
  readonly superName?: string;
  readonly staticFields?: readonly [string, string][];
  readonly opts?: Omit<AsmClassOptions, 'major'>;
  readonly fieldAccess?: Readonly<Record<string, number>>;
  readonly needs?: readonly string[];
}

/** What a case built by `one` may add: its run method's limits and handlers, and the case's other parts. */
type Extras = Pick<Method, 'maxStack' | 'maxLocals' | 'handlers'> & Partial<Omit<CaseSpec, 'id' | 'family' | 'major'>>;

/** A case whose `run` is one public static method with the given descriptor and code. */
function one(id: string, family: CaseFamily, major: number, desc: string, code: readonly Item[], more: Extras = {}): CaseSpec {
  const { maxStack, maxLocals, handlers, methods, ...rest } = more;
  return { id, family, major, ...rest, methods: [{ name: 'run', desc, code, access: PUBLIC_STATIC, maxStack, maxLocals, handlers }, ...(methods ?? [])] };
}

// ---- support classes ----

const BASE = 'corpus/pa/Base';
const HOLDER = 'corpus/Holder';
const HIDDEN = 'corpus/pa/Hidden';
const FINALS = 'corpus/Finals';

function supportClasses(): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  // a class with protected members, in package corpus/pa
  out.set('support-base.class', cls(BASE, [
    plainInit,
    { name: 'pm', desc: '()V', access: ACC_PROTECTED, code: [RETURN] },
    { name: 'packaged', desc: '()V', access: ACC_STATIC, code: [RETURN] },
  ], { major: 49, staticFields: [['ps', 'I']], opts: { instanceFields: [['pf', 'I']] }, fieldAccess: { pf: ACC_PROTECTED, ps: ACC_PROTECTED | ACC_STATIC } }));
  // a class with private, final, static and instance members
  out.set('support-holder.class', cls(HOLDER, [
    plainInit,
    { name: 'hidden', desc: '()V', access: ACC_PRIVATE | ACC_STATIC, code: [RETURN] },
    { name: 'stat', desc: '()V', access: PUBLIC_STATIC, code: [RETURN] },
    { name: 'inst', desc: '()V', access: ACC_PUBLIC, code: [RETURN] },
  ], { major: 47, staticFields: [['secret', 'I'], ['k', 'I'], ['sfield', 'I']], opts: { instanceFields: [['ifield', 'I']] }, fieldAccess: { secret: ACC_PRIVATE | ACC_STATIC, k: PUBLIC_STATIC | ACC_FINAL } }));
  // a class that is not public, in package corpus/pa
  out.set('support-hidden.class', cls(HIDDEN, [{ name: 'go', desc: '()V', access: PUBLIC_STATIC, code: [RETURN] }], { major: 45, staticFields: [['x', 'I']], opts: { access: 0x20 } }));
  // a class with a final method
  out.set('support-finals.class', cls(FINALS, [plainInit, { name: 'fixed', desc: '()V', access: ACC_PUBLIC | ACC_FINAL, code: [RETURN] }], { major: 49 }));
  return out;
}

// ---- the cases ----

function cases(): CaseSpec[] {
  // A family groups cases by the rule they exercise, not by the verdict expected: a case of any family may be accepted
  // (protected-field-own-receiver) and the verdict is only ever HotSpot's, recorded in hotspot.json. Only `valid`
  // promises acceptance (verify-corpus.test.ts checks it).
  const list: CaseSpec[] = [];
  const add = (...c: CaseSpec[]): void => void list.push(...c);
  const self = (id: string): string => className(id);

  // -- types: a value used as another type (gaps 1, 2 and 9; chapter 6's operand rules per group) --
  add(
    one('int-as-reference', 'types', 49, '()Ljava/lang/Object;', [ICONST_1, ARETURN]),
    one('float-as-reference', 'types', 45, '()V', [FCONST_1, INVOKEVIRTUAL, hashCode, POP, RETURN]),
    one('long-half-as-reference', 'types', 47, '()Ljava/lang/Object;', [LCONST_1, LSTORE_0, ALOAD_1, ARETURN]),
    one('long-as-reference-local', 'types', 49, '()Ljava/lang/Object;', [LCONST_1, LSTORE_0, ALOAD_0, ARETURN]),
  );
  {
    const id = 'int-putfield-reference';
    add(one(id, 'types', 45, '()V', [NEW, C(['class', self(id)]), DUP, INVOKESPECIAL, C(['method', self(id), '<init>', '()V']), ICONST_1, PUTFIELD, C(['field', self(id), 'ref', 'Ljava/lang/Object;']), RETURN],
      { methods: [plainInit], opts: { instanceFields: [['ref', 'Ljava/lang/Object;']] } }));
  }
  {
    const id = 'int-putstatic-reference';
    add(one(id, 'types', 47, '()V', [ICONST_1, PUTSTATIC, C(['field', self(id), 'ref', 'Ljava/lang/Object;']), RETURN], { staticFields: [['ref', 'Ljava/lang/Object;']] }));
  }
  add(one('int-aastore', 'types', 49, '()V', [ICONST_1, ANEWARRAY, C(['class', OBJ]), ICONST_0, ICONST_5, AASTORE, RETURN]));
  {
    const id = 'wrong-class-getfield';
    add(one(id, 'types', 45, '()V', [...str('s'), GETFIELD, C(['field', self(id), 'v', 'I']), POP, RETURN], { opts: { instanceFields: [['v', 'I']] } }));
  }
  {
    const id = 'wrong-class-putfield';
    add(one(id, 'types', 47, '()V', [...str('s'), ICONST_1, PUTFIELD, C(['field', self(id), 'v', 'I']), RETURN], { opts: { instanceFields: [['v', 'I']] } }));
  }
  {
    const id = 'wrong-class-putfield-value';
    add(one(id, 'types', 45, '()V', [NEW, C(['class', self(id)]), DUP, INVOKESPECIAL, C(['method', self(id), '<init>', '()V']), ...str('s'), PUTFIELD, C(['field', self(id), 'n', 'Ljava/lang/Integer;']), RETURN],
      { methods: [plainInit], opts: { instanceFields: [['n', 'Ljava/lang/Integer;']] } }));
  }
  {
    const id = 'wrong-class-putstatic';
    add(one(id, 'types', 49, '()V', [...str('s'), PUTSTATIC, C(['field', self(id), 'n', 'Ljava/lang/Integer;']), RETURN], { staticFields: [['n', 'Ljava/lang/Integer;']] }));
  }
  add(
    one('wrong-class-invokevirtual', 'types', 45, '()I', [...str('s'), INVOKEVIRTUAL, C(['method', 'java/lang/Integer', 'intValue', '()I']), IRETURN]),
    one('wrong-class-arraylength', 'types', 47, '()I', [...str('s'), ARRAYLENGTH, IRETURN]),
    one('wrong-class-aastore-array', 'types', 49, '()V', [...str('s'), ICONST_0, ACONST_NULL, AASTORE, RETURN]),
    one('athrow-not-throwable', 'types', 45, '()V', [...str('s'), ATHROW]),
    one('athrow-int', 'types', 47, '()V', [ICONST_1, ATHROW]),
    one('monitorenter-int', 'types', 49, '()V', [ICONST_1, MONITORENTER, RETURN]),
    one('monitorexit-float', 'types', 45, '()V', [FCONST_1, MONITOREXIT, RETURN]),
    // loads and stores
    one('iload-of-reference', 'types', 47, '()I', [ACONST_NULL, ASTORE_0, ILOAD_0, IRETURN]),
    one('lload-of-int', 'types', 49, '()J', [ICONST_1, ISTORE_0, ICONST_1, ISTORE_1, LLOAD_0, LRETURN]),
    one('fload-of-int', 'types', 45, '()V', [ICONST_1, ISTORE_0, FLOAD_0, POP, RETURN]),
    one('dload-of-long', 'types', 47, '()D', [LCONST_1, LSTORE_0, DLOAD_0, DRETURN]),
    one('aload-of-int', 'types', 49, '()Ljava/lang/Object;', [ICONST_1, ISTORE_0, ALOAD_0, ARETURN]),
    one('astore-of-int', 'types', 45, '()V', [ICONST_1, ASTORE_0, RETURN]),
    one('istore-of-float', 'types', 47, '()V', [FCONST_1, ISTORE_0, RETURN]),
    one('lstore-of-double', 'types', 49, '()V', [DCONST_1, LSTORE_0, RETURN]),
    one('lload-second-half', 'types', 45, '()J', [LCONST_1, LSTORE_0, LLOAD_1, LRETURN]),
    // array loads and stores
    one('iaload-object-array', 'types', 47, '()I', [ICONST_1, ANEWARRAY, C(['class', OBJ]), ICONST_0, IALOAD, IRETURN]),
    one('aaload-int-array', 'types', 49, '()Ljava/lang/Object;', [ICONST_1, NEWARRAY, T_INT, ICONST_0, AALOAD, ARETURN]),
    one('iastore-float-value', 'types', 45, '()V', [ICONST_1, NEWARRAY, T_INT, ICONST_0, FCONST_1, IASTORE, RETURN]),
    one('aaload-float-index', 'types', 47, '()Ljava/lang/Object;', [ICONST_1, ANEWARRAY, C(['class', OBJ]), FCONST_0, AALOAD, ARETURN]),
    one('baload-int-array', 'types', 49, '()I', [ICONST_1, NEWARRAY, T_INT, ICONST_0, BALOAD, IRETURN]),
    one('castore-short-array', 'types', 45, '()V', [ICONST_1, NEWARRAY, T_SHORT, ICONST_0, ICONST_1, CASTORE, RETURN]),
    one('laload-int-array', 'types', 47, '()J', [ICONST_1, NEWARRAY, T_INT, ICONST_0, LALOAD, LRETURN]),
    one('daload-float-array', 'types', 49, '()D', [ICONST_1, NEWARRAY, T_FLOAT, ICONST_0, DALOAD, DRETURN]),
    // arithmetic per type
    one('iadd-float', 'types', 45, '()I', [ICONST_1, FCONST_1, IADD, IRETURN]),
    one('ladd-ints', 'types', 47, '()J', [ICONST_1, ICONST_1, LCONST_1, LADD, LRETURN]),
    one('fadd-ints', 'types', 49, '()V', [ICONST_1, ICONST_1, FADD, POP, RETURN]),
    one('dadd-longs', 'types', 45, '()D', [LCONST_1, LCONST_1, DADD, DRETURN]),
    one('lshl-long-distance', 'types', 47, '()J', [LCONST_1, LCONST_1, LSHL, POP, RETURN]),
    one('ineg-reference', 'types', 49, '()I', [ACONST_NULL, INEG, IRETURN]),
    one('iinc-reference', 'types', 45, '()V', [ACONST_NULL, ASTORE_0, IINC, 0, 1, RETURN]),
    // conversions
    one('i2l-float', 'types', 47, '()J', [FCONST_1, I2L, LRETURN]),
    one('l2i-ints', 'types', 49, '()I', [ICONST_1, ICONST_1, L2I, IRETURN]),
    one('f2d-double', 'types', 45, '()D', [DCONST_1, F2D, DRETURN]),
    one('d2f-long', 'types', 47, '()V', [LCONST_1, D2F, POP, RETURN]),
    one('i2b-reference', 'types', 49, '()I', [ACONST_NULL, I2B, IRETURN]),
    // comparisons
    one('lcmp-ints', 'types', 45, '()I', [ICONST_1, ICONST_1, ICONST_1, ICONST_1, LCMP, IRETURN]),
    one('fcmpl-ints', 'types', 47, '()I', [ICONST_1, ICONST_1, FCMPL, IRETURN]),
    one('dcmpg-longs', 'types', 49, '()I', [LCONST_1, LCONST_1, DCMPG, IRETURN]),
    one('if-icmpeq-references', 'types', 45, '()V', [ACONST_NULL, ACONST_NULL, J(IF_ICMPEQ, 'a'), L('a'), RETURN]),
    one('if-acmpeq-ints', 'types', 47, '()V', [ICONST_1, ICONST_1, J(IF_ACMPEQ, 'a'), L('a'), RETURN]),
    one('ifnull-int', 'types', 49, '()V', [ICONST_1, J(IFNULL, 'a'), L('a'), RETURN]),
    one('ifeq-reference', 'types', 45, '()V', [ACONST_NULL, J(IFEQ, 'a'), L('a'), RETURN]),
  );
  {
    const id = 'getfield-on-int';
    add(one(id, 'types', 47, '()I', [ICONST_1, GETFIELD, C(['field', self(id), 'v', 'I']), IRETURN], { opts: { instanceFields: [['v', 'I']] } }));
  }
  {
    const id = 'putstatic-float-into-int';
    add(one(id, 'types', 49, '()V', [FCONST_1, PUTSTATIC, C(['field', self(id), 'i', 'I']), RETURN], { staticFields: [['i', 'I']] }));
  }
  add(
    // each invoke
    one('invokevirtual-float-argument', 'types', 45, '()C', [...str('s'), FCONST_1, INVOKEVIRTUAL, C(['method', STR, 'charAt', '(I)C']), IRETURN]),
    one('invokevirtual-int-receiver', 'types', 47, '()I', [ICONST_1, INVOKEVIRTUAL, hashCode, IRETURN]),
    one('invokestatic-float-argument', 'types', 49, '()Ljava/lang/String;', [FCONST_1, INVOKESTATIC, C(['method', 'java/lang/Integer', 'toString', '(I)Ljava/lang/String;']), ARETURN]),
    one('invokestatic-reference-for-long', 'types', 45, '()Ljava/lang/String;', [ACONST_NULL, ACONST_NULL, INVOKESTATIC, C(['method', 'java/lang/Long', 'toString', '(J)Ljava/lang/String;']), ARETURN]),
    one('invokeinterface-int-receiver', 'types', 47, '()V', [ICONST_1, INVOKEINTERFACE, C(['imethod', 'java/lang/Runnable', 'run', '()V']), 1, 0, RETURN]),
    one('invokeinterface-int-argument', 'types', 49, '()I', [ACONST_NULL, ICONST_1, INVOKEINTERFACE, C(['imethod', 'java/lang/Comparable', 'compareTo', '(Ljava/lang/Object;)I']), 2, 0, IRETURN]),
    one('invokespecial-int-receiver', 'types', 45, '()V', [ICONST_1, INVOKESPECIAL, objInit, RETURN]),
    // a live object of another class where a class is declared, at each place a value's class is checked
    one('invokevirtual-wrong-class-argument', 'types', 47, '()Ljava/lang/String;', [...str('s'), ...boxed, INVOKEVIRTUAL, C(['method', STR, 'concat', '(Ljava/lang/String;)Ljava/lang/String;']), ARETURN]),
    one('invokestatic-wrong-class-argument', 'types', 49, '()I', [...boxed, INVOKESTATIC, C(['method', 'java/lang/Integer', 'parseInt', '(Ljava/lang/String;)I']), IRETURN]),
    one('invokespecial-wrong-class-argument', 'types', 45, '()Ljava/lang/Object;', [NEW, C(['class', 'java/lang/StringBuilder']), DUP, ...boxed, INVOKESPECIAL, C(['method', 'java/lang/StringBuilder', '<init>', '(Ljava/lang/String;)V']), ARETURN]),
    one('invokeinterface-wrong-class-argument', 'types', 47, '()Ljava/lang/Object;', [ACONST_NULL, ...boxed, INVOKEINTERFACE, C(['imethod', 'java/util/List', 'toArray', '([Ljava/lang/Object;)[Ljava/lang/Object;']), 2, 0, ARETURN]),
    one('interface-used-as-class', 'types', 49, '()I', [INVOKESTATIC, C(['method', 'java/util/Collections', 'emptyList', '()Ljava/util/List;']), INVOKEVIRTUAL, C(['method', 'java/util/ArrayList', 'size', '()I']), IRETURN]),
    // new and arrays
    one('newarray-float-count', 'types', 47, '()Ljava/lang/Object;', [FCONST_1, NEWARRAY, T_INT, ARETURN]),
    one('anewarray-reference-count', 'types', 49, '()Ljava/lang/Object;', [ACONST_NULL, ANEWARRAY, C(['class', OBJ]), ARETURN]),
    one('multianewarray-reference-dimension', 'types', 45, '()Ljava/lang/Object;', [ICONST_1, ACONST_NULL, MULTIANEWARRAY, C(['class', '[[I']), 2, ARETURN]),
    one('multianewarray-too-many-dimensions', 'types', 47, '()Ljava/lang/Object;', [ICONST_1, ICONST_1, MULTIANEWARRAY, C(['class', '[I']), 2, ARETURN]),
    one('new-array-class', 'types', 49, '()Ljava/lang/Object;', [NEW, C(['class', '[I']), ARETURN]),
    one('newarray-bad-type', 'types', 45, '()Ljava/lang/Object;', [ICONST_1, NEWARRAY, 3, ARETURN]),
    // checkcast and instanceof
    one('checkcast-int', 'types', 47, '()Ljava/lang/Object;', [ICONST_1, CHECKCAST, C(['class', STR]), ARETURN]),
    one('instanceof-float', 'types', 49, '()I', [FCONST_1, INSTANCEOF, C(['class', STR]), IRETURN]),
    // switches
    one('tableswitch-float-key', 'types', 45, '()V', [FCONST_1, { ts: [0, 'd', ['d']] }, L('d'), RETURN]),
    one('lookupswitch-reference-key', 'types', 47, '()V', [ACONST_NULL, { ls: ['d', [[1, 'd']]] }, L('d'), RETURN]),
  );

  // -- return: the return instruction and the returned value (gap 5) --
  add(
    one('ireturn-from-void', 'return', 49, '()V', [ICONST_1, IRETURN]),
    one('return-from-int', 'return', 45, '()I', [RETURN]),
    one('lreturn-from-int', 'return', 47, '()I', [LCONST_1, LRETURN]),
    one('ireturn-float', 'return', 49, '()I', [FCONST_1, IRETURN]),
    one('dreturn-long', 'return', 45, '()D', [LCONST_1, DRETURN]),
    one('areturn-wrong-class', 'return', 47, '()Ljava/lang/Integer;', [...str('s'), ARETURN]),
    one('areturn-object-for-array', 'return', 49, '()[I', [ICONST_1, ANEWARRAY, C(['class', OBJ]), ARETURN]),
    one('areturn-from-void', 'return', 45, '()V', [ACONST_NULL, ARETURN]),
  );

  // -- stack: depths, locals, targets, the code's end (gap 3) --
  add(
    one('stack-underflow', 'stack', 47, '()V', [POP, RETURN]),
    one('stack-overflow', 'stack', 49, '()V', [ICONST_1, ICONST_1, POP2, RETURN], { maxStack: 1 }),
    one('local-out-of-range', 'stack', 45, '()I', [ILOAD_3, IRETURN], { maxLocals: 1 }),
    one('wide-local-out-of-range', 'stack', 47, '()I', [WIDE, ILOAD, 1, 0, IRETURN], { maxLocals: 4 }),
    one('long-store-past-locals', 'stack', 49, '()V', [LCONST_1, LSTORE_1, RETURN], { maxLocals: 2 }),
    one('branch-mid-instruction', 'stack', 45, '()V', [J(GOTO, 'm'), SIPUSH, L('m'), 0, 0, POP, RETURN]),
    one('branch-outside-code', 'stack', 47, '()V', [GOTO, 0, 100, RETURN]),
    one('fall-off-end', 'stack', 49, '()V', [ICONST_1, POP]),
    one('dup-long-half', 'stack', 45, '()V', [LCONST_1, DUP, POP, POP2, RETURN]),
    one('pop-long-half', 'stack', 47, '()V', [LCONST_1, POP, POP, RETURN]),
    one('swap-long', 'stack', 49, '()V', [LCONST_1, SWAP, POP2, RETURN]),
    one('dup-x1-under-long', 'stack', 45, '()V', [LCONST_1, ICONST_1, DUP_X1, POP, POP2, POP, RETURN]),
    one('max-locals-below-arguments', 'stack', 47, '(JI)V', [RETURN], { maxLocals: 1 }),
    one('undefined-opcode', 'stack', 49, '()V', [0xcb, RETURN]),
    one('code-length-zero', 'stack', 45, '()V', []),
  );

  // -- init: every misuse of new and this (7.2, gap 4) --
  const initCase = (id: string, major: number, init: readonly Item[], extra: Partial<CaseSpec> = {}, initLocals?: number): CaseSpec => {
    const me = self(id);
    return {
      id, family: 'init', major, ...extra,
      methods: [
        { name: 'run', desc: '()V', access: PUBLIC_STATIC, code: [NEW, C(['class', me]), DUP, INVOKESPECIAL, C(['method', me, '<init>', '()V']), POP, RETURN] },
        { name: '<init>', desc: '()V', access: ACC_PUBLIC, code: init, maxLocals: initLocals },
        ...(extra.methods ?? []),
      ],
    };
  };
  add(
    one('new-used-before-init', 'init', 45, '()I', [NEW, C(['class', OBJ]), INVOKEVIRTUAL, hashCode, IRETURN]),
    one('new-init-twice', 'init', 47, '()V', [NEW, C(['class', OBJ]), DUP, DUP, INVOKESPECIAL, objInit, INVOKESPECIAL, objInit, RETURN]),
    one('new-passed-uninitialised', 'init', 49, '()Ljava/lang/String;', [NEW, C(['class', OBJ]), INVOKESTATIC, C(['method', STR, 'valueOf', '(Ljava/lang/Object;)Ljava/lang/String;']), ARETURN]),
    one('new-returned-uninitialised', 'init', 45, '()Ljava/lang/Object;', [NEW, C(['class', OBJ]), ARETURN]),
    one('new-init-wrong-class', 'init', 47, '()V', [NEW, C(['class', 'java/lang/StringBuilder']), DUP, INVOKESPECIAL, objInit, POP, RETURN]),
    one('new-stored-uninitialised', 'init', 49, '()V', [NEW, C(['class', OBJ]), ASTORE_0, ALOAD_0, PUTSTATIC, C(['field', self('new-stored-uninitialised'), 'o', 'Ljava/lang/Object;']), RETURN], { staticFields: [['o', 'Ljava/lang/Object;']] }),
    one('new-across-backward-branch', 'init', 45, '()V', [
      ICONST_0, ISTORE_1, NEW, C(['class', OBJ]), L('top'), IINC, 1, 1, ILOAD_1, ICONST_2, J(IF_ICMPLT, 'top'), DUP, INVOKESPECIAL, objInit, POP, RETURN,
    ]),
    one('new-in-try-range', 'init', 47, '()V', [L('s'), NEW, C(['class', OBJ]), DUP, INVOKESPECIAL, objInit, POP, L('e'), RETURN, L('h'), POP, RETURN], { handlers: [['s', 'e', 'h', null]] }),
    one('new-initialised-through-local', 'init', 49, '()I', [NEW, C(['class', OBJ]), ASTORE_1, ALOAD_1, INVOKESPECIAL, objInit, ALOAD_1, INVOKEVIRTUAL, hashCode, IRETURN]),
  );
  {
    const id = 'this-used-before-super';
    add(initCase(id, 45, [ALOAD_0, INVOKEVIRTUAL, hashCode, POP, ALOAD_0, INVOKESPECIAL, objInit, RETURN]));
  }
  {
    const id = 'this-getfield-before-super';
    add(initCase(id, 47, [ALOAD_0, GETFIELD, C(['field', self(id), 'v', 'I']), POP, ALOAD_0, INVOKESPECIAL, objInit, RETURN], { opts: { instanceFields: [['v', 'I']] } }));
  }
  {
    const id = 'this-putfield-before-super';
    add(initCase(id, 49, [ALOAD_0, ICONST_1, PUTFIELD, C(['field', self(id), 'v', 'I']), ALOAD_0, INVOKESPECIAL, objInit, RETURN], { opts: { instanceFields: [['v', 'I']] } }));
  }
  {
    const id = 'this-stored-before-super';
    add(initCase(id, 45, [ALOAD_0, PUTSTATIC, C(['field', self(id), 'o', 'Ljava/lang/Object;']), ALOAD_0, INVOKESPECIAL, objInit, RETURN], { staticFields: [['o', 'Ljava/lang/Object;']] }));
  }
  add(
    initCase('constructor-without-super', 47, [RETURN]),
    initCase('constructor-initialises-another-object', 49, [...newObject, POP, RETURN]),
    initCase('constructor-calls-unrelated-init', 45, [ALOAD_0, INVOKESPECIAL, C(['method', STR, '<init>', '()V']), RETURN]),
    initCase('constructor-super-twice', 47, [ALOAD_0, INVOKESPECIAL, objInit, ALOAD_0, INVOKESPECIAL, objInit, RETURN]),
    initCase('constructor-super-on-one-path', 49, [ICONST_0, J(IFEQ, 'r'), ALOAD_0, INVOKESPECIAL, objInit, L('r'), RETURN]),
    initCase('constructor-this-in-local-then-super', 45, [ALOAD_0, ASTORE_1, ALOAD_1, INVOKESPECIAL, objInit, RETURN], {}, 2),
  );
  {
    const id = 'constructor-calls-this';
    const me = self(id);
    add(initCase(id, 47, [ALOAD_0, ICONST_1, INVOKESPECIAL, C(['method', me, '<init>', '(I)V']), RETURN], {
      methods: [{ name: '<init>', desc: '(I)V', access: ACC_PUBLIC, code: [ALOAD_0, INVOKESPECIAL, objInit, RETURN] }],
    }));
  }

  // -- merge: what two paths' types merge to --
  const integerOf = C(['method', 'java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;']);
  const longOf = C(['method', 'java/lang/Long', 'valueOf', '(J)Ljava/lang/Long;']);
  /** if (local 0 == 0) a else b, then `use`. */
  const fork = (a: readonly Item[], b: readonly Item[], use: readonly Item[]): Item[] => [ICONST_0, ISTORE_0, ILOAD_0, J(IFEQ, 'a'), ...b, J(GOTO, 'join'), L('a'), ...a, L('join'), ...use];
  add(
    one('merge-same-class', 'merge', 49, '()I', fork(str('a'), str('b'), [INVOKEVIRTUAL, length, IRETURN])),
    one('merge-siblings-as-superclass', 'merge', 45, '()I', fork([ICONST_1, INVOKESTATIC, integerOf], [LCONST_1, INVOKESTATIC, longOf], [INVOKEVIRTUAL, C(['method', 'java/lang/Number', 'intValue', '()I']), IRETURN])),
    one('merge-siblings-as-one', 'merge', 47, '()I', fork([ICONST_1, INVOKESTATIC, integerOf], [LCONST_1, INVOKESTATIC, longOf], [INVOKEVIRTUAL, C(['method', 'java/lang/Integer', 'intValue', '()I']), IRETURN])),
    one('merge-class-and-array-as-array', 'merge', 49, '()I', fork(str('a'), [ICONST_1, NEWARRAY, T_INT], [ARRAYLENGTH, IRETURN])),
    one('merge-class-and-array-as-object', 'merge', 45, '()I', fork(str('a'), [ICONST_1, NEWARRAY, T_INT], [INVOKEVIRTUAL, hashCode, IRETURN])),
    one('merge-reference-and-int-used', 'merge', 47, '()I', [ICONST_0, ISTORE_0, ILOAD_0, J(IFEQ, 'a'), ICONST_1, ISTORE_1, J(GOTO, 'join'), L('a'), ACONST_NULL, ASTORE_1, L('join'), ILOAD_1, IRETURN]),
    one('merge-reference-and-int-unused', 'merge', 49, '()I', [ICONST_0, ISTORE_0, ILOAD_0, J(IFEQ, 'a'), ICONST_1, ISTORE_1, J(GOTO, 'join'), L('a'), ACONST_NULL, ASTORE_1, L('join'), ICONST_0, IRETURN]),
    one('merge-different-depths', 'merge', 45, '()V', fork([ICONST_1, ICONST_1], [ICONST_1], [POP, RETURN])),
    one('merge-null-and-class', 'merge', 47, '()I', fork([ACONST_NULL], str('b'), [INVOKEVIRTUAL, length, IRETURN])),
    one('merge-arrays-of-siblings-as-object-array', 'merge', 49, '()I', fork([ICONST_1, ANEWARRAY, C(['class', 'java/lang/Integer'])], [ICONST_1, ANEWARRAY, C(['class', 'java/lang/Long'])], [ARRAYLENGTH, IRETURN])),
    one('merge-arrays-of-siblings-as-one', 'merge', 45, '()I', fork([ICONST_1, ANEWARRAY, C(['class', 'java/lang/Integer'])], [ICONST_1, ANEWARRAY, C(['class', 'java/lang/Long'])], [ICONST_0, AALOAD, INVOKEVIRTUAL, C(['method', 'java/lang/Integer', 'intValue', '()I']), IRETURN])),
    one('merge-int-and-float-arrays', 'merge', 47, '()I', fork([ICONST_1, NEWARRAY, T_INT], [ICONST_1, NEWARRAY, T_FLOAT], [ICONST_0, IALOAD, IRETURN])),
    one('merge-interface-receiver', 'merge', 49, '()I', fork(str('a'), [ICONST_1, INVOKESTATIC, integerOf], [ACONST_NULL, INVOKEINTERFACE, C(['imethod', 'java/lang/Comparable', 'compareTo', '(Ljava/lang/Object;)I']), 2, 0, IRETURN])),
    one('merge-loop-changes-local', 'merge', 45, '()I', [ICONST_0, ISTORE_0, L('top'), ILOAD_0, POP, FCONST_1, FSTORE_0, ICONST_0, J(IFNE, 'top'), ICONST_0, IRETURN]),
    one('merge-siblings-into-field', 'merge', 47, '()V', fork([ICONST_1, INVOKESTATIC, integerOf], [LCONST_1, INVOKESTATIC, longOf], [PUTSTATIC, C(['field', self('merge-siblings-into-field'), 'n', 'Ljava/lang/Integer;']), RETURN]), { staticFields: [['n', 'Ljava/lang/Integer;']] }),
  );

  // -- handler: catch types and the locals a handler sees --
  const throwing: Item[] = [ICONST_1, ICONST_0, IDIV, POP];
  add(
    one('handler-catch-type-not-throwable', 'handler', 49, '()V', [L('s'), ...throwing, L('e'), RETURN, L('h'), POP, RETURN], { handlers: [['s', 'e', 'h', STR]] }),
    one('handler-local-set-inside-range', 'handler', 45, '()I', [ICONST_5, ISTORE_1, L('s'), ACONST_NULL, ASTORE_1, ...throwing, L('e'), ICONST_0, IRETURN, L('h'), POP, ILOAD_1, IRETURN], { handlers: [['s', 'e', 'h', null]] }),
    one('handler-local-set-before-range', 'handler', 47, '()I', [ICONST_5, ISTORE_1, L('s'), ...throwing, L('e'), ICONST_0, IRETURN, L('h'), POP, ILOAD_1, IRETURN], { handlers: [['s', 'e', 'h', null]] }),
    one('handler-stack-cleared', 'handler', 49, '()V', [ICONST_1, L('s'), ...throwing, L('e'), POP, RETURN, L('h'), POP, POP, RETURN], { handlers: [['s', 'e', 'h', null]] }),
    one('handler-type-too-narrow', 'handler', 45, '()V', [L('s'), ...throwing, L('e'), RETURN, L('h'), INVOKEVIRTUAL, C(['method', 'java/lang/ArithmeticException', 'getMessage', '()Ljava/lang/String;']), POP, RETURN], { handlers: [['s', 'e', 'h', 'java/lang/Throwable']] }),
    one('handler-type-used', 'handler', 47, '()V', [L('s'), ...throwing, L('e'), RETURN, L('h'), INVOKEVIRTUAL, C(['method', 'java/lang/ArithmeticException', 'getMessage', '()Ljava/lang/String;']), POP, RETURN], { handlers: [['s', 'e', 'h', 'java/lang/ArithmeticException']] }),
    one('handler-empty-range', 'handler', 49, '()V', [L('s'), ...throwing, RETURN, L('h'), POP, RETURN], { handlers: [['s', 's', 'h', null]] }),
    one('handler-entry-mid-instruction', 'handler', 45, '()V', [L('s'), SIPUSH, L('m'), 0, 0, POP, L('e'), RETURN], { handlers: [['s', 'e', 'm', null]] }),
    // an entry at pc 0: over code nothing reaches, and over code the method's entry reaches
    one('handler-entry-at-zero-unreached-range', 'handler', 49, '()V', [L('z'), RETURN, L('s'), ICONST_0, POP, L('e'), RETURN], { handlers: [['s', 'e', 'z', null]] }),
    one('handler-entry-at-zero-unreached-range-major-45', 'handler', 45, '()V', [L('z'), RETURN, L('s'), ICONST_0, POP, L('e'), RETURN], { handlers: [['s', 'e', 'z', null]] }),
    one('handler-entry-at-zero-reached-range', 'handler', 49, '()V', [L('z'), ...throwing, L('e'), RETURN], { handlers: [['z', 'e', 'z', null]] }),
    one('handler-entry-at-zero-unreached-range-pops', 'handler', 47, '()V', [L('z'), POP, RETURN, L('s'), ICONST_0, POP, L('e'), RETURN], { handlers: [['s', 'e', 'z', null]] }),
    // the same shapes with the entry past pc 0
    one('handler-entry-past-zero-unreached-range', 'handler', 49, '()V', [J(GOTO, 'z'), L('z'), RETURN, L('s'), ICONST_0, POP, L('e'), RETURN], { handlers: [['s', 'e', 'z', null]] }),
    one('handler-entry-past-zero-unreached-range-pops', 'handler', 47, '()V', [RETURN, L('z'), POP, RETURN, L('s'), ICONST_0, POP, L('e'), RETURN], { handlers: [['s', 'e', 'z', null]] }),
    one('handler-long-local-half-overwritten', 'handler', 47, '()J', [LCONST_1, LSTORE_0, L('s'), ICONST_1, ISTORE_1, ...throwing, L('e'), LCONST_0, LRETURN, L('h'), POP, LLOAD_0, LRETURN], { handlers: [['s', 'e', 'h', null]] }),
  );

  // -- subroutines (7.3) --
  add(
    one('finally-jsr-valid', 'valid', 49, '()I', [
      ICONST_1, ISTORE_0,
      L('ts'), ILOAD_0, ICONST_2, IMUL, ISTORE_0, L('te'),
      J(JSR, 'f'), ILOAD_0, IRETURN,
      L('h'), ASTORE_1, J(JSR, 'f'), ALOAD_1, ATHROW,
      L('f'), ASTORE_2, IINC, 0, 1, RET, 2,
    ], { handlers: [['ts', 'te', 'h', null]] }),
    one('jsr-version-51', 'subroutine', 51, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_0, RET, 0]),
    one('ret-through-int', 'subroutine', 49, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_0, ICONST_0, ISTORE_1, RET, 1]),
    one('ret-address-loaded', 'subroutine', 45, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_0, ALOAD_0, ASTORE_1, RET, 1]),
    one('subroutine-nested', 'valid', 47, '()V', [J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, RET, 1]),
    one('subroutine-shared', 'valid', 49, '()V', [J(JSR, 's'), J(JSR, 's'), RETURN, L('s'), ASTORE_0, RET, 0]),
    one('subroutine-two-rets', 'subroutine', 45, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_0, ICONST_0, J(IFEQ, 'b'), RET, 0, L('b'), RET, 0]),
    one('subroutine-jsr-w', 'valid', 47, '()V', [J(JSR_W, 's'), RETURN, L('s'), ASTORE_0, RET, 0]),
    one('subroutine-without-ret', 'subroutine', 49, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_0, RETURN]),
    one('subroutine-left-by-goto', 'subroutine', 45, '()V', [J(JSR, 's'), L('back'), RETURN, L('s'), ASTORE_0, J(GOTO, 'back')]),
    one('subroutine-ret-two-levels', 'subroutine', 47, '()V', [J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, RET, 0]),
    one('subroutine-recursive', 'subroutine', 49, '()V', [ICONST_0, ISTORE_0, J(JSR, 's'), RETURN, L('s'), ASTORE_1, ILOAD_0, J(IFNE, 'x'), IINC, 0, 1, J(JSR, 's'), RETURN, L('x'), RET, 1]),
    one('subroutine-local-touched', 'subroutine', 45, '()I', [...str('s'), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, length, IRETURN, L('s'), ASTORE_1, ICONST_1, ISTORE_2, RET, 1]),
    one('subroutine-local-untouched', 'valid', 47, '()I', [...str('s'), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, length, IRETURN, L('s'), ASTORE_1, ICONST_1, ISTORE_3, RET, 1]),
    one('subroutine-local-untouched-two-types', 'valid', 49, '()I', [
      ...str('s'), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, length, POP,
      ICONST_3, ISTORE_2, J(JSR, 's'), ILOAD, 2, IRETURN,
      L('s'), ASTORE_1, RET, 1,
    ]),
    one('subroutine-handler-inside', 'subroutine', 45, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_1, L('hs'), ...throwing, L('he'), L('r'), RET, 1, L('h'), POP, J(GOTO, 'r')], { handlers: [['hs', 'he', 'h', null]] }),
    one('subroutine-handler-across', 'subroutine', 47, '()V', [L('hs'), J(JSR, 's'), RETURN, L('s'), ASTORE_1, ...throwing, RET, 1, L('he'), L('h'), POP, RETURN], { handlers: [['hs', 'he', 'h', null]] }),
    one('subroutine-handler-across-rets', 'subroutine', 49, '()V', [L('hs'), J(JSR, 's'), RETURN, L('s'), ASTORE_1, ...throwing, RET, 1, L('he'), L('h'), POP, RET, 1], { handlers: [['hs', 'he', 'h', null]] }),
  );
  // a stale return address (Review Focus 1): A's activation of S has ended, B's has begun, and a ret goes through
  // A's address. A counter in local 0 stops each method after two calls, should it ever run.
  add(
    one('stale-address-in-local', 'subroutine', 49, '()V', [
      ICONST_0, ISTORE_0, J(JSR, 's'), ILOAD_0, ICONST_2, J(IF_ICMPGE, 'end'), J(JSR, 's'), L('end'), RETURN,
      L('s'), ILOAD_0, J(IFNE, 'second'), ASTORE_1, IINC, 0, 1, RET, 1,
      L('second'), ASTORE_2, IINC, 0, 1, RET, 1,
    ]),
    one('stale-address-on-stack', 'subroutine', 45, '()V', [
      ICONST_0, ISTORE_0, J(JSR, 's'), ASTORE_3, ILOAD_0, ICONST_2, J(IF_ICMPGE, 'end'), J(JSR, 's'), ASTORE_3, L('end'), RETURN,
      L('s'), ILOAD_0, J(IFNE, 'second'), DUP, ASTORE_1, IINC, 0, 1, RET, 1,
      L('second'), DUP, ASTORE_1, IINC, 0, 1, RET, 3,
    ]),
    one('stale-address-by-dup', 'subroutine', 47, '()V', [
      ICONST_0, ISTORE_0, J(JSR, 's'), ILOAD_0, ICONST_2, J(IF_ICMPGE, 'end'), J(JSR, 's'), L('end'), RETURN,
      L('s'), ILOAD_0, J(IFNE, 'second'), DUP, ASTORE_1, ASTORE_3, IINC, 0, 1, RET, 1,
      L('second'), ASTORE_2, IINC, 0, 1, RET, 3,
    ]),
    one('stale-address-through-handler', 'subroutine', 49, '()V', [
      ICONST_0, ISTORE_0, J(JSR, 's'),
      L('hs'), ILOAD_0, ICONST_2, J(IF_ICMPGE, 'end'), IINC, 0, 1, ...throwing, J(GOTO, 'end'),
      L('s'), ASTORE_1, RET, 1, L('he'),
      L('end'), RETURN,
      L('h'), POP, RET, 1,
    ], { handlers: [['hs', 'he', 'h', null]] }),
  );

  // A return address that outlived its activation with a type still on it: the subroutine has one ret and every
  // site agrees about the slot, so nothing but the address being stale can refuse these. Each counts in local 0
  // and stops, should it ever run.
  add(
    one('stale-address-copy-after-return', 'subroutine', 47, '()V', [
      ICONST_0, ISTORE_0, J(JSR, 's'), L('a'), ILOAD_0, J(IFNE, 'end'), IINC, 0, 1, RET, 2, L('end'), RETURN,
      L('s'), DUP, ASTORE_1, ASTORE_2, RET, 1,
    ]),
    one('stale-address-in-another-subroutine', 'subroutine', 49, '()V', [
      ICONST_0, ISTORE_0, J(JSR, 's'), ILOAD_0, J(IFNE, 'end'), IINC, 0, 1, J(JSR, 't'), L('end'), RETURN,
      L('s'), DUP, ASTORE_1, ASTORE_2, RET, 1,
      L('t'), POP, RET, 2,
    ]),
    one('stale-address-merged-with-null', 'subroutine', 45, '()V', [J(JSR, 's'), RETURN, L('s'), ASTORE_1, ICONST_0, J(IFEQ, 'x'), ACONST_NULL, ASTORE_1, L('x'), RET, 1]),
    one('stale-address-left-on-stack', 'subroutine', 47, '()V', [J(JSR, 's'), POP, RETURN, L('s'), DUP, ASTORE_1, RET, 1]),
    one('stale-address-stored-after-return', 'subroutine', 49, '()V', [J(JSR, 's'), ASTORE_2, RETURN, L('s'), DUP, ASTORE_1, RET, 1]),
    one('ret-without-jsr', 'subroutine', 47, '()V', [ACONST_NULL, ASTORE_0, RET, 0]),
  );
  // which subroutine a ret returns from, and from where a subroutine may be called
  {
    /** Counts a step in local 0 and leaves the method after twenty: no case here can run for ever. */
    const guard: Item[] = [IINC, 0, 1, ILOAD_0, BIPUSH, 20, J(IF_ICMPGE, 'bail')];
    add(
      one('subroutine-ret-two-levels-and-own', 'subroutine', 45, '()V', [J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, ICONST_0, J(IFNE, 'x'), J(JSR, 's2'), L('x'), RET, 0, L('s2'), ASTORE_1, RET, 0]),
      one('subroutine-called-from-two-levels', 'subroutine', 47, '()V', [J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), RET, 2, L('s'), ASTORE_1, RET, 1]),
      one('subroutine-mutual-recursion', 'subroutine', 49, '()V', [
        ICONST_0, ISTORE_0, J(JSR, 'a'), J(JSR, 's'), RETURN,
        L('a'), ASTORE_1, ...guard, ILOAD_0, ICONST_1, J(IF_ICMPNE, 'ax'), J(JSR, 's'), L('ax'), ...guard, RET, 1,
        L('s'), ASTORE_2, ...guard, ILOAD_0, ICONST_2, J(IF_ICMPNE, 'sx'), J(JSR, 'a'), L('sx'), ...guard, RET, 2,
        L('bail'), RETURN,
      ]),
      // a subroutine left by a goto to code that calls it again, as a `continue` in a finally block does
      one('subroutine-called-again-after-leaving', 'subroutine', 45, '()V', [
        ICONST_0, ISTORE_0, L('top'), J(JSR, 't'), J(GOTO, 'x'),
        L('t'), ASTORE_1, IINC, 0, 1, ILOAD_0, ICONST_1, J(IF_ICMPEQ, 'x'), RET, 1,
        L('x'), ILOAD_0, ICONST_3, J(IF_ICMPLT, 'top'), RETURN,
      ]),
      // code after a subroutine that is left by a goto, reached from outside it too, calls another subroutine
      one('subroutine-called-after-leaving-another', 'subroutine', 47, '()V', [
        ICONST_0, ISTORE_0, ILOAD_0, J(IFNE, 'out'), J(JSR, 'a'), J(GOTO, 'out'),
        L('a'), ASTORE_1, ILOAD_0, J(IFEQ, 'out'), RET, 1,
        L('out'), J(JSR, 's'), RETURN, L('s'), ASTORE_2, RET, 2,
      ]),
      // the outer subroutine's address stays on the stack while the inner one runs
      one('subroutine-address-on-stack-across-inner', 'subroutine', 49, '()V', [J(JSR, 's1'), RETURN, L('s1'), J(JSR, 's2'), ASTORE_0, RET, 0, L('s2'), ASTORE_1, RET, 1]),
      one('subroutine-ret-wide', 'subroutine', 45, '()V', [J(JSR, 's'), RETURN, L('s'), WIDE, ASTORE, 1, 0x2c, WIDE, RET, 1, 0x2c], { maxLocals: 0x12d }),
      // a local the subroutine only reads: two classes at its two calls, used as its own class after the first
      one('subroutine-local-read-two-classes', 'subroutine', 47, '()V', [
        ICONST_1, INVOKESTATIC, integerOf, ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, C(['method', 'java/lang/Integer', 'intValue', '()I']), POP,
        LCONST_1, INVOKESTATIC, longOf, ASTORE_2, J(JSR, 's'), RETURN,
        L('s'), ASTORE_1, ALOAD_2, INVOKEVIRTUAL, C(['method', 'java/lang/Number', 'intValue', '()I']), POP, RET, 1,
      ]),
      // an object not yet initialised, kept across a subroutine in a local and on the stack
      one('new-across-subroutine-in-local', 'subroutine', 49, '()V', [NEW, C(['class', OBJ]), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1]),
      one('new-across-subroutine-on-stack', 'subroutine', 45, '()V', [NEW, C(['class', OBJ]), J(JSR, 's'), INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1]),
      one('new-initialised-by-subroutine', 'subroutine', 47, '()I', [NEW, C(['class', OBJ]), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, hashCode, IRETURN, L('s'), ASTORE_1, ALOAD_2, INVOKESPECIAL, objInit, RET, 1]),
      one('new-initialised-twice-around-subroutine', 'subroutine', 49, '()V', [
        NEW, C(['class', OBJ]), DUP, ASTORE_2, ASTORE_3, J(JSR, 's'), ALOAD_3, INVOKESPECIAL, objInit, RETURN,
        L('s'), ASTORE_1, ALOAD_2, INVOKESPECIAL, objInit, ACONST_NULL, ASTORE_3, RET, 1,
      ]),
      initCase('constructor-super-inside-subroutine', 45, [J(JSR, 's'), RETURN, L('s'), ASTORE_1, ALOAD_0, INVOKESPECIAL, objInit, RET, 1], {}, 2),
      initCase('constructor-super-after-subroutine', 47, [J(JSR, 's'), ALOAD_0, INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1], {}, 2),
      one('new-on-stack-into-subroutine-without-ret', 'subroutine', 47, '()V', [NEW, C(['class', OBJ]), J(JSR, 's'), RETURN, L('s'), ASTORE_1, INVOKESPECIAL, objInit, RETURN]),
      one('new-in-local-read-by-subroutine', 'subroutine', 49, '()V', [NEW, C(['class', OBJ]), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, ALOAD_2, POP, RET, 1]),
      initCase('this-on-stack-across-subroutine', 45, [ALOAD_0, J(JSR, 's'), INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1], {}, 2),
      // subroutines called from inside another: twice from the same one, and one that never returns from two levels
      one('subroutine-called-twice-inside-another', 'subroutine', 47, '()V', [J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), J(JSR, 's'), RET, 2, L('s'), ASTORE_1, RET, 1]),
      one('subroutine-without-ret-called-from-two-levels', 'subroutine', 49, '()V', [
        ICONST_0, ISTORE_0, ILOAD_0, J(IFNE, 'direct'), J(JSR, 't'), RETURN, L('direct'), J(JSR, 's'), RETURN,
        L('t'), ASTORE_2, ILOAD_0, J(IFEQ, 'ts'), RET, 2, L('ts'), J(JSR, 's'), RETURN,
        L('s'), ASTORE_1, RETURN,
      ]),
      // the operand stack where a subroutine's two calls meet
      one('subroutine-sites-different-depths', 'subroutine', 49, '()V', [J(JSR, 's'), ICONST_0, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, RET, 1]),
      one('subroutine-sites-different-stack-types', 'subroutine', 45, '()V', [ICONST_0, J(JSR, 's'), POP, ACONST_NULL, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, RET, 1]),
      one('subroutine-sites-stack-classes-merge', 'subroutine', 47, '()I', [
        ICONST_1, INVOKESTATIC, integerOf, J(JSR, 's'), POP, LCONST_1, INVOKESTATIC, longOf, J(JSR, 's'), INVOKEVIRTUAL, C(['method', 'java/lang/Number', 'intValue', '()I']), IRETURN,
        L('s'), ASTORE_1, RET, 1,
      ]),
    );
  }
  // subroutines again, each shape wrapped so that it is verified and never run: a branch always taken skips it
  {
    const never = (body: readonly Item[]): Item[] => [ICONST_1, J(IFNE, 'never'), ...body, L('never'), RETURN];
    const sub = (id: string, body: readonly Item[], more: Extras = {}): void => add(one(id, 'subroutine', [45, 47, 49][list.length % 3]!, '()V', never(body), more));
    const A = (n: number): number => ASTORE_0 + n;
    const AL = (n: number): number => ALOAD_0 + n;
    const IS = (n: number): number => ISTORE_0 + n;
    const IL = (n: number): number => ILOAD_0 + n;
    const NOP = 0x00;
    const str: Item[] = [LDC_W, C(['string', 's'])];
    const len: Item[] = [INVOKEVIRTUAL, C(['method', STR, 'length', '()I']), POP];
    const hash: Item[] = [INVOKEVIRTUAL, hashCode, POP];
    const init: Item[] = [INVOKESPECIAL, objInit];
    const NEWO: Item[] = [NEW, C(['class', OBJ])];

    // two return addresses where paths meet: on the stack they must be of one subroutine
    sub('address-two-subroutines-meet-on-stack', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's1'), L('b'), J(JSR, 's2'), L('s1'), J(GOTO, 'x'), L('s2'), J(GOTO, 'x'), L('x'), POP, RETURN]);
    sub('address-two-subroutines-meet-in-local', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's1'), L('b'), J(JSR, 's2'), L('s1'), A(1), J(GOTO, 'x'), L('s2'), A(1), J(GOTO, 'x'), L('x'), RETURN]);
    sub('address-two-meet-in-local-then-overwritten', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's1'), L('b'), J(JSR, 's2'), L('s1'), A(1), J(GOTO, 'x'), L('s2'), A(1), J(GOTO, 'x'), L('x'), ACONST_NULL, A(1), RETURN]);
    sub('address-two-activations-meet-on-stack', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's'), L('b'), J(JSR, 's'), L('s'), POP, RETURN]);
    sub('address-meets-inner-subroutines-on-stack', [J(JSR, 's'), RETURN, L('s'), DUP, A(1), ICONST_0, J(IFEQ, 'x'), POP, J(JSR, 't'), L('x'), POP, RET, 1, L('t'), J(GOTO, 'x')]);
    sub('address-after-return-meets-another-on-stack', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's'), J(GOTO, 'x'), L('b'), J(JSR, 't'), L('x'), POP, RETURN, L('s'), DUP, A(1), RET, 1, L('t'), J(GOTO, 'x')]);
    sub('address-loop-to-entry-with-another', [J(JSR, 's'), RETURN, L('s'), A(0), J(JSR, 't'), RETURN, L('t'), J(GOTO, 's')]);
    sub('address-after-return-meets-own-on-stack', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's'), J(GOTO, 'x'), L('b'), J(JSR, 's'), L('x'), POP, RETURN, L('s'), DUP, A(1), ICONST_0, J(IFEQ, 'x'), RET, 1]);
    sub('address-swapped-ret-outer-then-inner', [J(JSR, 's'), L('x'), RET, 2, L('s'), J(JSR, 't'), RETURN, L('t'), SWAP, A(1), A(2), RET, 1]);
    sub('address-swapped-ret-outer', [J(JSR, 's'), RETURN, L('s'), J(JSR, 't'), RETURN, L('t'), SWAP, A(1), A(2), RET, 1]);
    sub('address-in-two-locals-two-rets', [J(JSR, 's'), J(JSR, 's'), RETURN, L('s'), DUP, A(1), A(2), ICONST_0, J(IFEQ, 'k'), RET, 1, L('k'), RET, 2]);
    sub('ret-shared-by-two-subroutines', [J(JSR, 's1'), J(JSR, 's2'), RETURN, L('s1'), A(1), J(GOTO, 'r'), L('s2'), A(1), J(GOTO, 'r'), L('r'), RET, 1]);
    sub('subroutine-entered-by-branch-too', [ICONST_0, J(IFEQ, 'j'), ACONST_NULL, A(1), J(GOTO, 'mid'), L('j'), J(JSR, 's'), RETURN, L('s'), A(1), L('mid'), RET, 1]);
    sub('subroutine-fallen-into-rets', [J(JSR, 's'), L('s'), A(1), RET, 1]);
    sub('subroutine-fallen-into-pops', [J(JSR, 's'), L('s'), POP, RETURN]);
    sub('address-returned', [J(JSR, 's'), RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'r'), RETURN, L('r'), RET, 1]);
    sub('address-compared-with-null', [J(JSR, 's'), RETURN, L('s'), J(IFNULL, 'k'), L('k'), RETURN]);
    sub('address-copy-kept-while-inner-returns', [J(JSR, 's'), RETURN, L('s'), DUP, A(1), A(2), J(JSR, 't'), RET, 1, L('t'), A(3), RET, 3]);
    sub('address-copy-inner-may-leave', [J(JSR, 's'), RETURN, L('s'), DUP, A(1), A(2), J(JSR, 't'), L('after'), RET, 2, L('t'), A(3), ICONST_0, J(IFEQ, 'k'), RET, 3, L('k'), RETURN]);
    sub('ret-two-levels-then-outer-address', [J(JSR, 's1'), L('x'), RET, 1, L('s1'), A(1), J(JSR, 's2'), RETURN, L('s2'), A(2), RET, 1]);
    sub('ret-two-levels-then-inner-address', [J(JSR, 's1'), L('x'), RET, 2, L('s1'), A(1), J(JSR, 's2'), RETURN, L('s2'), A(2), RET, 1]);
    sub('ret-two-levels-local-touched-by-inner', [...str, A(0), J(JSR, 's1'), AL(0), ...len, RETURN, L('s1'), A(1), J(JSR, 's2'), RETURN, L('s2'), A(2), ICONST_0, IS(0), RET, 1]);

    // what counts as touched
    sub('touched-on-one-path', [...str, A(0), J(JSR, 's'), AL(0), ...len, RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'k'), ICONST_0, IS(0), L('k'), RET, 1]);
    sub('untouched-two-types-two-calls', [...str, A(0), J(JSR, 's'), AL(0), ...len, ICONST_0, IS(0), J(JSR, 's'), IL(0), POP, RETURN, L('s'), A(1), RET, 1]);
    sub('touched-by-inner-subroutine', [...str, A(0), J(JSR, 's'), AL(0), ...len, RETURN, L('s'), A(1), J(JSR, 't'), RET, 1, L('t'), A(2), ICONST_0, IS(0), RET, 2]);
    sub('touched-in-handler', [...str, A(0), J(JSR, 's'), AL(0), ...len, RETURN, L('s'), A(1), L('a'), ...throwing, L('e'), J(GOTO, 'r'), L('h'), POP, ICONST_0, IS(0), L('r'), RET, 1], { handlers: [['a', 'e', 'h', null]] });
    sub('touched-in-range-ret-from-handler', [...str, A(0), J(JSR, 's'), AL(0), ...len, RETURN, L('s'), A(1), L('a'), ICONST_0, IS(0), ...throwing, L('e'), RETURN, L('h'), POP, RET, 1], { handlers: [['a', 'e', 'h', null]] });
    sub('touched-last-in-range-ret-from-handler', [...str, A(0), J(JSR, 's'), AL(0), ...len, RETURN, L('s'), A(1), L('a'), ...throwing, ICONST_0, IS(0), L('e'), RETURN, L('h'), POP, RET, 1], { handlers: [['a', 'e', 'h', null]] });
    sub('touched-by-inner-left-by-goto', [...str, A(0), J(JSR, 't'), AL(0), ...len, RETURN, L('t'), A(2), J(JSR, 's'), L('cont'), RET, 2, L('s'), A(1), ICONST_0, IS(0), J(GOTO, 'cont')]);
    sub('untouched-inner-left-by-goto', [...str, A(0), J(JSR, 't'), AL(0), ...len, RETURN, L('t'), A(2), J(JSR, 's'), L('cont'), RET, 2, L('s'), A(1), J(GOTO, 'cont')]);
    sub('touched-in-inner-handler-to-outer-ret', [...str, A(0), J(JSR, 't'), AL(0), ...len, RETURN, L('t'), A(2), J(JSR, 's'), L('r'), RET, 2, L('s'), A(1), L('a'), ICONST_0, IS(0), ...throwing, L('e'), RETURN, L('h'), POP, J(GOTO, 'r')], { handlers: [['a', 'e', 'h', null]] });
    sub('untouched-inner-handler-to-outer-ret', [...str, A(0), J(JSR, 't'), AL(0), ...len, RETURN, L('t'), A(2), J(JSR, 's'), L('r'), RET, 2, L('s'), A(1), L('a'), ...throwing, L('e'), RETURN, L('h'), POP, J(GOTO, 'r')], { handlers: [['a', 'e', 'h', null]] });
    sub('read-only-two-types', [...str, A(0), J(JSR, 's'), AL(0), ...len, ACONST_NULL, A(0), J(JSR, 's'), RETURN, L('s'), A(1), AL(0), POP, RET, 1]);
    sub('touched-by-iinc-on-one-path', [ICONST_0, IS(0), J(JSR, 's'), ...str, A(0), J(JSR, 's'), RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'k'), IINC, 0, 1, L('k'), RET, 1]);
    sub('long-second-half-under-address', [LCONST_1, LSTORE_0, J(JSR, 's'), LLOAD_0, POP2, RETURN, L('s'), A(1), RET, 1]);
    sub('long-first-half-under-address', [LCONST_1, LSTORE_1, J(JSR, 's'), LLOAD_1, POP2, RETURN, L('s'), A(1), RET, 1]);
    sub('long-untouched', [LCONST_1, LSTORE_0 + 2, J(JSR, 's'), LLOAD_0 + 2, POP2, RETURN, L('s'), A(1), RET, 1]);
    sub('address-under-long', [J(JSR, 's'), RETURN, L('s'), A(1), LCONST_1, LSTORE_0, L('r'), RET, 1]);

    // objects not yet initialised around a subroutine
    sub('new-twice-through-untouched-copy', [...NEWO, DUP, A(2), A(3), J(JSR, 's'), AL(3), ...init, RETURN, L('s'), A(1), AL(2), ...init, RET, 1]);
    sub('new-used-through-untouched-copy', [...NEWO, DUP, A(2), A(3), J(JSR, 's'), AL(3), ...hash, RETURN, L('s'), A(1), AL(2), ...init, RET, 1]);
    sub('new-read-by-subroutine-leaving-path', [...NEWO, A(2), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'r'), AL(2), POP, RETURN, L('r'), RET, 1]);
    sub('new-written-by-subroutine-leaving-path', [...NEWO, A(2), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'r'), ICONST_0, IS(2), RETURN, L('r'), RET, 1]);
    sub('new-read-after-ret-branch', [...NEWO, A(2), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'r'), J(GOTO, 'q'), L('r'), RET, 1, L('q'), AL(2), POP, RETURN]);
    {
      const loop = (inSub: readonly Item[], make: readonly Item[] = NEWO, use: readonly Item[] = [AL(2), ...init]): Item[] => [
        ICONST_0, IS(0), L('n'), ...make, A(2), IL(0), J(IFNE, 'fin'), J(JSR, 's'), L('fin'), ...use, RETURN,
        L('s'), A(1), IINC, 0, 1, ICONST_0, J(IFEQ, 'r'), ...inSub, J(GOTO, 'n'), L('r'), RET, 1,
      ];
      sub('new-site-looped-from-subroutine-copied', loop([AL(2), A(3)]));
      sub('new-site-looped-from-subroutine-read', loop([AL(2), POP]));
      sub('new-site-looped-from-subroutine', loop([]));
      sub('string-site-looped-from-subroutine-copied', loop([AL(2), A(3)], str, [AL(2), ...len]));
    }
    sub('new-on-stack-at-jsr-popped', [...NEWO, J(JSR, 's'), POP, RETURN, L('s'), A(1), RET, 1]);
    // the slot such an object leaves is unusable: it covers whatever meets it later, and no stack that holds one
    // may change, at any instruction
    sub('unusable-slot-then-null', [...NEWO, J(JSR, 's'), POP, ACONST_NULL, J(JSR, 's'), POP, RETURN, L('s'), A(1), RET, 1]);
    sub('unusable-slot-then-int', [...NEWO, J(JSR, 's'), POP, ICONST_0, J(JSR, 's'), POP, RETURN, L('s'), A(1), RET, 1]);
    sub('unusable-slot-then-another', [...NEWO, J(JSR, 's'), POP, ...NEWO, J(JSR, 's'), POP, RETURN, L('s'), A(1), RET, 1]);
    sub('null-then-unusable-slot', [ACONST_NULL, J(JSR, 's'), POP, ...NEWO, J(JSR, 's'), POP, RETURN, L('s'), A(1), RET, 1]);
    sub('unusable-slot-over-one-that-widens', [ACONST_NULL, ...NEWO, J(JSR, 's'), POP, POP, ...str, ...NEWO, J(JSR, 's'), POP, POP, RETURN, L('s'), A(1), RET, 1]);
    sub('unusable-slot-over-one-that-widens-no-ret', [ICONST_0, J(IFEQ, 'k'), ACONST_NULL, ...NEWO, J(JSR, 's'), L('k'), ...str, ...NEWO, J(JSR, 's'), L('s'), POP, POP, POP, RETURN]);
    sub('unusable-slot-local-widens-no-ret', [ICONST_0, J(IFEQ, 'k'), ACONST_NULL, A(2), ...NEWO, J(JSR, 's'), L('k'), ...str, A(2), ...NEWO, J(JSR, 's'), L('s'), POP, POP, RETURN]);
    sub('unusable-slot-under-load-that-widens', [ACONST_NULL, A(2), L('h'), ...NEWO, J(JSR, 's'), POP, ...str, A(2), J(GOTO, 'h'), L('s'), A(1), AL(2), POP, RET, 1]);
    sub('unusable-slot-untouched-local-widens', [ACONST_NULL, A(2), L('h'), ...NEWO, J(JSR, 's'), POP, ...str, A(2), J(GOTO, 'h'), L('s'), A(1), RET, 1]);
    sub('unusable-slot-made-after-load-that-widens', [ACONST_NULL, A(2), J(JSR, 's'), POP, ...str, A(2), J(JSR, 's'), POP, RETURN, L('s'), A(1), AL(2), POP, ...NEWO, RET, 1]);
    // under an unusable slot a slot may still take what its first type covers: an interface type covers any object
    {
      const iface = (name: string): Item[] => [ACONST_NULL, CHECKCAST, C(['class', name])];
      const again = (first: readonly Item[], next: readonly Item[]): Item[] => [...first, L('h'), ...NEWO, J(JSR, 's'), L('s'), POP, POP, POP, ...next, J(GOTO, 'h')];
      sub('unusable-slot-over-interface-then-string', again(iface('java/lang/Runnable'), str));
      sub('unusable-slot-over-interface-then-interface', again(iface('java/lang/Runnable'), iface('java/lang/CharSequence')));
      sub('unusable-slot-over-string-then-interface', again(str, iface('java/lang/Runnable')));
      sub('unusable-slot-over-object-then-string', again(iface(OBJ), str));
      sub('unusable-slot-over-string-then-null', again(str, [ACONST_NULL]));
    }
    sub('unusable-slot-handler-widens-under', [ACONST_NULL, L('h'), ...NEWO, J(JSR, 's'), RETURN, L('s'), A(1), L('a'), NOP, L('b'), RET, 1], { handlers: [['a', 'b', 'h', null]] });
    sub('unusable-slot-meets-null-after-return', [ICONST_0, J(IFEQ, 'k'), ...str, ...NEWO, J(JSR, 's'), L('c'), POP, POP, RETURN, L('k'), ...str, ACONST_NULL, J(GOTO, 'c'), L('s'), A(1), RET, 1]);
    sub('unusable-slots-meet-after-returns', [ICONST_0, J(IFEQ, 'k'), J(JSR, 's'), L('c'), POP, RETURN, L('k'), J(JSR, 's'), J(GOTO, 'c'), L('s'), A(1), ...NEWO, RET, 1]);
    sub('without-subroutine-two-objects-not-initialised-meet', [ICONST_0, J(IFEQ, 'k'), ...NEWO, J(GOTO, 'c'), L('k'), ...NEWO, L('c'), POP, RETURN]);

    // what a handler is given by the instruction it covers: the frame before it, and after a jsr or a constructor
    // call also the frame in which the objects that instruction hides or initialises are unusable
    {
      const H: Extras = { handlers: [['t0', 't1', 'h', null]] };
      const S1: Item[] = [L('s'), A(1), RET, 1];
      const plain = (id: string, family: CaseFamily, body: readonly Item[], more: Extras = H): void => add(one(id, family, [45, 47, 49][list.length % 3]!, '()V', never(body), more));
      sub('handler-over-jsr-initialises-hidden-local', [...NEWO, A(2), L('t0'), J(JSR, 's'), L('t1'), AL(2), ...init, RETURN, ...S1, L('h'), POP, AL(2), ...init, RETURN], H);
      sub('handler-over-jsr-initialises-other-hidden-local', [...NEWO, A(2), ...NEWO, A(3), L('t0'), J(JSR, 's'), L('t1'), RETURN, ...S1, L('h'), POP, AL(3), ...init, RETURN], H);
      sub('handler-over-jsr-initialises-copy-of-hidden-stack-slot', [...NEWO, DUP, A(2), L('t0'), J(JSR, 's'), L('t1'), POP, RETURN, ...S1, L('h'), POP, AL(2), ...init, RETURN], H);
      sub('handler-over-jsr-and-subroutine-initialises-hidden-local', [...NEWO, A(2), L('t0'), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), ACONST_NULL, ATHROW, L('t1'), L('h'), POP, AL(2), ...init, RETURN], H);
      sub('handler-over-jsr-ignores-hidden-local', [...NEWO, A(2), L('t0'), J(JSR, 's'), L('t1'), AL(2), ...init, RETURN, ...S1, L('h'), POP, RETURN], H);
      sub('handler-over-jsr-no-object-to-hide', [ACONST_NULL, A(2), L('t0'), J(JSR, 's'), L('t1'), AL(2), POP, RETURN, ...S1, L('h'), POP, AL(2), POP, RETURN], H);
      sub('handler-over-ret', [J(JSR, 's'), RETURN, L('s'), A(1), L('t0'), RET, 1, L('t1'), L('h'), POP, RETURN], H);
      plain('handler-over-nop-initialises-local', 'handler', [...NEWO, A(2), L('t0'), NOP, L('t1'), AL(2), ...init, RETURN, L('h'), POP, AL(2), ...init, RETURN]);
      plain('handler-over-goto-initialises-local', 'handler', [...NEWO, A(2), L('t0'), J(GOTO, 'c'), L('t1'), L('c'), AL(2), ...init, RETURN, L('h'), POP, AL(2), ...init, RETURN]);
      plain('handler-over-new-initialises-older-object', 'handler', [...NEWO, A(3), L('t0'), ...NEWO, L('t1'), POP, AL(3), ...init, RETURN, L('h'), POP, AL(3), ...init, RETURN]);
      // a constructor call that throws leaves its object neither initialised nor usable
      plain('handler-over-constructor-call-initialises-again', 'handler', [...NEWO, A(2), L('t0'), AL(2), ...init, L('t1'), RETURN, L('h'), POP, AL(2), ...init, RETURN]);
      plain('handler-over-constructor-call-and-next-initialises-again', 'handler', [...NEWO, A(2), L('t0'), AL(2), ...init, NOP, L('t1'), RETURN, L('h'), POP, AL(2), ...init, RETURN]);
      plain('handler-over-constructor-call-only-initialises-copy', 'handler', [...NEWO, DUP, A(2), L('t0'), ...init, L('t1'), RETURN, L('h'), POP, AL(2), ...init, RETURN]);
      plain('handler-over-constructor-call-loads-object', 'handler', [...NEWO, A(2), L('t0'), AL(2), ...init, L('t1'), RETURN, L('h'), POP, AL(2), POP, RETURN]);
      plain('handler-over-constructor-call-uses-object', 'handler', [...NEWO, A(2), L('t0'), AL(2), ...init, NOP, L('t1'), RETURN, L('h'), POP, AL(2), ...hash, RETURN]);
      plain('handler-over-constructor-call-ignores-object', 'handler', [...NEWO, A(2), L('t0'), AL(2), ...init, L('t1'), RETURN, L('h'), POP, RETURN]);
      plain('handler-over-constructor-call-initialises-other-object', 'handler', [...NEWO, A(2), ...NEWO, A(3), L('t0'), AL(2), ...init, L('t1'), RETURN, L('h'), POP, AL(3), ...init, RETURN]);
      plain('handler-over-load-before-constructor-call', 'handler', [...NEWO, A(2), L('t0'), AL(2), L('t1'), ...init, RETURN, L('h'), POP, AL(2), ...init, RETURN]);
      plain('handler-over-call-on-initialised-object', 'handler', [...NEWO, A(3), ACONST_NULL, A(2), L('t0'), AL(2), ...hash, L('t1'), AL(3), ...init, RETURN, L('h'), POP, AL(3), ...init, RETURN]);
      // a store as the last instruction covered: the handler has the frame before it only
      plain('handler-over-store-uses-old-type', 'handler', [ICONST_0, IS(2), L('t0'), ACONST_NULL, A(2), L('t1'), RETURN, L('h'), POP, IL(2), POP, RETURN]);
      plain('handler-over-store-uses-new-type', 'handler', [ICONST_0, IS(2), L('t0'), ACONST_NULL, A(2), L('t1'), RETURN, L('h'), POP, AL(2), POP, RETURN]);
      plain('handler-over-wide-store-uses-old-type', 'handler', [ICONST_0, IS(2), L('t0'), ACONST_NULL, WIDE, 0x3a, 0, 2, L('t1'), RETURN, L('h'), POP, IL(2), POP, RETURN]);
      plain('handler-over-long-store-uses-old-second-half', 'handler', [ICONST_0, IS(3), L('t0'), 0x09, 0x41, L('t1'), RETURN, L('h'), POP, IL(3), POP, RETURN]);
      plain('handler-over-iinc-uses-int', 'handler', [ICONST_0, IS(2), L('t0'), IINC, 2, 1, L('t1'), RETURN, L('h'), POP, IL(2), POP, RETURN]);
      // the same for this in a constructor: the handler may throw, and may neither return nor touch this
      const KH = (id: string, code: readonly Item[], locals = 2): void => {
        const c = initCase(id, [45, 47, 49][list.length % 3]!, code, {}, locals);
        add({ ...c, methods: c.methods.map((m) => (m.name === '<init>' ? { ...m, handlers: [['t0', 't1', 'h', null]] } : m)) });
      };
      KH('constructor-handler-over-super-supers-again', [L('t0'), AL(0), ...init, L('t1'), RETURN, L('h'), POP, AL(0), ...init, RETURN]);
      KH('constructor-handler-over-super-returns', [L('t0'), AL(0), ...init, L('t1'), RETURN, L('h'), POP, RETURN]);
      KH('constructor-handler-over-super-throws', [L('t0'), AL(0), ...init, L('t1'), RETURN, L('h'), ATHROW]);
      KH('constructor-handler-over-super-and-next-returns', [L('t0'), AL(0), ...init, NOP, L('t1'), RETURN, L('h'), POP, RETURN]);
      KH('constructor-handler-over-super-and-next-throws', [L('t0'), AL(0), ...init, NOP, L('t1'), RETURN, L('h'), ATHROW]);
      KH('constructor-handler-after-super-returns', [AL(0), ...init, L('t0'), NOP, L('t1'), RETURN, L('h'), POP, RETURN]);
      KH('constructor-handler-after-super-uses-this', [AL(0), ...init, L('t0'), NOP, L('t1'), RETURN, L('h'), POP, AL(0), ...hash, RETURN]);
      KH('constructor-handler-over-super-loads-this', [L('t0'), AL(0), ...init, L('t1'), RETURN, L('h'), POP, AL(0), POP, ACONST_NULL, ATHROW]);
      KH('constructor-handler-over-super-uses-this', [L('t0'), AL(0), ...init, L('t1'), RETURN, L('h'), POP, AL(0), ...hash, ACONST_NULL, ATHROW]);
      KH('constructor-handler-before-super-supers', [L('t0'), NOP, L('t1'), AL(0), ...init, RETURN, L('h'), POP, AL(0), ...init, RETURN]);
      KH('constructor-handler-over-super-supers-copy', [AL(0), A(1), L('t0'), AL(0), ...init, L('t1'), RETURN, L('h'), POP, AL(1), ...init, RETURN]);
      KH('constructor-handler-over-other-constructor-call-supers', [L('t0'), ...NEWO, ...init, L('t1'), AL(0), ...init, RETURN, L('h'), POP, AL(0), ...init, RETURN]);
      KH('constructor-handler-over-jsr-supers', [L('t0'), J(JSR, 's'), L('t1'), AL(0), ...init, RETURN, ...S1, L('h'), POP, AL(0), ...init, RETURN]);
      // the constructor call inside a subroutine throws into a handler that returns from it: the caller may not call it again
      KH('constructor-call-throws-into-handler-that-rets-then-called-again', [AL(0), J(JSR, 's'), AL(0), ...init, RETURN, L('s'), A(1), L('t0'), ...init, ACONST_NULL, ATHROW, L('t1'), L('h'), POP, RET, 1]);
      KH('constructor-call-throws-into-handler-that-rets-then-return', [AL(0), J(JSR, 's'), RETURN, L('s'), A(1), L('t0'), ...init, ACONST_NULL, ATHROW, L('t1'), L('h'), POP, RET, 1]);
    }

    // an array where an interface is expected: an array of references is no interface but Cloneable and Serializable
    {
      const RUNNABLE = 'java/lang/Runnable';
      const run: Item[] = [INVOKEINTERFACE, C(['imethod', RUNNABLE, 'run', '()V']), 1, 0];
      const arr = (c: string): Item[] => [ICONST_0, ANEWARRAY, C(['class', c])];
      const ints: Item[] = [ICONST_0, NEWARRAY, T_INT];
      const cast = (c: string): Item[] => [ACONST_NULL, CHECKCAST, C(['class', c])];
      const t = (id: string, body: readonly Item[], more: Extras = {}): void => add(one(id, 'types', [45, 47, 49][list.length % 3]!, '()V', never(body), more));
      const returned = (id: string, desc: string, value: readonly Item[]): void => add(one(id, 'types', [45, 47, 49][list.length % 3]!, desc, [ICONST_1, J(IFNE, 'never'), ...value, ARETURN, L('never'), ACONST_NULL, ARETURN]));
      const enumeration: Item[] = [INVOKESTATIC, C(['method', 'java/util/Collections', 'enumeration', '(Ljava/util/Collection;)Ljava/util/Enumeration;']), POP];
      t('interface-call-on-array-of-interface', [...arr(RUNNABLE), ...run, RETURN]);
      t('interface-call-on-array-of-objects', [...arr(OBJ), ACONST_NULL, INVOKEINTERFACE, C(['imethod', 'java/lang/Comparable', 'compareTo', '(Ljava/lang/Object;)I']), 2, 0, POP, RETURN]);
      t('interface-call-on-array-of-arrays', [ICONST_0, ANEWARRAY, C(['class', '[I']), ...run, RETURN]);
      t('interface-call-on-element-of-array-of-arrays', [...arr('[Ljava/lang/Object;'), ICONST_0, AALOAD, ...run, RETURN]);
      t('interface-call-on-element-of-array-of-int-arrays', [...arr('[I'), ICONST_0, AALOAD, ...run, RETURN]);
      t('interface-call-on-int-array', [...ints, ...run, RETURN]);
      t('interface-call-on-string', [...str, ...run, RETURN]);
      t('interface-call-on-object', [...cast(OBJ), ...run, RETURN]);
      t('interface-call-on-element-of-array-of-interface', [...arr(RUNNABLE), ICONST_0, AALOAD, ...run, RETURN]);
      t('interface-call-on-interface-or-array', [ICONST_0, J(IFEQ, 'k'), ...cast(RUNNABLE), J(GOTO, 'c'), L('k'), ...arr(OBJ), L('c'), ...run, RETURN]);
      t('interface-call-on-two-arrays-met', [ICONST_0, J(IFEQ, 'k'), ...arr(OBJ), J(GOTO, 'c'), L('k'), ...ints, L('c'), ...run, RETURN]);
      t('interface-call-on-array-cloneable-named', [...arr(OBJ), INVOKEINTERFACE, C(['imethod', 'java/lang/Cloneable', 'run', '()V']), 1, 0, RETURN]);
      t('interface-call-naming-class-on-string', [...str, INVOKEINTERFACE, C(['imethod', 'java/lang/Thread', 'run', '()V']), 1, 0, RETURN]);
      t('interface-call-naming-class-on-array', [...arr(OBJ), INVOKEINTERFACE, C(['imethod', 'java/lang/Thread', 'run', '()V']), 1, 0, RETURN]);
      t('interface-argument-array-of-objects', [...arr(OBJ), ...enumeration, RETURN]);
      t('interface-argument-array-of-arrays', [...arr('[I'), ...enumeration, RETURN]);
      t('interface-argument-int-array', [...ints, ...enumeration, RETURN]);
      t('interface-argument-string', [...str, ...enumeration, RETURN]);
      {
        const id = 'interface-field-array-of-objects';
        t(id, [...arr(OBJ), PUTSTATIC, C(['field', self(id), 'r', 'Ljava/lang/Runnable;']), RETURN], { staticFields: [['r', 'Ljava/lang/Runnable;']] });
        const id2 = 'interface-field-int-array';
        t(id2, [...ints, PUTSTATIC, C(['field', self(id2), 'r', 'Ljava/lang/Runnable;']), RETURN], { staticFields: [['r', 'Ljava/lang/Runnable;']] });
        const id3 = 'cloneable-field-array-of-objects';
        t(id3, [...arr(OBJ), PUTSTATIC, C(['field', self(id3), 'r', 'Ljava/lang/Cloneable;']), RETURN], { staticFields: [['r', 'Ljava/lang/Cloneable;']] });
      }
      returned('interface-return-array-of-objects', '()Ljava/lang/Runnable;', arr(OBJ));
      returned('interface-return-int-array', '()Ljava/lang/Runnable;', ints);
      returned('interface-return-string', '()Ljava/lang/Runnable;', str);
      returned('cloneable-return-array-of-objects', '()Ljava/lang/Cloneable;', arr(OBJ));
      returned('serializable-return-array-of-objects', '()Ljava/io/Serializable;', arr(OBJ));
      returned('serializable-return-int-array', '()Ljava/io/Serializable;', ints);
      returned('interface-array-return-array-of-strings', '()[Ljava/lang/Runnable;', arr(STR));
      returned('interface-array-return-array-of-arrays', '()[Ljava/lang/Runnable;', arr('[Ljava/lang/Object;'));
      returned('interface-array-return-array-of-int-arrays', '()[Ljava/lang/Runnable;', arr('[I'));
      returned('cloneable-array-return-array-of-int-arrays', '()[Ljava/lang/Cloneable;', arr('[I'));
      returned('serializable-array-return-array-of-arrays', '()[Ljava/io/Serializable;', arr('[Ljava/lang/Object;'));
      t('interface-cast-of-array', [...arr(OBJ), CHECKCAST, C(['class', RUNNABLE]), POP, RETURN]);
      t('interface-array-store-of-array', [...arr(RUNNABLE), ICONST_0, ...arr(OBJ), AASTORE, RETURN]);
      // under an unusable slot an interface type covers an object and an array of ints, and no array of references
      const again = (first: readonly Item[], next: readonly Item[]): Item[] => [...first, L('h'), ...NEWO, J(JSR, 's'), L('s'), POP, POP, POP, ...next, J(GOTO, 'h')];
      sub('unusable-slot-over-interface-then-array-of-objects', again(cast(RUNNABLE), arr(OBJ)));
      const meet = (first: readonly Item[], next: readonly Item[]): Item[] => [ICONST_0, J(IFEQ, 'k'), ...first, ...NEWO, J(JSR, 's'), L('k'), ...next, ...NEWO, J(JSR, 's'), L('s'), POP, POP, POP, RETURN];
      sub('unusable-slot-over-interface-meets-array-of-objects', meet(cast(RUNNABLE), arr(OBJ)));
      sub('unusable-slot-over-interface-meets-int-array', meet(cast(RUNNABLE), ints));
      sub('unusable-slot-over-interface-meets-string', meet(cast(RUNNABLE), str));
      sub('unusable-slot-over-array-of-objects-meets-interface', meet(arr(OBJ), cast(RUNNABLE)));
      sub('unusable-slot-over-interface-array-meets-array-of-arrays', meet(arr(RUNNABLE), arr('[Ljava/lang/Object;')));
      sub('unusable-slot-over-interface-array-meets-array-of-strings', meet(arr(RUNNABLE), arr(STR)));
      sub('unusable-slot-over-interface-then-int-array', again(cast(RUNNABLE), ints));
      sub('unusable-slot-over-cloneable-then-array-of-objects', again(cast('java/lang/Cloneable'), arr(OBJ)));
    }

    sub('new-on-stack-at-jsr-no-ret-popped', [...NEWO, J(JSR, 's'), L('s'), POP, POP, RETURN]);
    sub('new-on-stack-at-jsr-no-ret-initialised', [...NEWO, J(JSR, 's'), L('s'), POP, ...init, RETURN]);
    sub('new-on-stack-at-ret-popped', [J(JSR, 's'), POP, RETURN, L('s'), A(1), ...NEWO, RET, 1]);
    sub('new-on-stack-at-ret-initialised', [J(JSR, 's'), ...init, RETURN, L('s'), A(1), ...NEWO, RET, 1]);
    sub('new-in-local-by-subroutine-initialised-after', [J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), ...NEWO, A(2), RET, 1]);
    sub('new-in-local-by-subroutine-unused', [J(JSR, 's'), RETURN, L('s'), A(1), ...NEWO, A(2), RET, 1]);
    sub('new-untouched-at-one-call-initialised-at-next', [...NEWO, A(2), J(JSR, 's'), AL(2), ...init, J(JSR, 's'), RETURN, L('s'), A(1), RET, 1]);
    sub('new-two-sites-through-one-subroutine', [...NEWO, A(2), J(JSR, 's'), AL(2), ...init, ...NEWO, A(2), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), RET, 1]);
    sub('new-untouched-at-one-call-null-at-next', [...NEWO, A(2), J(JSR, 's'), AL(2), ...init, ACONST_NULL, A(2), J(JSR, 's'), RETURN, L('s'), A(1), RET, 1]);
    sub('new-in-subroutine-second-call-initialises-first', [J(JSR, 's'), J(JSR, 's'), RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'k'), ...NEWO, A(2), RET, 1, L('k'), AL(2), ...init, J(GOTO, 'k2'), L('k2'), RETURN]);
    sub('new-in-subroutine-kept-over-loop', [J(JSR, 's'), RETURN, L('s'), A(1), ICONST_0, IS(0), ...NEWO, A(2), L('loop'), IINC, 0, 1, IL(0), J(IFEQ, 'loop'), AL(2), ...init, RET, 1]);
    sub('new-untouched-over-two-calls', [...NEWO, A(2), J(JSR, 's'), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), RET, 1]);
    sub('new-untouched-over-call-in-loop', [ICONST_0, IS(0), ...NEWO, A(2), L('top'), J(JSR, 's'), IINC, 0, 1, IL(0), J(IFEQ, 'top'), AL(2), ...init, RETURN, L('s'), A(1), RET, 1]);
    sub('new-before-call-in-loop', [ICONST_0, IS(0), L('top'), ...NEWO, A(2), J(JSR, 's'), IINC, 0, 1, IL(0), J(IFEQ, 'top'), AL(2), ...init, RETURN, L('s'), A(1), RET, 1]);
    add(
      // the subroutine leaves `this` alone, and one of its calls is made with `this` perhaps initialised already
      initCase('constructor-subroutine-called-again-perhaps-after-super', 45, [J(JSR, 's'), ICONST_0, J(IFEQ, 'k'), AL(0), ...init, L('k'), J(JSR, 's'), ACONST_NULL, ATHROW, L('s'), A(1), RET, 1], {}, 2),
      initCase('constructor-subroutine-before-and-after-super-then-use', 47, [J(JSR, 's'), AL(0), ...init, J(JSR, 's'), AL(0), POP, RETURN, L('s'), A(1), RET, 1], {}, 2),
      initCase('constructor-super-through-copy-in-subroutine-on-one-path', 49, [AL(0), A(3), J(JSR, 's'), AL(0), ...init, RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'r'), AL(3), ...init, L('r'), RET, 1], {}, 4),
      initCase('constructor-super-through-copy-in-subroutine', 45, [AL(0), A(3), J(JSR, 's'), RETURN, L('s'), A(1), AL(3), ...init, RET, 1], {}, 4),
      initCase('constructor-super-through-copy-in-subroutine-then-again', 47, [AL(0), A(3), J(JSR, 's'), AL(0), ...init, RETURN, L('s'), A(1), AL(3), ...init, RET, 1], {}, 4),
      initCase('constructor-super-in-inner-subroutine-on-one-path', 49, [AL(0), A(3), J(JSR, 't'), AL(0), ...init, RETURN, L('t'), A(2), J(JSR, 's'), RET, 2, L('s'), A(1), ICONST_0, J(IFEQ, 'r'), AL(3), ...init, L('r'), RET, 1], {}, 4),
      initCase('constructor-this-on-stack-at-two-calls', 45, [AL(0), J(JSR, 's'), ...init, AL(0), J(JSR, 's'), POP, RETURN, L('s'), A(1), RET, 1], {}, 2),
      initCase('constructor-super-in-subroutine-called-twice', 47, [J(JSR, 's'), J(JSR, 's'), RETURN, L('s'), A(1), AL(0), ...init, RET, 1], {}, 2),
      initCase('constructor-super-in-subroutine-on-one-path', 49, [J(JSR, 's'), RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'k'), AL(0), ...init, L('k'), RET, 1], {}, 2),
      initCase('constructor-super-in-subroutine-and-through-copy', 45, [AL(0), A(2), J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), AL(0), ...init, RET, 1], {}, 3),
      initCase('constructor-super-in-subroutine-copy-used-after', 47, [AL(0), A(2), J(JSR, 's'), AL(2), ...hash, RETURN, L('s'), A(1), AL(0), ...init, RET, 1], {}, 3),
      initCase('constructor-subroutine-before-and-after-super', 49, [J(JSR, 's'), AL(0), ...init, J(JSR, 's'), AL(0), ...hash, RETURN, L('s'), A(1), RET, 1], {}, 2),
      initCase('constructor-this-read-by-subroutine-then-super', 45, [J(JSR, 's'), AL(0), ...init, RETURN, L('s'), A(1), AL(0), POP, RET, 1], {}, 2),
      initCase('constructor-this-copied-by-subroutine-then-super', 47, [J(JSR, 's'), AL(2), ...init, RETURN, L('s'), A(1), AL(0), A(2), RET, 1], {}, 3),
    );

    // a jsr of a subroutine met while its own subroutine is still in the list
    {
      const S: Item[] = [L('s'), A(1), ICONST_0, J(IFEQ, 'b'), RET, 1];
      sub('recursion-third-call-branched-to', [J(JSR, 's'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-second-call-branched-to', [J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-second-call-after-nop-branched-to', [J(JSR, 's'), L('b'), NOP, J(JSR, 's'), RETURN, ...S]);
      sub('recursion-middle-call-branched-to', [J(JSR, 's'), L('b'), J(JSR, 's'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-first-call-branched-to', [L('b'), J(JSR, 's'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-call-in-loop-then-branched-to', [L('top'), J(JSR, 's'), ICONST_0, J(IFEQ, 'top'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-loop-two-calls-then-branched-to', [L('top'), J(JSR, 's'), ICONST_0, J(IFEQ, 'top'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-loops-then-branched-to', [L('top'), J(JSR, 's'), ICONST_0, J(IFEQ, 'top'), L('m'), ICONST_0, J(IFEQ, 'top'), ICONST_0, J(IFEQ, 'm'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-one-loop-then-branched-to', [L('top'), J(JSR, 's'), L('m'), ICONST_0, J(IFEQ, 'top'), ICONST_0, J(IFEQ, 'm'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-two-branches-then-branched-to', [L('top'), J(JSR, 's'), ICONST_0, J(IFEQ, 'top'), ICONST_0, J(IFEQ, 'top'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-subroutine-first-three-calls', [J(GOTO, 'main'), ...S, L('main'), J(JSR, 's'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN]);
      sub('recursion-subroutine-first-two-calls', [J(GOTO, 'main'), ...S, L('main'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN]);
      sub('recursion-target-low-reached-by-goto-after-call', [J(GOTO, 'main'), L('b'), J(JSR, 's'), RETURN, ...S, L('main'), J(JSR, 's'), J(GOTO, 'b')]);
      sub('recursion-target-low-reached-after-two-calls', [J(GOTO, 'main'), L('b'), J(JSR, 's'), RETURN, ...S, L('main'), J(JSR, 's'), J(JSR, 's'), J(GOTO, 'b')]);
      sub('recursion-subroutine-first-call-then-nop', [J(GOTO, 'main'), ...S, L('main'), J(JSR, 's'), NOP, L('b'), J(JSR, 's'), RETURN]);
      sub('recursion-subroutine-first-call-goto-around', [J(GOTO, 'main'), ...S, L('main'), J(JSR, 's'), J(GOTO, 'c'), L('b'), J(JSR, 's'), RETURN, L('c'), J(GOTO, 'b')]);
      sub('recursion-branch-back-to-only-call', [L('top'), J(JSR, 's'), RETURN, L('s'), A(1), ICONST_0, J(IFEQ, 'top'), RET, 1]);
      sub('recursion-branch-to-other-call-only', [ICONST_0, J(IFEQ, 'b'), J(JSR, 's'), RETURN, L('b'), J(JSR, 's'), RETURN, ...S]);
      sub('recursion-branch-to-call-inside-outer', [J(JSR, 't'), RETURN, L('t'), A(2), J(JSR, 's'), L('b'), J(JSR, 's'), RET, 2, ...S]);
      sub('recursion-self-call', [J(JSR, 's'), RETURN, L('s'), POP, J(JSR, 's'), RETURN]);
      sub('recursion-through-handler-inside', [J(JSR, 's'), RETURN, L('s'), A(1), L('a'), ...throwing, L('e'), RET, 1, L('h'), POP, J(JSR, 's'), RETURN], { handlers: [['a', 'e', 'h', null]] });
      sub('recursion-through-handler-across', [L('a0'), J(JSR, 's'), RETURN, L('s'), A(1), ...throwing, L('e'), RET, 1, L('h'), POP, J(JSR, 's'), RETURN], { handlers: [['a0', 'e', 'h', null]] });
      sub('handler-across-calls-another-then-old-address', [L('a0'), J(JSR, 's'), RETURN, L('s'), A(1), ...throwing, L('e'), RET, 1, L('h'), POP, J(JSR, 's2'), RETURN, L('s2'), A(2), L('r'), RET, 1], { handlers: [['a0', 'e', 'h', null]] });
    }

    // a subroutine called from inside different subroutines
    sub('two-levels-outer-leaves-by-return', [J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), A(2), J(JSR, 's'), RETURN, L('s'), A(1), RET, 1]);
    sub('two-levels-outer-pops-its-address', [J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), POP, J(JSR, 's'), RETURN, L('s'), A(1), RET, 1]);
    sub('two-levels-outer-rets-on-another-path', [J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), A(2), ICONST_0, J(IFEQ, 'k'), J(JSR, 's'), RETURN, L('k'), RET, 2, L('s'), A(1), RET, 1]);
    sub('two-levels-same-local-for-both-addresses', [J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), A(1), J(JSR, 's'), RETURN, L('s'), A(1), RET, 1]);
    sub('two-levels-outer-address-on-stack', [J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), J(JSR, 's'), A(2), RET, 2, L('s'), A(1), RET, 1]);
    sub('two-levels-outer-called-first', [J(JSR, 't'), J(JSR, 's'), RETURN, L('t'), A(2), J(JSR, 's'), RET, 2, L('s'), A(1), RET, 1]);
    {
      const abc = (afterC: readonly Item[], afterB: readonly Item[], b: readonly Item[], c: readonly Item[]): Item[] => [
        J(JSR, 'A'), RETURN, L('A'), A(1), ICONST_0, J(IFEQ, 'viaB'), J(JSR, 'C'), ...afterC, L('viaB'), J(JSR, 'B'), ...afterB,
        L('B'), A(2), J(JSR, 'C'), ...b, L('C'), A(3), ...c,
      ];
      sub('three-levels-and-two-all-ret', abc([J(GOTO, 'ra')], [L('ra'), RET, 1], [RET, 2], [RET, 3]));
      sub('three-levels-and-two-middle-rets', abc([RETURN], [RETURN], [RET, 2], [RET, 3]));
      sub('three-levels-and-two-inner-rets-outer', abc([RETURN], [RETURN], [RETURN], [RET, 1]));
      sub('three-levels-and-two-inner-rets-middle', abc([RETURN], [RETURN], [RETURN], [RET, 2]));
      sub('three-levels-and-two-inner-rets', abc([RETURN], [RETURN], [RETURN], [RET, 3]));
    }
    sub('lists-in-opposite-orders', [ICONST_0, J(IFEQ, 'viaB'), J(JSR, 'A'), RETURN, L('viaB'), J(JSR, 'B'), RETURN,
      L('A'), A(1), ICONST_0, J(IFEQ, 'X'), J(JSR, 'B'), RETURN,
      L('B'), A(2), ICONST_0, J(IFEQ, 'X'), J(JSR, 'A'), RETURN, L('X'), RETURN]);
    sub('lists-in-opposite-orders-other-first', [ICONST_0, J(IFEQ, 'viaB'), J(JSR, 'B'), RETURN, L('viaB'), J(JSR, 'A'), RETURN,
      L('B'), A(2), ICONST_0, J(IFEQ, 'X'), J(JSR, 'A'), RETURN,
      L('A'), A(1), ICONST_0, J(IFEQ, 'X'), J(JSR, 'B'), RETURN, L('X'), RETURN]);
    sub('subroutine-entered-with-and-without-jsr-rets', [ICONST_0, J(IFEQ, 'd'), J(JSR, 'A'), RETURN, L('d'), ACONST_NULL, L('A'), A(1), L('r'), RET, 1]);
    sub('ret-to-call-whose-subroutine-was-forgotten', [...str, A(0), J(JSR, 'A'), RETURN,
      L('A'), A(1), ICONST_0, J(IFEQ, 'viaB'), J(JSR, 'C'), RET, 1, L('viaB'), J(JSR, 'B'), AL(0), ...len, J(GOTO, 'viaB2'), L('viaB2'), RETURN,
      L('B'), A(2), J(JSR, 'C'), ICONST_0, IS(0), L('rb'), RET, 2, L('C'), A(3), RET, 3]);
    // code nothing reaches in a method with a jsr: HotSpot's verifier passes each of these and a later pass of its own
    // (LinkageError, "Illegal class file encountered") does not. A jsr that is the last instruction; a handler over
    // code nothing reaches, which calls a subroutine and falls into it; what follows a jsr whose subroutine never returns
    add(
      one('jsr-unreached-major-49', 'subroutine', 49, '()V', [RETURN, L('x'), J(JSR, 'x')]),
      one('unreached-handler-falls-into-subroutine', 'subroutine', 47, '()V', [J(JSR, 's'), RETURN, NOP, NOP, NOP, L('a'), NOP, NOP, L('b'), J(JSR, 's'), NOP, L('s'), A(3), RET, 3], { handlers: [['a', 'b', 'a', null]] }),
      one('unreached-after-jsr-that-never-returns', 'subroutine', 45, '()V', [
        NOP, J(JSR, 't'), J(JSR, 's'), NOP, NOP, NOP, NOP, NOP, NOP, NOP, L('t'), A(2), NOP, J(JSR, 's'), RETURN, L('s'), A(1), RET, 1,
      ]),
    );
  }
  // the operand stack where two paths meet: the same depth, another type (the merge family's cases are about locals)
  add(
    one('merge-stack-int-and-reference-unused', 'merge', 49, '()I', fork([ICONST_1], [ACONST_NULL], [POP, ICONST_0, IRETURN])),
    one('merge-stack-int-and-reference-used', 'merge', 45, '()I', fork([ICONST_1], [ACONST_NULL], [IRETURN])),
    one('merge-stack-int-and-float-unused', 'merge', 47, '()I', fork([ICONST_1], [FCONST_1], [POP, ICONST_0, IRETURN])),
    one('merge-stack-long-and-two-ints-unused', 'merge', 49, '()I', fork([LCONST_1], [ICONST_1, ICONST_1], [POP2, ICONST_0, IRETURN])),
    one('merge-stack-two-news-unused', 'merge', 45, '()I', fork([NEW, C(['class', OBJ])], [NEW, C(['class', OBJ])], [POP, ICONST_0, IRETURN])),
    one('merge-stack-new-and-null-unused', 'merge', 47, '()I', fork([NEW, C(['class', OBJ])], [ACONST_NULL], [POP, ICONST_0, IRETURN])),
    one('merge-stack-siblings-as-superclass', 'merge', 49, '()I', fork([ICONST_1, INVOKESTATIC, integerOf], [LCONST_1, INVOKESTATIC, longOf], [INVOKEVIRTUAL, C(['method', 'java/lang/Number', 'intValue', '()I']), IRETURN])),
    one('merge-stack-depths-differ-in-loop', 'merge', 45, '()V', [ICONST_0, ISTORE_0, L('top'), ICONST_1, IINC, 0, 1, ILOAD_0, ICONST_2, J(IF_ICMPLT, 'top'), RETURN]),
  );

  // -- protected (4.10.1.8): Base in corpus/pa, the case's class in corpus/pb extends it --
  const pf = C(['field', BASE, 'pf', 'I']);
  const pm = C(['method', BASE, 'pm', '()V']);
  const newBase: Item[] = [NEW, C(['class', BASE]), DUP, INVOKESPECIAL, C(['method', BASE, '<init>', '()V'])];
  const sub = (id: string, major: number, code: readonly Item[], name = `corpus/pb/${className(id).slice(7)}`, superName = BASE): CaseSpec => ({
    id, family: 'protected', major, name, superName, needs: ['support-base.class'],
    methods: [{ name: 'run', desc: '()V', access: PUBLIC_STATIC, code }, initOf(superName)],
  });
  const newSelf = (name: string): Item[] => [NEW, C(['class', name]), DUP, INVOKESPECIAL, C(['method', name, '<init>', '()V'])];
  add(
    sub('protected-field-other-receiver', 49, [...newBase, GETFIELD, pf, POP, RETURN]),
    sub('protected-field-own-receiver', 45, [...newSelf('corpus/pb/ProtectedFieldOwnReceiver'), GETFIELD, pf, POP, RETURN]),
    sub('protected-field-put-other-receiver', 47, [...newBase, ICONST_1, PUTFIELD, pf, RETURN]),
    sub('protected-method-other-receiver', 49, [...newBase, INVOKEVIRTUAL, pm, RETURN]),
    sub('protected-method-own-receiver', 45, [...newSelf('corpus/pb/ProtectedMethodOwnReceiver'), INVOKEVIRTUAL, pm, RETURN]),
    sub('protected-static-field', 47, [GETSTATIC, C(['field', BASE, 'ps', 'I']), POP, RETURN]),
    sub('protected-same-package', 49, [...newBase, GETFIELD, pf, POP, RETURN], 'corpus/pa/Peer', OBJ),
    sub('protected-not-subclass', 45, [...newBase, GETFIELD, pf, POP, RETURN], 'corpus/pb/Stranger', OBJ),
    sub('protected-object-clone-on-array', 47, [ICONST_1, NEWARRAY, T_INT, INVOKEVIRTUAL, C(['method', OBJ, 'clone', '()Ljava/lang/Object;']), POP, RETURN], 'corpus/pb/Cloner', OBJ),
  );

  // -- access at resolution (7.6) --
  const holderUser = (id: string, major: number, code: readonly Item[], desc = '()V'): CaseSpec => ({
    ...one(id, 'access', major, desc, code), needs: ['support-holder.class'],
  });
  add(
    holderUser('private-field-read', 49, [GETSTATIC, C(['field', HOLDER, 'secret', 'I']), POP, RETURN]),
    holderUser('private-method-call', 45, [INVOKESTATIC, C(['method', HOLDER, 'hidden', '()V']), RETURN]),
    holderUser('final-field-put-other-class', 47, [ICONST_1, PUTSTATIC, C(['field', HOLDER, 'k', 'I']), RETURN]),
    holderUser('invokevirtual-on-static', 49, [ACONST_NULL, INVOKEVIRTUAL, C(['method', HOLDER, 'stat', '()V']), RETURN]),
    holderUser('invokestatic-on-instance', 45, [INVOKESTATIC, C(['method', HOLDER, 'inst', '()V']), RETURN]),
    holderUser('getstatic-on-instance-field', 47, [GETSTATIC, C(['field', HOLDER, 'ifield', 'I']), POP, RETURN]),
    holderUser('getfield-on-static-field', 49, [ACONST_NULL, GETFIELD, C(['field', HOLDER, 'sfield', 'I']), POP, RETURN]),
    one('methodref-names-interface', 'access', 45, '()V', [ACONST_NULL, INVOKEVIRTUAL, C(['method', 'java/lang/Runnable', 'run', '()V']), RETURN]),
    one('interface-methodref-names-class', 'access', 47, '()I', [...str('s'), INVOKEINTERFACE, C(['imethod', STR, 'length', '()I']), 1, 0, IRETURN]),
    one('invokeinterface-receiver-not-implementing', 'access', 49, '()V', [...newObject, INVOKEINTERFACE, C(['imethod', 'java/lang/Runnable', 'run', '()V']), 1, 0, RETURN]),
    one('invokespecial-other-class', 'access', 45, '()I', [...str('s'), INVOKESPECIAL, length, IRETURN]),
    { ...one('class-not-public-other-package', 'access', 47, '()V', [INVOKESTATIC, C(['method', HIDDEN, 'go', '()V']), RETURN]), name: 'corpus/pb/Outsider', needs: ['support-hidden.class'] },
    { ...one('class-not-public-same-package', 'access', 49, '()V', [INVOKESTATIC, C(['method', HIDDEN, 'go', '()V']), RETURN]), name: 'corpus/pa/Insider', needs: ['support-hidden.class'] },
    { ...one('package-method-other-package', 'access', 45, '()V', [INVOKESTATIC, C(['method', BASE, 'packaged', '()V']), RETURN]), name: 'corpus/pb/Caller', needs: ['support-base.class'] },
    { ...one('package-method-same-package', 'access', 47, '()V', [INVOKESTATIC, C(['method', BASE, 'packaged', '()V']), RETURN]), name: 'corpus/pa/Neighbour', needs: ['support-base.class'] },
  );
  {
    const id = 'final-field-put-own-class';
    add(one(id, 'access', 49, '()V', [ICONST_1, PUTSTATIC, C(['field', self(id), 'k', 'I']), RETURN], { staticFields: [['k', 'I']], fieldAccess: { k: PUBLIC_STATIC | ACC_FINAL } }));
  }

  // -- class: rules checked when a class is loaded or linked --
  add(
    { ...one('final-class-subclassed', 'class', 49, '()V', [RETURN]), superName: STR },
    { ...one('final-method-overridden', 'class', 45, '()V', [RETURN], { methods: [initOf(FINALS), { name: 'fixed', desc: '()V', access: ACC_PUBLIC, code: [RETURN] }] }), superName: FINALS, needs: ['support-finals.class'] },
    { ...one('superclass-is-interface', 'class', 47, '()V', [RETURN]), superName: 'java/lang/Runnable' },
    { ...one('implements-a-class', 'class', 49, '()V', [RETURN]), opts: { interfaces: [STR] } },
    one('duplicate-method', 'class', 45, '()V', [RETURN], { methods: [{ name: 'twice', desc: '()V', access: PUBLIC_STATIC, code: [RETURN] }, { name: 'twice', desc: '()V', access: PUBLIC_STATIC, code: [RETURN] }] }),
    one('bad-method-descriptor', 'class', 47, '()V', [RETURN], { methods: [{ name: 'odd', desc: '(Q)V', access: PUBLIC_STATIC, code: [RETURN] }] }),
    one('abstract-method-in-concrete-class', 'class', 49, '()V', [RETURN], { methods: [{ name: 'later', desc: '()V', access: ACC_PUBLIC | 0x0400 }] }),
    // a class whose name is an array type's descriptor: `this` in its methods would be an array
    { ...one('class-named-int-array', 'class', 49, '()V', [RETURN], { methods: [{ name: 'peek', desc: '()I', access: ACC_PUBLIC, code: [ALOAD_0, ICONST_0, IALOAD, IRETURN] }] }), name: '[I' },
    { ...one('class-named-object-array', 'class', 47, '()V', [RETURN], { methods: [{ name: 'peek', desc: '()Ljava/lang/Object;', access: ACC_PUBLIC, code: [ALOAD_0, ICONST_0, AALOAD, ARETURN] }] }), name: '[Ljava/lang/String;' },
    { ...one('superclass-named-array', 'class', 45, '()V', [RETURN]), superName: '[Ljava/lang/Object;' },
  );

  // -- missing: a class that names one that cannot be loaded --
  const MISSING = 'corpus/NotThere';
  add(
    one('missing-class-run', 'missing', 49, '()V', [INVOKESTATIC, C(['method', MISSING, 'go', '()V']), RETURN]),
    one('missing-class-not-run', 'missing', 45, '()V', [ICONST_0, J(IFEQ, 'skip'), INVOKESTATIC, C(['method', MISSING, 'go', '()V']), L('skip'), RETURN]),
    one('missing-class-assignability', 'missing', 47, '()V', [ICONST_0, J(IFEQ, 'skip'), ...str('s'), PUTSTATIC, C(['field', self('missing-class-assignability'), 'm', `L${MISSING};`]), L('skip'), RETURN], { staticFields: [['m', `L${MISSING};`]] }),
    one('missing-class-merge', 'missing', 49, '()V', [ICONST_0, J(IFEQ, 'skip'), ...fork([ACONST_NULL, CHECKCAST, C(['class', MISSING])], str('b'), [INVOKEVIRTUAL, hashCode, POP]), L('skip'), RETURN]),
    { ...one('missing-superclass', 'missing', 45, '()V', [RETURN]), superName: MISSING },
    one('missing-catch-type', 'missing', 47, '()V', [L('s'), ...throwing, L('e'), RETURN, L('h'), POP, RETURN], { handlers: [['s', 'e', 'h', MISSING]] }),
    // a catch type that cannot be loaded over code that throws nothing, and before a handler that does catch
    one('missing-catch-type-nothing-thrown', 'missing', 49, '()V', [L('s'), 0x00, L('e'), RETURN, L('h'), POP, RETURN], { handlers: [['s', 'e', 'h', MISSING]] }),
    one('missing-catch-type-then-caught', 'missing', 49, '()V', [L('s'), ...throwing, L('e'), RETURN, L('h'), POP, RETURN, L('h2'), POP, RETURN], { handlers: [['s', 'e', 'h', MISSING], ['s', 'e', 'h2', 'java/lang/ArithmeticException']] }),
  );

  // -- valid methods: each must be accepted --
  const v = (id: string, major: number, desc: string, code: readonly Item[], more: Extras = {}): CaseSpec => one(id, 'valid', major, desc, code, more);
  const sb = 'java/lang/StringBuilder';
  add(
    v('valid-int-arithmetic', 45, '()I', [ICONST_5, ICONST_3, IMUL, ICONST_2, IADD, ICONST_1, IDIV, INEG, IRETURN]),
    v('valid-long-arithmetic', 47, '()J', [LCONST_1, LCONST_1, LADD, ICONST_3, LSHL, LRETURN]),
    v('valid-float-double', 49, '()D', [FCONST_1, FCONST_1, FADD, F2D, DCONST_1, DADD, DRETURN]),
    v('valid-conversions', 45, '()I', [ICONST_5, I2L, L2I, I2F, F2D, D2F, POP, BIPUSH, 0x7f, I2B, IRETURN]),
    v('valid-comparisons', 47, '()I', [LCONST_0, LCONST_1, LCMP, J(IFNE, 'a'), ICONST_0, IRETURN, L('a'), FCONST_0, FCONST_1, FCMPL, POP, ICONST_1, IRETURN]),
    v('valid-loop', 49, '()I', [ICONST_0, ISTORE_0, ICONST_0, ISTORE_1, L('top'), ILOAD_1, ILOAD_0, IADD, ISTORE_1, IINC, 0, 1, ILOAD_0, BIPUSH, 10, J(IF_ICMPLT, 'top'), ILOAD_1, IRETURN]),
    v('valid-tableswitch', 45, '()I', [ICONST_1, { ts: [0, 'd', ['a', 'b']] }, L('a'), ICONST_0, IRETURN, L('b'), ICONST_1, IRETURN, L('d'), ICONST_2, IRETURN]),
    v('valid-lookupswitch', 47, '()I', [BIPUSH, 20, { ls: ['d', [[10, 'a'], [20, 'b']]] }, L('a'), ICONST_0, IRETURN, L('b'), ICONST_1, IRETURN, L('d'), ICONST_2, IRETURN]),
    v('valid-int-array', 49, '()I', [ICONST_3, NEWARRAY, T_INT, DUP, ICONST_1, ICONST_5, IASTORE, ICONST_1, IALOAD, IRETURN]),
    v('valid-object-array', 45, '()Ljava/lang/Object;', [ICONST_2, ANEWARRAY, C(['class', STR]), DUP, ICONST_0, ...str('x'), AASTORE, ICONST_0, AALOAD, ARETURN]),
    v('valid-multianewarray', 47, '()I', [ICONST_2, ICONST_3, MULTIANEWARRAY, C(['class', '[[I']), 2, ICONST_1, AALOAD, ARRAYLENGTH, IRETURN]),
    v('valid-string-builder', 49, '()Ljava/lang/String;', [NEW, C(['class', sb]), DUP, INVOKESPECIAL, C(['method', sb, '<init>', '()V']), ...str('a'), INVOKEVIRTUAL, C(['method', sb, 'append', '(Ljava/lang/String;)Ljava/lang/StringBuilder;']), ICONST_1, INVOKEVIRTUAL, C(['method', sb, 'append', '(I)Ljava/lang/StringBuilder;']), INVOKEVIRTUAL, C(['method', sb, 'toString', '()Ljava/lang/String;']), ARETURN]),
    v('valid-try-catch', 45, '()I', [L('s'), ...throwing, L('e'), ICONST_0, IRETURN, L('h'), POP, ICONST_1, IRETURN], { handlers: [['s', 'e', 'h', 'java/lang/ArithmeticException']] }),
    v('valid-catch-any-rethrow', 47, '()V', [L('s'), ...newObject, POP, L('e'), RETURN, L('h'), ATHROW], { handlers: [['s', 'e', 'h', null]] }),
    v('valid-nested-handlers', 49, '()I', [L('s1'), L('s2'), ...throwing, L('e2'), L('e1'), ICONST_0, IRETURN, L('h2'), ATHROW, L('h1'), POP, ICONST_2, IRETURN], { handlers: [['s2', 'e2', 'h2', 'java/lang/ArithmeticException'], ['s1', 'e1', 'h1', 'java/lang/RuntimeException']] }),
    v('valid-checkcast-instanceof', 45, '()I', [...str('a'), ASTORE_0, ALOAD_0, INSTANCEOF, C(['class', STR]), J(IFEQ, 'no'), ALOAD_0, CHECKCAST, C(['class', STR]), INVOKEVIRTUAL, length, IRETURN, L('no'), ICONST_0, IRETURN]),
    v('valid-monitors', 47, '()V', [...newObject, DUP, ASTORE_0, MONITORENTER, ALOAD_0, MONITOREXIT, RETURN]),
    v('valid-stack-shuffles', 49, '()I', [ICONST_1, ICONST_2, SWAP, DUP_X1, POP2, LCONST_1, ICONST_3, DUP_X2, POP, POP2, DUP2, POP2, IRETURN]),
    v('valid-wide', 45, '()I', [ICONST_1, WIDE, ISTORE, 1, 0x2c, WIDE, IINC, 1, 0x2c, 0x01, 0x00, WIDE, ILOAD, 1, 0x2c, IRETURN], { maxLocals: 0x12d }),
    v('valid-ldc', 47, '()I', [LDC, { c1: ['int', 100000] }, LDC2_W, C(['long', 5n]), L2I, IADD, IRETURN]),
    v('valid-ldc-class', 49, '()Ljava/lang/Object;', [LDC_W, C(['class', STR]), ARETURN]),
    v('valid-ifnull', 45, '()I', [ACONST_NULL, J(IFNONNULL, 'n'), ICONST_1, IRETURN, L('n'), ICONST_0, IRETURN]),
    v('valid-throw-caught', 47, '()I', [L('s'), NEW, C(['class', 'java/lang/RuntimeException']), DUP, INVOKESPECIAL, C(['method', 'java/lang/RuntimeException', '<init>', '()V']), ATHROW, L('e'), L('h'), POP, ICONST_1, IRETURN], { handlers: [['s', 'e', 'h', 'java/lang/RuntimeException']] }),
    v('valid-interface-call', 49, '()V', [NEW, C(['class', 'java/lang/Thread']), DUP, INVOKESPECIAL, C(['method', 'java/lang/Thread', '<init>', '()V']), INVOKEINTERFACE, C(['imethod', 'java/lang/Runnable', 'run', '()V']), 1, 0, RETURN]),
    v('valid-merge-in-loop', 45, '()Ljava/lang/Object;', [ACONST_NULL, ASTORE_0, ICONST_0, ISTORE_1, L('top'), ...str('x'), ASTORE_0, IINC, 1, 1, ILOAD_1, ICONST_2, J(IF_ICMPLT, 'top'), ALOAD_0, ARETURN]),
    v('valid-long-locals', 47, '()J', [LCONST_1, LSTORE_1, ICONST_1, ISTORE_0, LLOAD_1, LRETURN]),
    v('valid-version-51-arithmetic', 51, '()I', [ICONST_5, ICONST_3, IMUL, ICONST_2, IADD, IRETURN]),
    v('valid-version-51-objects', 51, '()Ljava/lang/String;', [NEW, C(['class', sb]), DUP, INVOKESPECIAL, C(['method', sb, '<init>', '()V']), ...str('b'), INVOKEVIRTUAL, C(['method', sb, 'append', '(Ljava/lang/String;)Ljava/lang/StringBuilder;']), INVOKEVIRTUAL, C(['method', sb, 'toString', '()Ljava/lang/String;']), ARETURN]),
    v('valid-version-51-arrays', 51, '()I', [ICONST_2, NEWARRAY, T_INT, DUP, ICONST_0, ICONST_3, IASTORE, ICONST_0, IALOAD, IRETURN]),
    v('valid-version-51-static-call', 51, '()Ljava/lang/String;', [ICONST_5, INVOKESTATIC, C(['method', 'java/lang/Integer', 'toString', '(I)Ljava/lang/String;']), ARETURN]),
    v('valid-arguments', 47, '(IJLjava/lang/String;D)I', [ILOAD_0, LLOAD_1, L2I, IADD, ALOAD_3, POP, IRETURN], { maxLocals: 6 }),
  );
  {
    const id = 'valid-instance-fields';
    const me = self(id);
    add(v(id, 49, '()I', [NEW, C(['class', me]), DUP, INVOKESPECIAL, C(['method', me, '<init>', '()V']), DUP, ICONST_5, PUTFIELD, C(['field', me, 'v', 'I']), GETFIELD, C(['field', me, 'v', 'I']), IRETURN], { methods: [plainInit], opts: { instanceFields: [['v', 'I']] } }));
  }
  {
    const id = 'valid-static-fields';
    const f = C(['field', self(id), 's', 'Ljava/lang/String;']);
    add(v(id, 45, '()Ljava/lang/String;', [...str('x'), PUTSTATIC, f, GETSTATIC, f, ARETURN], { staticFields: [['s', 'Ljava/lang/String;']] }));
  }
  {
    const id = 'valid-instance-method';
    const me = self(id);
    add(v(id, 47, '()I', [NEW, C(['class', me]), DUP, INVOKESPECIAL, C(['method', me, '<init>', '()V']), INVOKEVIRTUAL, C(['method', me, 'seven', '()I']), IRETURN], { methods: [plainInit, { name: 'seven', desc: '()I', access: ACC_PUBLIC, code: [BIPUSH, 7, IRETURN] }] }));
  }
  return list;
}

/** Generates the corpus (nothing is written). */
export function verifyCorpus(): VerifyCorpus {
  const files = supportClasses();
  const out: VerifyCase[] = [];
  const ids = new Set<string>();
  for (const s of cases()) {
    if (ids.has(s.id)) throw new Error(`case ${s.id} twice`);
    ids.add(s.id);
    const run = s.methods.find((m) => m.name === 'run');
    if (!run || run.access !== PUBLIC_STATIC) throw new Error(`case ${s.id} has no public static run`);
    const file = `${s.id}.class`;
    files.set(file, cls(s.name ?? className(s.id), s.methods, { major: s.major, superName: s.superName, staticFields: s.staticFields, opts: s.opts, fieldAccess: s.fieldAccess }));
    for (const n of s.needs ?? []) if (!files.has(n)) throw new Error(`case ${s.id} needs ${n}, which is not generated`);
    out.push({ id: s.id, file, major: s.major, family: s.family, method: 'run', ...(s.needs ? { needs: s.needs } : {}) });
  }
  return { cases: out, files };
}

/** cases.json's text: one case per line, keys in a fixed order (the oracle reads it line by line). */
export function casesJson(list: readonly VerifyCase[]): string {
  return '[\n' + list.map((c) => '  ' + JSON.stringify(c)).join(',\n') + '\n]\n';
}

function main(): void {
  const root = fileURLToPath(new URL('../tests/bdj/verify/', import.meta.url));
  const corpus = join(root, 'corpus');
  mkdirSync(corpus, { recursive: true });
  const { cases: list, files } = verifyCorpus();
  for (const f of readdirSync(corpus)) if (f.endsWith('.class') && !files.has(f)) rmSync(join(corpus, f));
  for (const [name, bytes] of files) writeFileSync(join(corpus, name), bytes);
  writeFileSync(join(root, 'cases.json'), casesJson(list));
  console.log(`${list.length} cases, ${files.size} class files`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
