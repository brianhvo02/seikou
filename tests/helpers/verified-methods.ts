/*
 * Original code for Seikou: random methods for the bytecode verifier's fuzz properties (tests/bdj/verify-fuzz.test.ts):
 * well typed (the verifier must accept every one), with a share of instructions chosen without regard to type, or well
 * typed but for one near miss, a step ill typed by exactly one rule (the verifier must refuse every one).
 * Each is a static method of a class of a disc's own loader over a small world of classes standing in for the class
 * library's: references of several classes and an interface, arrays of references and of ints, instance fields and
 * statics, invokes of each kind, natives that read through the reference they are handed, exceptions and handlers,
 * subroutines (jsr and ret), wide forms, longs and doubles. Every loop is bounded by a counter no other instruction
 * touches, so every method ends.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { assembleClass, type AsmMethod, type Const } from './jvm-asm';

/** The world's classes: VA, VB extends VA, VC implements the interface VI, VE a RuntimeException, VN the natives. */
export const VA = 'z/VA';
export const VB = 'z/VB';
export const VC = 'z/VC';
export const VI = 'z/VI';
export const VE = 'z/VE';
export const VN = 'z/VN';
const OBJ = 'java/lang/Object';
const L = (n: string): string => `L${n};`;

/** Every fuzz method's arguments: a VA, a VB, a VA[], an int[], an Object, a VI, an int, a long and a double. */
export const VM_ARGS = `${L(VA)}${L(VB)}[${L(VA)}[I${L(OBJ)}${L(VI)}IJD`;
/** The locals the arguments take (the long and the double two each). */
const ARG_LOCALS = 11;
const ARG_TYPES: readonly T[] = [L(VA), L(VB), `[${L(VA)}`, '[I', L(OBJ), L(VI), 'I', 'J', 'T2', 'D', 'T2'];

/** VA's instance fields, VB's own, and VA's statics, by name and descriptor. */
export const VA_FIELDS: readonly [string, string][] = [
  ['a', L(VA)], ['b', L(VB)], ['i', 'I'], ['j', 'J'], ['d', 'D'], ['o', L(OBJ)], ['arr', `[${L(VA)}`], ['ints', '[I'], ['fi', L(VI)],
];
export const VB_FIELDS: readonly [string, string][] = [['bb', L(VB)], ['f', 'F']];
export const VA_STATICS: readonly [string, string][] = [['sa', L(VA)], ['sarr', `[${L(VA)}`], ['si', 'I'], ['sfi', L(VI)], ['sj', 'J']];
/** The natives of VN: each reads through what it is handed. */
export const VN_NATIVES: readonly [string, string][] = [
  ['readA', `(${L(VA)})I`], ['readObj', `(${L(OBJ)})I`], ['readArr', `([${L(VA)})I`], ['readInts', '([I)I'], ['readI', `(${L(VI)})I`],
];

const ALOAD_0 = 0x2a, ALOAD_1 = 0x2b, ILOAD_1 = 0x1b, ICONST_1 = 0x04, IADD = 0x60, IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1;
const INVOKESPECIAL = 0xb7;
const c = (k: Const): { c: Const } => ({ c: k });
const mref = (o: string, n: string, d: string): { c: Const } => c(['method', o, n, d]);
const init = (sup: string): AsmMethod => ({ name: '<init>', desc: '()V', access: 1, code: [ALOAD_0, INVOKESPECIAL, mref(sup, '<init>', '()V'), RETURN], maxLocals: 1, maxStack: 1 });

/** The class files of the world, in the order they are defined (each a stand-in for a class of the library). */
export function worldClasses(): [string, Uint8Array][] {
  return [
    [VI, assembleClass(VI, [{ name: 'vi', desc: `(${L(VA)})${L(VA)}`, access: 0x0401 }], [], OBJ, { access: 0x0601 })],
    [VA, assembleClass(VA, [
      init(OBJ),
      { name: 'va', desc: `(${L(VA)})${L(VA)}`, access: 1, code: [ALOAD_1, ARETURN], maxLocals: 2, maxStack: 1 },
      { name: 'vi', desc: '(I)I', access: 1, code: [ILOAD_1, ICONST_1, IADD, IRETURN], maxLocals: 2, maxStack: 2 },
      { name: 'sa', desc: `(${L(VA)})${L(VA)}`, access: 0x0009, code: [ALOAD_0, ARETURN], maxLocals: 1, maxStack: 1 },
    ], VA_STATICS.map(([n, d]) => [n, d] as [string, string]), OBJ, { instanceFields: VA_FIELDS.map(([n, d]) => [n, d] as [string, string]) })],
    [VB, assembleClass(VB, [init(VA), { name: 'va', desc: `(${L(VA)})${L(VA)}`, access: 1, code: [ALOAD_0, ARETURN], maxLocals: 2, maxStack: 1 }], [], VA, {
      instanceFields: VB_FIELDS.map(([n, d]) => [n, d] as [string, string]),
    })],
    [VC, assembleClass(VC, [init(OBJ), { name: 'vi', desc: `(${L(VA)})${L(VA)}`, access: 1, code: [ALOAD_1, ARETURN], maxLocals: 2, maxStack: 1 }], [], OBJ, { interfaces: [VI] })],
    [VE, assembleClass(VE, [init('java/lang/RuntimeException')], [], 'java/lang/RuntimeException')],
    [VN, assembleClass(VN, VN_NATIVES.map(([name, desc]) => ({ name, desc, access: 0x0109 })))],
  ];
}

/** A slot's type as the generator models it: a field descriptor, `N` (null), `T` (unusable), `T2` (a long's or double's second word). */
type T = string;

const isRef = (t: T): boolean => t === 'N' || t.startsWith('L') || t.startsWith('[');
const wide2 = (t: T): boolean => t === 'J' || t === 'D';
const SUPER: Readonly<Record<string, string>> = { [L(VB)]: L(VA), [L(VA)]: L(OBJ), [L(VC)]: L(OBJ), [L(VE)]: L('java/lang/RuntimeException'), [L('java/lang/RuntimeException')]: L('java/lang/Throwable'), [L('java/lang/Throwable')]: L(OBJ), [`[${L(VB)}`]: `[${L(VA)}`, [`[${L(VA)}`]: `[${L(OBJ)}`, [`[${L(OBJ)}`]: L(OBJ), ['[I']: L(OBJ), [L('java/lang/String')]: L(OBJ) };
/**
 * Whether a value of `from` may be used as `to`, as the generator knows the classes: an interface takes any object of
 * a class, and an array only where every array is one (never VI; the verifier takes an array of ints for any
 * interface, which the generator does not rely on).
 */
function fits(from: T, to: T): boolean {
  if (!isRef(from) || !isRef(to)) return from === to;
  if (from === 'N' || to === L(OBJ)) return true;
  if (to === L(VI)) return !from.startsWith('[');
  for (let t: string | undefined = from; t !== undefined; t = SUPER[t]) if (t === to) return true;
  return false;
}
/** Where two paths meet. */
function merge(a: T, b: T): T {
  if (a === b) return a;
  if (isRef(a) && isRef(b)) {
    if (fits(a, b)) return b;
    if (fits(b, a)) return a;
    for (let t: string | undefined = a; t !== undefined; t = SUPER[t]) if (fits(b, t)) return t;
    return L(OBJ);
  }
  return 'T';
}

/** One item of code: a byte, a constant, a label's place, a branch to a label, or a switch. */
type Item =
  | number
  | { readonly c: Const }
  | { readonly c1: Const }
  | { readonly at: string }
  | { readonly br: number; readonly to: string; readonly w?: boolean }
  | { readonly sw: 'table' | 'lookup'; readonly keys: readonly number[]; readonly to: readonly string[]; readonly dflt: string };

/** Lays out `items`: the code assembleClass takes, and each label's pc. */
function layout(items: readonly Item[]): { code: (number | { c: Const } | { c1: Const })[]; at: Map<string, number> } {
  const at = new Map<string, number>();
  const sizeAt = (i: Item, pc: number): number => {
    if (typeof i === 'number') return 1;
    if ('c' in i) return 2;
    if ('c1' in i) return 1;
    if ('at' in i) return 0;
    if ('br' in i) return i.w ? 5 : 3;
    const pad = 3 - (pc % 4);
    return 1 + pad + (i.sw === 'table' ? 12 + 4 * i.to.length : 8 + 8 * i.to.length);
  };
  let pc = 0;
  for (const i of items) {
    if (typeof i === 'object' && 'at' in i) at.set(i.at, pc);
    pc += sizeAt(i, pc);
  }
  const out: (number | { c: Const } | { c1: Const })[] = [];
  const b4 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  pc = 0;
  for (const i of items) {
    const size = sizeAt(i, pc);
    if (typeof i === 'number' || 'c' in i || 'c1' in i) out.push(i);
    else if ('br' in i) {
      const d = at.get(i.to)! - pc;
      out.push(i.br, ...(i.w ? b4(d) : [(d >> 8) & 0xff, d & 0xff]));
    } else if ('sw' in i) {
      out.push(i.sw === 'table' ? 0xaa : 0xab);
      for (let k = 0; k < 3 - (pc % 4); k++) out.push(0);
      out.push(...b4(at.get(i.dflt)! - pc));
      if (i.sw === 'table') {
        out.push(...b4(i.keys[0]!), ...b4(i.keys[0]! + i.to.length - 1));
        for (const t of i.to) out.push(...b4(at.get(t)! - pc));
      } else {
        out.push(...b4(i.to.length));
        i.to.forEach((t, k) => out.push(...b4(i.keys[k]!), ...b4(at.get(t)! - pc)));
      }
    }
    pc += size;
  }
  return { code: out, at };
}

/** What a method was made of, for the coverage figures. */
export type Feature =
  | 'ref-classes' | 'interface' | 'ref-array' | 'int-array' | 'field' | 'static' | 'invokevirtual' | 'invokespecial'
  | 'invokestatic' | 'invokeinterface' | 'native' | 'handler' | 'athrow' | 'jsr' | 'wide' | 'long-double' | 'loop'
  | 'switch' | 'checkcast' | 'monitor' | 'wild' | 'returns-value' | 'merge-wide' | 'uninit-branch' | 'loop-retype'
  | 'handler-retype';

/**
 * A step ill typed by exactly one rule, planted once in an otherwise well-typed method: the verifier must refuse the
 * method, with one of the reasons NEAR_MISSES gives for it.
 */
export type NearMiss =
  | 'merged-at-arm-class' | 'handler-store-kind' | 'new-split' | 'uninit-to-native' | 'back-edge-retype' | 'areturn-sibling'
  | 'putfield-sibling' | 'putstatic-sibling' | 'aastore-int-array' | 'invokestatic-arg-sibling' | 'invokevirtual-arg-sibling'
  | 'receiver-sibling' | 'interface-as-class' | 'long-half' | 'native-sibling' | 'two-news-merged' | 'init-other-class';

/** Each near miss, with the refusal reasons that name the rule it breaks. */
export const NEAR_MISSES: Readonly<Record<NearMiss, readonly string[]>> = {
  // a local stored a VB on one arm and a VA on the other, used as a VB after they meet
  'merged-at-arm-class': ['not-assignable'],
  // an int local stored with a reference inside a try, read as an int in the handler
  'handler-store-kind': ['wrong-type'],
  // new before a branch, used as an object after it with no constructor called
  'new-split': ['uninitialised'],
  'uninit-to-native': ['uninitialised'],
  // a new on each arm, the two met in one stack slot (which no type can hold) and a constructor called on what they made
  'two-news-merged': ['stack-merge'],
  // new VA, then a constructor of VB called on it
  'init-other-class': ['uninitialised'],
  // a loop whose back edge brings a VA where the loop's head uses a VB
  'back-edge-retype': ['not-assignable'],
  // a VA returned from a method that returns a VB
  'areturn-sibling': ['return-type'],
  // a VC where a VA or a VB is declared
  'putfield-sibling': ['not-assignable'],
  'putstatic-sibling': ['not-assignable'],
  // aastore into an int[]
  'aastore-int-array': ['not-assignable', 'wrong-type'],
  'invokestatic-arg-sibling': ['not-assignable'],
  'invokevirtual-arg-sibling': ['not-assignable'],
  'receiver-sibling': ['not-assignable'],
  // the VI argument used as a VA with no checkcast
  'interface-as-class': ['not-assignable'],
  // a long read from its second half, or after an int was stored over its second half
  'long-half': ['wrong-type'],
  'native-sibling': ['not-assignable'],
};

/**
 * What a method is made as: well typed (the verifier must accept it), `wild` (one step in eight made with no regard
 * to type), `wild-heavy` (one in three), or well typed but for one near miss (the verifier must refuse it).
 */
export type MethodKind = 'typed' | 'wild' | 'wild-heavy' | NearMiss;

/** A made method: what assembleClass takes, what it was made of, and its return type's descriptor. */
export interface MadeMethod {
  readonly method: AsmMethod;
  readonly features: ReadonlySet<Feature>;
  readonly ret: string;
  /** The near miss planted, null for none (it may differ from the one asked for when no free local was left for it). */
  readonly miss: NearMiss | null;
}

const LOADS: Readonly<Record<string, number>> = { I: 0x15, J: 0x16, F: 0x17, D: 0x18, A: 0x19 };
const STORES: Readonly<Record<string, number>> = { I: 0x36, J: 0x37, F: 0x38, D: 0x39, A: 0x3a };
const kindOf = (t: T): string => (isRef(t) ? 'A' : t === 'Z' || t === 'B' || t === 'C' || t === 'S' ? 'I' : t);
/** A field descriptor's type on the stack. */
const stackType = (d: string): T => (d === 'Z' || d === 'B' || d === 'C' || d === 'S' ? 'I' : d);
const CATCH_TYPES: readonly (string | null)[] = [VE, 'java/lang/RuntimeException', 'java/lang/Throwable', null, 'java/lang/ArithmeticException', 'java/lang/NullPointerException'];
const CAST_TYPES: readonly string[] = [VA, VB, VC, VI, VE, `[${L(VA)}`, '[I', OBJ];

/** The generator's state on one path: the operand stack (a long one entry) and the locals (a long two). */
interface State {
  stack: T[];
  locals: T[];
}

const copy = (s: State): State => ({ stack: [...s.stack], locals: [...s.locals] });
const slotsOf = (stack: readonly T[]): number => stack.reduce((n, t) => n + (wide2(t) ? 2 : 1), 0);

/** The return instructions by the kind of the value returned. */
const RETURNS: Readonly<Record<string, number>> = { I: 0xac, J: 0xad, F: 0xae, D: 0xaf, A: 0xb0, V: 0xb1 };

/** Makes one method named `name` of the kind `kind`, static, taking VM_ARGS and returning a value of a kind it picks. */
export function makeVerifiedMethod(r: (n: number) => number, name: string, kind: MethodKind): MadeMethod {
  const wild = kind === 'wild' || kind === 'wild-heavy';
  const wildEvery = kind === 'wild-heavy' ? 3 : 8;
  const miss: NearMiss | null = kind in NEAR_MISSES ? (kind as NearMiss) : null;
  let planted = miss;
  const ret: string = miss === 'areturn-sibling' ? L(VB) : r(3) === 0 ? 'V' : ['I', 'J', 'F', 'D', L(VA), L(VB), '[I', L(OBJ)][r(8)]!;
  const features = new Set<Feature>();
  if (ret !== 'V') features.add('returns-value');
  const items: Item[] = [];
  const handlers: [string, string, string, string | null][] = [];
  const subroutines: (() => void)[] = [];
  const big = r(12) === 0;
  const maxLocals = big ? 260 + r(60) : ARG_LOCALS + 4 + r(10);
  /** Locals no generated store or iinc touches but its owner's: loop counters and return addresses. */
  const reserved = new Set<number>();
  let labels = 0;
  let maxSlots = 0;
  const label = (): string => `L${labels++}`;
  const s: State = { stack: [], locals: [...ARG_TYPES, ...Array<T>(maxLocals - ARG_LOCALS).fill('T')] };
  /** While the steps before a near miss are made: no construct, return or throw, so the near miss is reached. */
  let planting = false;
  /** Stores are held to the local's own type (or one that was unusable) inside a loop or a try. */
  let restricted = 0;
  /** A subroutine's body stores nothing, so that what its callers hold in their locals is what they had. */
  let noStores = false;
  let instructions = 0;

  const emit = (...xs: Item[]): void => {
    items.push(...xs);
    instructions++;
  };
  const push = (t: T): void => {
    s.stack.push(t);
    maxSlots = Math.max(maxSlots, slotsOf(s.stack));
  };
  const pop = (): T => s.stack.pop() ?? 'T';
  const top = (k = 0): T | undefined => s.stack[s.stack.length - 1 - k];
  const pick = <X>(xs: readonly X[]): X => xs[r(xs.length)]!;
  const cls = (n: string): { c: Const } => c(['class', n]);

  /** A local index to load a value of `want` (any reference when `want` is 'A') from, or -1. */
  const localOf = (want: (t: T) => boolean): number => {
    const found: number[] = [];
    s.locals.forEach((t, i) => {
      if (t !== 'T' && t !== 'T2' && !reserved.has(i) && want(t)) found.push(i);
    });
    return found.length === 0 ? -1 : pick(found);
  };
  const localForm = (op: number, i: number, short: number | null): Item[] => {
    if (i > 255 || (r(10) === 0 && i > 0)) {
      features.add('wide');
      return [0xc4, op, (i >> 8) & 0xff, i & 0xff];
    }
    if (short !== null && i <= 3 && r(2) === 0) return [short + i];
    return [op, i];
  };
  const load = (i: number): void => {
    const t = s.locals[i]!;
    const k = kindOf(t);
    const shortBase: Record<string, number> = { I: 0x1a, J: 0x1e, F: 0x22, D: 0x26, A: 0x2a };
    emit(...localForm(LOADS[k]!, i, shortBase[k]!));
    if (wide2(t)) features.add('long-double');
    push(t);
  };
  /** Stores the top into a free local, if one may take it. */
  const store = (): boolean => {
    const t = top();
    if (noStores || t === undefined || t === 'T') return false;
    const n = wide2(t) ? 2 : 1;
    const ok: number[] = [];
    for (let i = ARG_LOCALS; i + n <= maxLocals; i++) {
      if (reserved.has(i) || (n === 2 && reserved.has(i + 1))) continue;
      if (restricted > 0 && !(s.locals[i] === 'T' && (n === 1 || s.locals[i + 1] === 'T')) && !(s.locals[i] !== 'T2' && fits(t, s.locals[i]!) && kindOf(t) === kindOf(s.locals[i]!))) continue;
      ok.push(i);
    }
    if (ok.length === 0) return false;
    const i = big && r(3) === 0 ? ok[ok.length - 1]! : pick(ok);
    const shortBase: Record<string, number> = { I: 0x3b, J: 0x3f, F: 0x43, D: 0x47, A: 0x4b };
    emit(...localForm(STORES[kindOf(t)]!, i, shortBase[kindOf(t)]!));
    pop();
    // a store over a long's second word, or a single word over its first, leaves the long unusable
    if (i > 0 && wide2(s.locals[i - 1]!)) s.locals[i - 1] = 'T';
    if (wide2(s.locals[i]!) && n === 1) s.locals[i + 1] = 'T';
    s.locals[i] = restricted > 0 && s.locals[i] !== 'T' ? s.locals[i]! : t;
    if (n === 2) s.locals[i + 1] = 'T2';
    return true;
  };

  /** Pushes a value that fits `t`: a constant, a local, a new object or a new array. */
  const pushValue = (t: T): void => {
    if (t === 'I') return void (r(3) === 0 && localOf((x) => x === 'I') >= 0 ? load(localOf((x) => x === 'I')) : (emit(0x03 + r(4)), push('I')));
    if (t === 'J') return (emit(0x09 + r(2)), push('J'), void features.add('long-double'));
    if (t === 'F') return (emit(0x0b + r(3)), push('F'));
    if (t === 'D') return (emit(0x0e + r(2)), push('D'), void features.add('long-double'));
    const from = localOf((x) => isRef(x) && fits(x, t));
    if (from >= 0 && r(3) !== 0) return load(from);
    if (t === L(VA) || t === L(VB) || t === L(VC) || t === L(OBJ) || t === L(VI)) {
      const k = t === L(VA) ? pick([VA, VB]) : t === L(VB) ? VB : t === L(VC) || t === L(VI) ? VC : pick([VA, VB, VC]);
      return newObject(k);
    }
    if (t === `[${L(VA)}`) return (emit(0x03 + r(4), 0xbd, cls(VA)), push(t), void features.add('ref-array'));
    if (t === '[I') return (emit(0x03 + r(4), 0xbc, 10), push(t), void features.add('int-array'));
    emit(0x01);
    push('N');
  };
  const newObject = (k: string): void => {
    emit(0xbb, cls(k), 0x59, 0xb7, mref(k, '<init>', '()V'));
    push(L(k));
    features.add('ref-classes');
    features.add('invokespecial');
  };
  /** Returns from the method: a value of its return type made now, and the return instruction of its kind. */
  const emitReturn = (): void => {
    drain();
    if (ret !== 'V') {
      pushValue(ret);
      pop();
    }
    emit(RETURNS[ret === 'V' ? 'V' : kindOf(ret)]!);
  };
  /** Empties the stack, a word or two at a time. */
  const drain = (): void => {
    while (s.stack.length > 0) emit(wide2(pop()) ? 0x58 : 0x57);
  };

  /** One instruction (or a short sequence that is one step) fitting the state; false when the step chosen does not fit. */
  const step = (): boolean => {
    const t0 = top();
    const t1 = top(1);
    switch (r(30)) {
      case 0: case 1: {
        const i = localOf(() => true);
        if (i < 0) return false;
        load(i);
        return true;
      }
      case 2: case 3:
        return store();
      case 4: {
        const k = r(9);
        if (k < 4) (emit(0x02 + r(7)), push('I'));
        else if (k === 4) (emit(0x10, r(256)), push('I'));
        else if (k === 5) (emit(0x11, r(256), r(256)), push('I'));
        else if (k === 6) (emit(0x13, c(['string', pick(['Lantern Road', 'Starfall'])])), push(L('java/lang/String')));
        else if (k === 7) (emit(0x14, c(['long', BigInt(r(1000)) - 500n])), push('J'), features.add('long-double'));
        else (emit(0x14, c(['double', r(100) / 7])), push('D'), features.add('long-double'));
        return true;
      }
      case 5: {
        // arithmetic, comparisons and conversions of every kind
        const two = (ops: readonly (readonly [number, T])[]): void => {
          const [op, out] = pick(ops);
          emit(op);
          pop();
          pop();
          push(out);
        };
        const one = (ops: readonly (readonly [number, T])[]): void => {
          const [op, out] = pick(ops);
          emit(op);
          pop();
          push(out);
        };
        if (t0 === 'I' && t1 === 'I') two([[0x60, 'I'], [0x64, 'I'], [0x68, 'I'], [0x6c, 'I'], [0x70, 'I'], [0x7e, 'I'], [0x80, 'I'], [0x82, 'I'], [0x78, 'I'], [0x7a, 'I']]);
        else if (t0 === 'I' && t1 === 'J') two([[0x79, 'J'], [0x7b, 'J']]);
        else if (t0 === 'I') one([[0x74, 'I'], [0x91, 'I'], [0x92, 'I'], [0x93, 'I']]);
        else if (t0 === 'J' && t1 === 'J') two([[0x61, 'J'], [0x65, 'J'], [0x69, 'J'], [0x7f, 'J'], [0x94, 'I']]);
        else if (t0 === 'J') one([[0x88, 'I'], [0x8a, 'D'], [0x75, 'J'], [0x89, 'F']]);
        else if (t0 === 'D' && t1 === 'D') two([[0x63, 'D'], [0x6b, 'D'], [0x97, 'I'], [0x98, 'I']]);
        else if (t0 === 'D') one([[0x8e, 'I'], [0x8f, 'J'], [0x77, 'D'], [0x90, 'F']]);
        else if (t0 === 'F' && t1 === 'F') two([[0x62, 'F'], [0x95, 'I'], [0x96, 'I']]);
        else if (t0 === 'F') one([[0x8b, 'I'], [0x8d, 'D'], [0x76, 'F']]);
        else return false;
        if (wide2(t0) || (t1 !== undefined && wide2(t1)) || wide2(top()!)) features.add('long-double');
        return true;
      }
      case 6: {
        if (t0 === 'I') {
          emit(pick([0x85, 0x86, 0x87]));
          pop();
          const last = items[items.length - 1];
          push(last === 0x85 ? 'J' : last === 0x86 ? 'F' : 'D');
          if (last !== 0x86) features.add('long-double');
          return true;
        }
        const i = localOf((x) => x === 'I');
        if (i < 0) return false;
        const by = r(7) - 3;
        if (i > 255 || r(8) === 0) {
          features.add('wide');
          emit(0xc4, 0x84, i >> 8, i & 0xff, (by >> 8) & 0xff, by & 0xff);
        } else emit(0x84, i, by & 0xff);
        return true;
      }
      case 7: {
        // the stack's own instructions
        if (t0 === undefined) return false;
        if (wide2(t0)) {
          if (r(2) === 0) (emit(0x5c), push(t0));
          else (emit(0x58), pop());
          return true;
        }
        if (t1 !== undefined && !wide2(t1) && r(3) === 0) {
          const k = r(3);
          if (k === 0) (emit(0x5f), (s.stack[s.stack.length - 1] = t1), (s.stack[s.stack.length - 2] = t0));
          else if (k === 1) (emit(0x5a), pop(), pop(), push(t0), push(t1), push(t0));
          else (emit(0x5c), push(t1), push(t0));
          return true;
        }
        if (r(2) === 0) (emit(0x59), push(t0));
        else (emit(0x57), pop());
        return true;
      }
      case 8: case 9: {
        // a field of a VA (or VB) read or written
        if (t0 === undefined || !isRef(t0) || !(fits(t0, L(VA)))) {
          if (r(2) === 0) pushValue(L(VA));
          return true;
        }
        const own = t0 === L(VB) && r(3) === 0 ? VB_FIELDS : VA_FIELDS;
        const [fname, fdesc] = pick(own);
        const owner = own === VB_FIELDS ? VB : VA;
        features.add('field');
        if (r(2) === 0) {
          emit(0xb4, c(['field', owner, fname, fdesc]));
          pop();
          push(stackType(fdesc));
        } else {
          pushValue(stackType(fdesc));
          emit(0xb5, c(['field', owner, fname, fdesc]));
          pop();
          pop();
        }
        if (fdesc === L(VI)) features.add('interface');
        if (wide2(fdesc)) features.add('long-double');
        return true;
      }
      case 10: {
        const [fname, fdesc] = pick(VA_STATICS);
        features.add('static');
        if (r(2) === 0) (emit(0xb2, c(['field', VA, fname, fdesc])), push(stackType(fdesc)));
        else (pushValue(stackType(fdesc)), emit(0xb3, c(['field', VA, fname, fdesc])), pop());
        return true;
      }
      case 11: case 12: {
        // calls
        const k = r(5);
        if (k === 0 && t0 !== undefined && isRef(t0) && fits(t0, L(VA))) {
          pushValue(L(VA));
          emit(0xb6, mref(VA, 'va', `(${L(VA)})${L(VA)}`));
          pop(); pop(); push(L(VA));
          features.add('invokevirtual');
        } else if (k === 1 && t0 !== undefined && isRef(t0) && fits(t0, L(VA))) {
          pushValue('I');
          emit(0xb6, mref(VA, 'vi', '(I)I'));
          pop(); pop(); push('I');
          features.add('invokevirtual');
        } else if (k === 2 && t0 !== undefined && fits(t0, L(VI))) {
          // an interface's receiver is any reference to the verifier; at run time, one that does not implement it
          // throws IncompatibleClassChangeError
          pushValue(L(VA));
          emit(0xb9, c(['imethod', VI, 'vi', `(${L(VA)})${L(VA)}`]), 2, 0);
          pop(); pop(); push(L(VA));
          features.add('invokeinterface');
          features.add('interface');
        } else if (k === 3) {
          pushValue(L(VA));
          emit(0xb8, mref(VA, 'sa', `(${L(VA)})${L(VA)}`));
          pop(); push(L(VA));
          features.add('invokestatic');
        } else {
          // a native that reads through the reference it is handed
          const [nname, ndesc] = pick(VN_NATIVES);
          const want = ndesc.slice(1, ndesc.indexOf(')'));
          if (!(t0 !== undefined && isRef(t0) && fits(t0, want))) pushValue(want);
          emit(0xb8, mref(VN, nname, ndesc));
          pop(); push('I');
          features.add('native');
          features.add('invokestatic');
        }
        return true;
      }
      case 13: case 14: {
        // arrays
        if (t0 === 'I' && r(2) === 0) {
          const comp = pick([VA, VB, OBJ]);
          if (r(2) === 0) (emit(0xbd, cls(comp)), pop(), push(`[${L(comp)}`), features.add('ref-array'));
          else (emit(0xbc, 10), pop(), push('[I'), features.add('int-array'));
          return true;
        }
        if (t0 === `[${L(VA)}` || t0 === `[${L(VB)}` || t0 === `[${L(OBJ)}`) {
          features.add('ref-array');
          const comp = t0 === `[${L(OBJ)}` ? L(OBJ) : t0 === `[${L(VB)}` ? L(VB) : L(VA);
          const k = r(3);
          if (k === 0) (emit(0xbe), pop(), push('I'));
          else if (k === 1) (emit(0x03 + r(4)), push('I'), emit(0x32), pop(), pop(), push(comp));
          else (emit(0x03 + r(4)), push('I'), pushValue(comp), emit(0x53), pop(), pop(), pop());
          return true;
        }
        if (t0 === '[I') {
          features.add('int-array');
          const k = r(3);
          if (k === 0) (emit(0xbe), pop(), push('I'));
          else if (k === 1) (emit(0x03 + r(4)), push('I'), emit(0x2e), pop(), pop(), push('I'));
          else (emit(0x03 + r(4)), push('I'), pushValue('I'), emit(0x4f), pop(), pop(), pop());
          return true;
        }
        pushValue(pick([`[${L(VA)}`, '[I']));
        return true;
      }
      case 15: {
        if (t0 === undefined || !isRef(t0)) return false;
        const to = pick(CAST_TYPES);
        features.add('checkcast');
        if (r(2) === 0) (emit(0xc0, cls(to)), pop(), push(to.startsWith('[') ? to : L(to)));
        else (emit(0xc1, cls(to)), pop(), push('I'));
        return true;
      }
      case 16: {
        if (t0 === undefined || !isRef(t0)) return false;
        emit(0x59, 0xc2, 0xc3);
        features.add('monitor');
        pop();
        return true;
      }
      case 17: {
        if (t0 === undefined || !isRef(t0)) return false;
        emit(0x57);
        pop();
        newObject(pick([VA, VB, VC, VE]));
        return true;
      }
      default:
        return false;
    }
  };

  /** An instruction made without regard to the state (never a branch, a return address or a loop's counter). */
  const wildStep = (): void => {
    features.add('wild');
    const free = (): number => {
      for (;;) {
        const i = r(maxLocals + 2);
        if (!reserved.has(i)) return i;
      }
    };
    const k = r(14);
    if (k === 0) emit(...localForm(pick([0x15, 0x16, 0x17, 0x18, 0x19]), free(), null));
    else if (k === 1) emit(...localForm(pick([0x36, 0x37, 0x38, 0x39, 0x3a]), free(), null));
    else if (k === 2) emit(pick([0x32, 0x53, 0x2e, 0x4f, 0xbe, 0xbf, 0x57, 0x58, 0x59, 0x5f, 0x5c, 0x5d, 0x5e, 0x60, 0x61, 0x88, 0x85, 0xc2, 0xc3]));
    else if (k === 3) emit(pick([0xb4, 0xb5]), c(['field', pick([VA, VB]), ...pick([...VA_FIELDS, ...VB_FIELDS])] as Const));
    else if (k === 4) emit(pick([0xb2, 0xb3]), c(['field', VA, ...pick(VA_STATICS)] as Const));
    else if (k === 5) emit(0xb6, mref(pick([VA, VB, VC]), pick(['va', 'vi']), pick([`(${L(VA)})${L(VA)}`, '(I)I'])));
    else if (k === 6) emit(0xb9, c(['imethod', VI, 'vi', `(${L(VA)})${L(VA)}`]), 2, 0);
    else if (k === 7) emit(0xb8, mref(VN, ...pick(VN_NATIVES)));
    else if (k === 8) emit(0xc0, cls(pick(CAST_TYPES)));
    else if (k === 9) emit(pick([0xac, 0xb0, 0xad]));
    else if (k === 10) emit(0xbb, cls(pick([VA, VB, VC])));
    else if (k === 11) emit(0xb7, mref(pick([VA, VB, OBJ]), '<init>', '()V'));
    else if (k === 12) emit(0x01);
    else emit(0x03 + r(4));
    // a guess at the effect, enough to go on making instructions
    const d = r(3) - 1;
    if (d < 0) pop();
    else if (d > 0) push(pick(['I', L(VA), 'N']));
  };

  /** Locals of every path into a place, merged. */
  const mergeLocals = (a: readonly T[], b: readonly T[]): T[] => a.map((t, i) => merge(t, b[i]!));
  const fixPairs = (ls: T[]): T[] => {
    for (let i = 0; i < ls.length; i++) {
      if (wide2(ls[i]!) && ls[i + 1] !== 'T2') ls[i] = 'T';
      if (ls[i] === 'T2' && (i === 0 || !wide2(ls[i - 1]!))) ls[i] = 'T';
    }
    return ls;
  };

  /** A run of `n` steps; answers false when it ended in a throw or a return (the next place is reached only by a branch). */
  const block = (n: number, depth: number, inSub: boolean): boolean => {
    for (let k = 0; k < n; k++) {
      if (wild && r(wildEvery) === 0) {
        wildStep();
        continue;
      }
      if (!inSub && depth < 2 && r(kind === 'wild-heavy' ? 14 : 7) === 0 && !planting) {
        if (!construct(depth)) return false;
        continue;
      }
      if (r(60) === 0 && !planting && top() === undefined) newObject(VE);
      if (r(40) === 0 && !planting && top() !== undefined && fits(top()!, L(VE))) {
        emit(0xbf);
        features.add('athrow');
        return false;
      }
      if (!inSub && r(60) === 0 && !planting) {
        emitReturn();
        return false;
      }
      for (let tries = 0; tries < 4 && !step(); tries++);
    }
    return true;
  };

  /** A local that holds nothing usable, not reserved and not a long's second half; -1 when there is none. */
  const freeLocal = (but = -1): number => {
    const found: number[] = [];
    for (let i = ARG_LOCALS; i < maxLocals; i++) if (i !== but && !reserved.has(i) && s.locals[i] === 'T' && !wide2(s.locals[i - 1]!)) found.push(i);
    return found.length === 0 ? -1 : pick(found);
  };
  /** Stores the top, a reference, into local `x`. */
  const storeTo = (x: number): void => {
    const t = pop();
    emit(...localForm(0x3a, x, 0x4b));
    s.locals[x] = t;
  };
  /** Uses local `x` as a `as` (VA, VB or Object), leaving nothing on the stack. */
  const useAs = (x: number, as: T): void => {
    load(x);
    pop();
    if (as === L(VB)) emit(0xb4, c(['field', VB, 'bb', L(VB)]));
    else if (as === L(VA)) emit(0xb4, c(['field', VA, 'i', 'I']));
    else emit(0xb6, mref(OBJ, 'hashCode', '()I'));
    emit(0x57);
    features.add('field');
  };
  /** A branch on an int pushed now to `to`, the stack left as it was. */
  const branchOn = (to: string): void => {
    pushValue('I');
    pop();
    emit({ br: pick([0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e]), to });
  };
  /**
   * A local stored a VB on one path and a VA (or a VC) on the other; after they meet it is used as their merge (VA,
   * or Object), or, for the near miss, as the VB of the first path.
   */
  const mergeWide = (asArm: boolean): boolean => {
    const x = freeLocal();
    if (x < 0) return false;
    const other = asArm ? VA : pick([VA, VC]);
    const otherwise = label(), end = label();
    branchOn(otherwise);
    newObject(VB);
    storeTo(x);
    emit({ br: 0xa7, to: end });
    items.push({ at: otherwise });
    newObject(other);
    storeTo(x);
    items.push({ at: end });
    const merged = other === VA ? L(VA) : L(OBJ);
    s.locals[x] = merged;
    useAs(x, asArm ? L(VB) : merged);
    return true;
  };
  /**
   * A loop whose local starts as `before` and is stored an `after` in the body: well typed when the head uses it as
   * their merge (VA before, VB after), the near miss when the head uses a VB that the back edge makes a VA.
   */
  const loopRetype = (near: boolean): boolean => {
    const x = freeLocal();
    const cnt = freeLocal(x);
    if (x < 0 || cnt < 0) return false;
    reserved.add(cnt);
    const [before, after] = near ? [VB, VA] : [VA, VB];
    newObject(before);
    storeTo(x);
    emit(0x03, ...localForm(0x36, cnt, 0x3b));
    s.locals[cnt] = 'I';
    const head = label();
    items.push({ at: head });
    useAs(x, L(before));
    newObject(after);
    storeTo(x);
    useAs(x, L(after));
    if (cnt > 255) emit(0xc4, 0x84, cnt >> 8, cnt & 0xff, 0, 1);
    else emit(0x84, cnt, 1);
    emit(...localForm(0x15, cnt, 0x1a), 0x10, 1 + r(3), { br: 0xa1, to: head });
    return true;
  };
  /**
   * A try that stores into a local the handler reads: well typed when a VA local is stored a VB and the handler uses
   * it as a VA, the near miss when an int local is stored a reference and the handler reads an int.
   */
  const handlerRetype = (near: boolean): boolean => {
    const x = freeLocal();
    if (x < 0) return false;
    if (near) {
      emit(0x04, ...localForm(0x36, x, 0x3b));
      s.locals[x] = 'I';
    } else {
      newObject(VA);
      storeTo(x);
    }
    const start = label(), end = label(), handler = label(), after = label();
    items.push({ at: start });
    newObject(near ? VA : VB);
    storeTo(x);
    emit(0x00);
    if (!near) useAs(x, L(VB));
    items.push({ at: end });
    emit({ br: 0xa7, to: after });
    handlers.push([start, end, handler, null]);
    features.add('handler');
    items.push({ at: handler });
    emit(0x57);
    if (near) emit(...localForm(0x15, x, 0x1a), 0x57);
    else useAs(x, L(VA));
    items.push({ at: after });
    s.locals[x] = near ? 'T' : L(VA);
    return true;
  };
  /** new, then a branch, then the constructor (or, for the near miss, a use with none called). */
  const uninitBranch = (near: boolean): void => {
    const k = pick([VA, VB]);
    emit(0xbb, cls(k));
    push('U');
    if (!near) (emit(0x59), push('U'));
    const l = label();
    branchOn(l);
    emit(0x00);
    items.push({ at: l });
    if (near) {
      emit(0xb4, c(['field', VA, 'i', 'I']));
      pop();
      push('I');
    } else {
      emit(0xb7, mref(k, '<init>', '()V'));
      pop();
      pop();
      push(L(k));
      features.add('invokespecial');
    }
  };

  /** The near miss of this method, planted once at the top level; false when it could not be made here. */
  const plant = (m: NearMiss): boolean => {
    drain();
    switch (m) {
      case 'merged-at-arm-class': return mergeWide(true);
      case 'handler-store-kind': return handlerRetype(true);
      case 'back-edge-retype': return loopRetype(true);
      case 'new-split': uninitBranch(true); return true;
      case 'init-other-class':
        emit(0xbb, cls(VA), 0x59, 0xb7, mref(VB, '<init>', '()V'));
        push(L(VA));
        return true;
      case 'two-news-merged': {
        const otherwise = label(), end = label();
        branchOn(otherwise);
        emit(0xbb, cls(VA), { br: 0xa7, to: end });
        items.push({ at: otherwise });
        emit(0xbb, cls(VA));
        items.push({ at: end });
        emit(0x59, 0xb7, mref(VA, '<init>', '()V'));
        push(L(VA));
        return true;
      }
      case 'uninit-to-native':
        emit(0xbb, cls(VA), 0xb8, mref(VN, 'readA', `(${L(VA)})I`));
        push('I');
        return true;
      case 'areturn-sibling': {
        const l = label();
        branchOn(l);
        newObject(VA);
        emit(0xb0);
        pop();
        items.push({ at: l });
        return true;
      }
      case 'putfield-sibling': {
        pushValue(L(VA));
        newObject(VC);
        emit(0xb5, c(['field', VA, ...pick([['a', L(VA)], ['b', L(VB)]] as const)]));
        pop();
        pop();
        return true;
      }
      case 'putstatic-sibling':
        newObject(VC);
        emit(0xb3, c(['field', VA, 'sa', L(VA)]));
        pop();
        return true;
      case 'aastore-int-array':
        pushValue('[I');
        emit(0x03);
        newObject(VA);
        emit(0x53);
        pop();
        pop();
        return true;
      case 'invokestatic-arg-sibling':
        newObject(VC);
        emit(0xb8, mref(VA, 'sa', `(${L(VA)})${L(VA)}`));
        pop();
        push(L(VA));
        return true;
      case 'invokevirtual-arg-sibling':
        pushValue(L(VA));
        newObject(VC);
        emit(0xb6, mref(VA, 'va', `(${L(VA)})${L(VA)}`));
        pop();
        pop();
        push(L(VA));
        return true;
      case 'receiver-sibling':
        newObject(VC);
        emit(0x04, 0xb6, mref(VA, 'vi', '(I)I'));
        pop();
        push('I');
        return true;
      case 'interface-as-class':
        emit(0x19, 5, 0xb4, c(['field', VA, 'i', 'I']));
        push('I');
        return true;
      case 'long-half': {
        const x = freeLocal();
        if (x < 0 || x + 1 >= maxLocals || s.locals[x + 1] !== 'T' || reserved.has(x + 1)) return false;
        emit(0x09, ...localForm(0x37, x, 0x3f));
        // the long read from its second half (where a third local is there to read), or over an int stored there
        if (x + 2 < maxLocals && r(2) === 0) emit(...localForm(0x16, x + 1, 0x1e));
        else emit(0x03, ...localForm(0x36, x + 1, 0x3b), ...localForm(0x16, x, 0x1e));
        s.locals[x] = 'T';
        push('J');
        return true;
      }
      case 'native-sibling':
        newObject(VC);
        emit(0xb8, mref(VN, 'readA', `(${L(VA)})I`));
        pop();
        push('I');
        return true;
    }
  };

  /** A construct of several blocks: if-else, a switch, a bounded loop, a try with its handler, a jsr, or a shape of the typed rules. */
  const construct = (depth: number): boolean => {
    drain();
    const kind = r(9);
    if (kind >= 5) {
      // shapes the rules type by merging: a merge used at the wider type, an object not yet initialised across a
      // branch, a store that changes a local's class in a loop and under a handler
      if (kind === 5 && mergeWide(false)) features.add('merge-wide');
      else if (kind === 6) (uninitBranch(false), features.add('uninit-branch'));
      else if (kind === 7 && loopRetype(false)) features.add('loop-retype');
      else if (kind === 8 && handlerRetype(false)) features.add('handler-retype');
      return true;
    }
    if (kind === 0 || kind === 1) {
      // if-else, or a switch
      const sw = kind === 1;
      const end = label();
      const arms = sw ? 2 + r(2) : 2;
      const names = Array.from({ length: arms }, () => label());
      if (sw) {
        pushValue('I');
        pop();
        features.add('switch');
        const table = r(2) === 0;
        const keys = table ? [r(5) - 2] : Array.from({ length: arms - 1 }, (_, i) => i * 3 - 2);
        emit({ sw: table ? 'table' : 'lookup', keys, to: names.slice(1), dflt: names[0]! });
        items.push({ at: names[0]! });
      } else {
        const k = r(3);
        if (k === 0) (pushValue('I'), pop(), emit({ br: pick([0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e]), to: names[1]! }));
        else if (k === 1) (pushValue('I'), pushValue('I'), pop(), pop(), emit({ br: pick([0x9f, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4]), to: names[1]! }));
        else (pushValue(pick([L(VA), L(OBJ), '[I'])), pop(), emit({ br: pick([0xc6, 0xc7]), to: names[1]! }));
      }
      const entry = copy(s);
      let after: T[] | null = null;
      names.forEach((nm, i) => {
        if (i > 0) {
          items.push({ at: nm });
          s.stack = [];
          s.locals = [...entry.locals];
        }
        if (block(2 + r(5), depth + 1, false)) {
          drain();
          after = after === null ? [...s.locals] : mergeLocals(after, s.locals);
          emit(r(6) === 0 ? { br: 0xc8, to: end, w: true } : { br: 0xa7, to: end });
        }
      });
      items.push({ at: end });
      if (after === null) return false;
      s.stack = [];
      s.locals = fixPairs(after);
      return true;
    }
    if (kind === 2) {
      // a loop of at most a few turns, its counter a local nothing else touches
      const cnt = (() => {
        for (let i = ARG_LOCALS; i < maxLocals; i++) if (!reserved.has(i) && s.locals[i] === 'T' && (i === 0 || !wide2(s.locals[i - 1]!))) return i;
        return -1;
      })();
      if (cnt < 0) return true;
      reserved.add(cnt);
      features.add('loop');
      emit(0x03, ...localForm(0x36, cnt, 0x3b));
      s.locals[cnt] = 'I';
      const head = label();
      items.push({ at: head });
      restricted++;
      const ended = block(2 + r(6), depth + 1, false);
      restricted--;
      if (!ended) return false;
      drain();
      if (cnt > 255) emit(0xc4, 0x84, cnt >> 8, cnt & 0xff, 0, 1);
      else emit(0x84, cnt, 1);
      emit(...localForm(0x15, cnt, 0x1a), 0x10, 1 + r(3), { br: 0xa1, to: head });
      return true;
    }
    if (kind === 3) {
      // a try and its handler
      const start = label(), end = label(), handler = label(), after = label();
      const entry = copy(s);
      items.push({ at: start });
      const before = instructions;
      restricted++;
      const ended = block(2 + r(5), depth + 1, false);
      restricted--;
      if (instructions === before) emit(0x00);
      if (ended) drain();
      items.push({ at: end });
      let out: T[] | null = null;
      if (ended) {
        out = [...s.locals];
        emit({ br: 0xa7, to: after });
      }
      const type = pick(CATCH_TYPES);
      handlers.push([start, end, handler, type]);
      features.add('handler');
      items.push({ at: handler });
      s.stack = [type === null ? L('java/lang/Throwable') : L(type)];
      s.locals = [...entry.locals];
      if (r(2) === 0 || !store()) {
        emit(0x57);
        pop();
      }
      if (block(1 + r(3), depth + 1, false)) {
        drain();
        out = out === null ? [...s.locals] : mergeLocals(out, s.locals);
      }
      items.push({ at: after });
      if (out === null) return false;
      s.stack = [];
      s.locals = fixPairs(out);
      return true;
    }
    // a jsr to a subroutine placed after the method's last return, whose return address is kept in a local of its own
    const ra = (() => {
      for (let i = maxLocals - 1; i >= ARG_LOCALS; i--) if (!reserved.has(i) && s.locals[i] === 'T' && !wide2(s.locals[i - 1]!)) return i;
      return -1;
    })();
    if (ra < 0) return true;
    reserved.add(ra);
    features.add('jsr');
    const sub = label();
    emit(r(5) === 0 ? { br: 0xc9, to: sub, w: true } : { br: 0xa8, to: sub });
    if (r(3) === 0) emit({ br: 0xa8, to: sub });
    s.locals[ra] = 'T';
    subroutines.push(() => {
      items.push({ at: sub });
      emit(...localForm(0x3a, ra, 0x4b));
      // its body uses only the arguments, which no store changes, so every call site sees it alike
      const saved = s.locals;
      s.stack = [];
      s.locals = [...ARG_TYPES, ...Array<T>(maxLocals - ARG_LOCALS).fill('T')];
      const n = 1 + r(4);
      for (let k = 0; k < n; k++) {
        if (r(3) === 0) {
          const i = r(ARG_LOCALS);
          if (s.locals[i] !== 'T2') load(i);
        } else if (!step()) emit(0x00);
      }
      drain();
      s.locals = saved;
      if (ra > 255 || r(6) === 0) {
        features.add('wide');
        emit(0xc4, 0xa9, ra >> 8, ra & 0xff);
      } else emit(0xa9, ra);
    });
    return true;
  };

  if (miss !== null) {
    // plain steps first (no construct, return or throw, so the near miss is reached), then the near miss, then the rest
    planting = true;
    block(r(8), 0, false);
    planting = false;
    if (!plant(miss)) {
      // no free local for it here: one that needs none
      planted = 'interface-as-class';
      plant(planted);
    }
  }
  if (block(6 + r(30), 0, false)) emitReturn();
  noStores = true;
  for (const sub of subroutines) sub();
  const { code, at } = layout(items);
  const maxStack = wild && r(10) === 0 ? Math.max(0, maxSlots - 1) : maxSlots + 2;
  return {
    method: {
      name, desc: `(${VM_ARGS})${ret}`, access: 0x0009, code, maxStack, maxLocals,
      handlers: handlers.map(([a, b, h, t]) => [at.get(a)!, at.get(b)!, at.get(h)!, t] as const),
    },
    features,
    ret,
    miss: planted,
  };
}
