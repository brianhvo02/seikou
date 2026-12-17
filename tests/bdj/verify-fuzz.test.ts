/*
 * Original code for Seikou: the bytecode verifier's fuzz properties
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, section 13).
 *
 * The first makes seeded random methods (tests/helpers/verified-methods.ts) over a small world of classes standing in
 * for the class library's, as static methods of classes a disc's own class loader defines, and calls each under `on`
 * in the TypeScript interpreter and on the C loop. A method is made well typed, with a share of steps made with no
 * regard to type (wild), or well typed but for one near miss, a step ill typed by exactly one rule. The verifier must
 * accept every well-typed method and refuse every near miss for a reason that names its rule (each kind made at least
 * a floor of times); a refused method must never run (VerifyError, no native called). Every accepted method runs; after
 * it:
 * - every reference slot, field, static and array element reachable from its arguments, the world's statics and the
 *   value it returned is null or a live object of its declared type (an interface's slot any live object of a class);
 * - every reference a native of the world was handed was null or a live object of the class its descriptor names;
 * - every object it made that is still live holds only null or live objects of their declared types in its slots;
 * - no object live before it and not reachable from what it was given changed: each live object's class, length and
 *   contents are hashed before the method's first instruction and after its last, on the thread that runs it (a
 *   collection between is held off those objects, so none of them is freed and its memory reused).
 * A second run makes methods wild-heavy (one step in three wild) and requires a floor of accepted methods that hold a
 * wild step.
 *
 * The second fuzz flips one byte at a time at seeded positions of the class files in tests/bdj/conformance.jar (half of
 * them in a method's code): the class file parser (the loader's structural check) must answer a class or
 * ClassFormatError (UnsupportedClassVersionError for the version); for a class that parses, verifyCode must answer a
 * verdict for every method, never throw and never take more than a bounded time; and each that parses is defined by a
 * disc's class loader and one of its static methods called, in both interpreters, under `on`: a class or a Java error,
 * and then any end of the call, never a JS error (a call still running after a while is left, its JVM discarded).
 *
 * BDJ_VERIFY_FUZZ_METHODS sets how many methods each interpreter runs (default 10,000; 20,000 for
 * a fuller run), BDJ_VERIFY_FUZZ_WILD how many
 * wild-heavy ones (default 12,000), BDJ_VERIFY_FUZZ_FLIPS how many flips (default 2,000), BDJ_VERIFY_FUZZ_SEED the seed.
 * A failure names the seed and the method's index.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ClassFormatError, UnsupportedClassVersionError, parseClassFile } from '@seikou/bdj/jvm/classfile';
import { Invoke, ThrowResult, andThen, type NativeResult } from '@seikou/bdj/jvm/interpreter';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass, JMethod } from '@seikou/bdj/jvm/loader';
import { HEAP_HEADER_BYTES, HEAP_STARTS, HEAP_TOP, OBJECT_HEADER_BYTES } from '@seikou/bdj/jvm/native/layout';
import { arrayLength, classOf, getStatic, getValue, isObject, isRefArray, refAt, setRefAt, setValue } from '@seikou/bdj/jvm/object';
import { CLASSES, STRESS, U32, U8, classForId, instanceBytes } from '@seikou/bdj/jvm/store';
import type { JThread } from '@seikou/bdj/jvm/threads';
import type { JValue } from '@seikou/bdj/jvm/values';
import { jarFacts, loaderFacts, verifyInputOf } from '@seikou/bdj/jvm/verify/facts';
import { verifyCode } from '@seikou/bdj/jvm/verify/flow';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { callWithDefaults, javaErrors, jvmInMode, newClassLoader, runOnThread, type KernelMode } from '../helpers/bdj-modes';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import {
  NEAR_MISSES, VA, VB, VC, VI, VN, VN_NATIVES, VA_STATICS, makeVerifiedMethod, worldClasses, type Feature, type MethodKind, type NearMiss,
} from '../helpers/verified-methods';

const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
const LIBRARY = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));
const CONFORMANCE = new Uint8Array(readFileSync(fileURLToPath(new URL('./conformance.jar', import.meta.url))));

const envInt = (name: string, dflt: number): number => {
  const v = process.env[name];
  return v === undefined || v === '' ? dflt : Number(v);
};
const METHODS = envInt('BDJ_VERIFY_FUZZ_METHODS', 10_000);
const WILD_METHODS = envInt('BDJ_VERIFY_FUZZ_WILD', 12_000);
const FLIPS = envInt('BDJ_VERIFY_FUZZ_FLIPS', 2_000);
const SEED = envInt('BDJ_VERIFY_FUZZ_SEED', 0x5e1c0);
/** Methods per class the disc's loader defines. */
const PER_CLASS = 100;
/** The fewest near misses of each kind the main run must refuse, accepted methods it must have of each feature, and accepted wild-heavy methods holding a wild step. */
const NEAR_FLOOR = 100;
const FEATURE_FLOOR = 50;
const WILD_FLOOR = 100;

/** mulberry32: a seeded source of integers below n. */
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/**
 * Whether a live object of class `k` may be in a slot whose declared type is `desc`: Object takes anything, an
 * interface any object of a class, an array of interfaces any array of references; a type that is not loaded nothing.
 */
function fitsDesc(jvm: Jvm, k: JClass, desc: string): boolean {
  if (desc === 'Ljava/lang/Object;') return true;
  const target = desc.startsWith('[') ? arrayClassOf(jvm, desc) : jvm.loader.findLoaded(null, desc.slice(1, -1));
  if (target === null) return false;
  // an interface is Object to the verifier: a value of static type Object, an array among them, may be passed as one
  if (target.isInterface) return true;
  if (target.componentType !== null && target.componentType.isInterface && k.componentType !== null && !k.componentType.isPrimitive) return true;
  return k.isSubclassOf(target);
}
function arrayClassOf(jvm: Jvm, desc: string): JClass | null {
  const comp = desc.slice(1);
  if (comp.length === 1) return jvm.loader.arrayOf(jvm.loader.primitive(comp));
  const inner = comp.startsWith('[') ? arrayClassOf(jvm, comp) : jvm.loader.findLoaded(null, comp.slice(1, -1));
  return inner === null ? null : jvm.loader.arrayOf(inner);
}

/** Calls `each` with every reference slot of object `o` and the type declared for it. */
function slotsOf(o: number, each: (v: JValue, desc: string, where: string) => void): void {
  const k = classOf(o);
  if (k.componentType !== null) {
    if (!isRefArray(o)) return;
    const n = arrayLength(o);
    for (let i = 0; i < n; i++) each(refAt(o, i), k.componentType.descriptor, `[${i}]`);
    return;
  }
  for (const f of k.instanceFields) if (f.desc.startsWith('L') || f.desc.startsWith('[')) each(getValue(o, f), f.desc, `.${f.name}`);
}

/**
 * Every reference reachable from `roots` that is not null or a live object of its slot's declared type, described;
 * `reached` gathers the objects reached.
 */
function forged(jvm: Jvm, roots: readonly [JValue, string][], reached: Set<number>): string[] {
  const bad: string[] = [];
  const visit = (v: JValue, desc: string, where: string): void => {
    if (v === null) return;
    if (!isObject(v)) {
      bad.push(`${where}: ${String(v)} is no live object (declared ${desc})`);
      return;
    }
    const k = classOf(v);
    if (!fitsDesc(jvm, k, desc)) bad.push(`${where}: a ${k.name} where ${desc} is declared`);
    if (reached.has(v)) return;
    reached.add(v);
    slotsOf(v, (x, d, w) => visit(x, d, where + w));
  };
  for (const [v, d] of roots) visit(v, d, `root ${d}`);
  return bad;
}

/** The bytes of an array element of the component type `c`. */
const elementBytes = (c: JClass): number => ({ Z: 1, B: 1, C: 2, S: 2, I: 4, F: 4, J: 8, D: 8 })[c.descriptor] ?? 4;

/**
 * Every live object in the block that is an object of a Java class or a class's statics, by offset (the block's own
 * tables, which are neither, are left out), with what it holds hashed: its class id, an array's length, and every byte
 * of its fields or elements.
 */
function heapContents(statics: ReadonlyMap<number, JClass>): Map<number, number> {
  const out = new Map<number, number>();
  const top = U32[HEAP_TOP >>> 2]!;
  const starts = U32[HEAP_STARTS >>> 2]!;
  for (let i = HEAP_HEADER_BYTES >>> 6; i <= (top - 1) >>> 6; i++) {
    const bits = U8[starts + i]!;
    if (bits === 0) continue;
    for (let bit = 0; bit < 8; bit++) {
      if ((bits & (1 << bit)) === 0) continue;
      const at = (i << 6) + (bit << 3);
      if (at >= top) return out;
      const id = U32[at >>> 2]!;
      // an object with no class is one of the JVM's own tables, which any call may change by running at all: only
      // Java's objects, and each class's statics, are the method's to leave alone
      const k = classForId(id);
      let n: number;
      let h = Math.imul(0x811c9dc5 ^ id, 16777619);
      if (k !== undefined && k.componentType !== null) {
        const length = U32[(at >>> 2) + 3]!;
        h = Math.imul(h ^ length, 16777619);
        n = length * elementBytes(k.componentType);
      } else if (k !== undefined || statics.has(at)) n = instanceBytes(id) - OBJECT_HEADER_BYTES;
      else continue;
      for (let j = at + OBJECT_HEADER_BYTES, end = j + n; j < end; j++) h = Math.imul(h ^ U8[j]!, 16777619);
      out.set(at, h >>> 0);
    }
  }
  return out;
}

/** The method kinds of the main run, by index: two in ten near misses (each kind in turn), one in ten wild, the rest well typed. */
const NEAR_KINDS = Object.keys(NEAR_MISSES) as NearMiss[];
// two near misses in each ten, taking the kinds in turn; then one wild, the rest typed
const kindOf = (i: number): MethodKind =>
  i % 10 < 2 ? NEAR_KINDS[(2 * Math.floor(i / 10) + (i % 10)) % NEAR_KINDS.length]! : i % 10 === 2 ? 'wild' : 'typed';

interface Figures {
  made: number;
  accepted: number;
  typed: number;
  wild: number;
  acceptedWild: number;
  /** Accepted methods that hold a wild step. */
  acceptedWithWildStep: number;
  /** Near misses made and refused, by kind. */
  near: Map<string, [made: number, refused: number]>;
  /** How each accepted method ended. */
  outcomes: Map<string, number>;
  features: Map<Feature, number>;
  /** Objects compared before and after the accepted methods, and objects they made that were checked. */
  compared: number;
  madeChecked: number;
  ms: number;
}

/**
 * Makes, defines and calls `count` methods (of `kinds`) in `mode` under `verify`; answers the figures and every broken
 * property. Under `off` (the check of the property itself) every method is run as accepted.
 */
async function fuzz(mode: KernelMode, seed: number, count: number, kinds: (i: number) => MethodKind, verify: 'on' | 'off' = 'on'): Promise<{ figures: Figures; wrong: string[] }> {
  const started = performance.now();
  const jvm = jvmInMode(mode, {
    bootJars: LIBRARY,
    nowMs: () => Date.now(),
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    stdout: () => {},
    stderr: () => {},
    heapBytes: { initial: 64 << 20, max: 192 << 20 },
    verify,
  });
  const wrong: string[] = [];
  const figures: Figures = {
    made: 0, accepted: 0, typed: 0, wild: 0, acceptedWild: 0, acceptedWithWildStep: 0, near: new Map(), outcomes: new Map(), features: new Map(),
    compared: 0, madeChecked: 0, ms: 0,
  };
  try {
    await jvm.boot();
    const kept = keepAlive(jvm);
    const held = keepAlive(jvm);
    const world = new Map<string, JClass>();
    for (const [name, bytes] of worldClasses()) world.set(name, jvm.loader.defineLibraryClass(name, bytes));
    const va = world.get(VA)!, vb = world.get(VB)!, vc = world.get(VC)!;
    const vaArray = jvm.loader.arrayOf(va);
    const intArray = jvm.loader.arrayOf(jvm.loader.primitive('I'));
    let current = '';
    const handed: string[] = [];
    const natives: Record<string, (ctx: unknown, v: JValue) => number> = {};
    for (const [name, desc] of VN_NATIVES) {
      const want = desc.slice(1, desc.indexOf(')'));
      natives[`${VN}.${name}${desc}`] = (_ctx, v) => {
        if (v === null) return 0;
        if (!isObject(v)) {
          handed.push(`${current}: ${name} was handed ${String(v)}, no live object`);
          return 0;
        }
        const k = classOf(v);
        if (!fitsDesc(jvm, k, want)) handed.push(`${current}: ${name} was handed a ${k.name}`);
        // read through it, as a native of the library does
        if (k.componentType !== null) return arrayLength(v);
        return k.isSubclassOf(va) ? (getValue(v, va.findField('i', 'I')!) as number) : 1;
      };
    }
    jvm.natives.register(natives as never);
    /** Every class's statics object but VA's, which the methods are given. */
    const staticsOf = (): Map<number, JClass> => {
      const m = new Map<number, JClass>();
      for (const k of CLASSES) if (k !== undefined && k !== va && typeof k.statics === 'number' && k.statics !== 0) m.set(k.statics, k);
      return m;
    };

    const r = rng(seed);
    try {
    for (let base = 0; base < count; base += PER_CLASS) {
      const n = Math.min(PER_CLASS, count - base);
      const made = Array.from({ length: n }, (_, i) => {
        const kind = kinds(base + i);
        return { kind, ...makeVerifiedMethod(r, `m${base + i}`, kind) };
      });
      const name = `x/Fuzz${base / PER_CLASS}`;
      let bytes: Uint8Array;
      try {
        bytes = assembleClass(name, made.map((m) => m.method), [], 'java/lang/Object', { major: 49 });
      } catch (e) {
        wrong.push(`seed ${seed}, class ${name}: the assembler refused: ${(e as Error).message}`);
        continue;
      }
      let cls: JClass | null = null;
      const defined = await runOnThread(jvm, () =>
        newClassLoader(jvm, null, (l) => {
          kept.keep(l);
          return javaErrors(() => {
            cls = jvm.loader.define(name, bytes, l, null);
            return undefined;
          });
        }),
      );
      if (cls === null) {
        wrong.push(`seed ${seed}, class ${name}: not defined (${defined})`);
        continue;
      }
      const c: JClass = cls;
      for (let i = 0; i < n; i++) {
        const { kind, features, ret, miss } = made[i]!;
        const index = base + i;
        current = `seed ${seed}, method ${index} (${miss ?? kind})`;
        figures.made++;
        if (kind === 'typed') figures.typed++;
        if (kind === 'wild' || kind === 'wild-heavy') figures.wild++;
        // the arguments, with objects made between them that the method is not given
        const args = (): JValue[] => {
          const a = kept.keep(jvm.heap.newObject(va) as number);
          kept.keep(jvm.heap.newObject(r(2) === 0 ? va : vb) as number);
          const b = kept.keep(jvm.heap.newObject(vb) as number);
          setValue(a, va.findField('a', `L${VA};`)!, b);
          const arr = kept.keep(jvm.heap.newArray(vaArray, 3) as number);
          setRefAt(arr, 0, a);
          setRefAt(arr, 2, b);
          const ia = kept.keep(jvm.heap.newArray(intArray, 4) as number);
          const by = kept.keep(jvm.heap.newArray(vaArray, 2) as number);
          setRefAt(by, 0, kept.keep(jvm.heap.newObject(va) as number));
          const obj = kept.keep(r(2) === 0 ? (jvm.heap.newString('Starfall') as number) : (jvm.heap.newObject(vc) as number));
          const vi = kept.keep(jvm.heap.newObject(vc) as number);
          kept.keep(jvm.heap.newArray(intArray, 3) as number);
          return [a, b, arr, ia, obj, vi, r(5) - 2, BigInt(r(9)), 1.5];
        };
        const m: JMethod = [...c.methods.values()].find((x) => x.name === `m${index}`)!;
        const given = (a: JValue[]): [JValue, string][] => [
          [a[0]!, `L${VA};`], [a[1]!, `L${VB};`], [a[2]!, `[L${VA};`], [a[3]!, '[I'], [a[4]!, 'Ljava/lang/Object;'], [a[5]!, `L${VI};`],
          ...VA_STATICS.filter(([, d]) => d.startsWith('L') || d.startsWith('[')).map(([fn, d]): [JValue, string] => [getStatic(va, va.findField(fn, d)!), d]),
        ];

        // the first call: verified, refused or run; the property's own checks
        handed.length = 0;
        const first = args();
        let returned: JValue | undefined;
        const outcome = await runOnThread(jvm, (t) => javaErrors(() => jvm.withInit(t, c, () => new Invoke(m, first, (v) => (returned = kept.keep(v), v)))));
        const accepted = m.verdict === true;
        if (miss !== null) {
          const counts = figures.near.get(miss) ?? [0, 0];
          counts[0]++;
          if (accepted) wrong.push(`${current}: the near miss was accepted (ended ${outcome})`);
          else if (!NEAR_MISSES[miss].includes(String(m.verdict))) wrong.push(`${current}: the near miss was refused for ${String(m.verdict)}`);
          else counts[1]++;
          figures.near.set(miss, counts);
        }
        if (kind === 'typed' && !accepted) {
          wrong.push(`${current}: a well-typed method was refused for ${String(m.verdict)}`);
          if (process.env.VF_DEBUG) {
            const cf = parseClassFile(bytes);
            const mi = cf.methods.find((x) => x.name === `m${index}`)!;
            const v = verifyCode(verifyInputOf(cf, mi)!, loaderFacts(jvm, c));
            console.log('DBG', index, JSON.stringify(v), JSON.stringify(made[i]!.method.code.map((x) => (typeof x === 'number' ? x : JSON.stringify(x)))));
          }
        }
        if (!accepted) {
          if (outcome !== 'java.lang.VerifyError' && outcome !== 'java.lang.ClassFormatError') wrong.push(`${current}: refused, yet it ended ${outcome}`);
          if (handed.length > 0) wrong.push(`${current}: refused, yet it ran`);
          kept.release();
          continue;
        }
        figures.accepted++;
        if (kind === 'wild' || kind === 'wild-heavy') figures.acceptedWild++;
        if (features.has('wild')) figures.acceptedWithWildStep++;
        for (const f of features) figures.features.set(f, (figures.features.get(f) ?? 0) + 1);
        const end = outcome.startsWith('ok') ? 'returned' : outcome;
        figures.outcomes.set(end, (figures.outcomes.get(end) ?? 0) + 1);
        if (outcome.startsWith('fatal') || outcome === 'unfinished') wrong.push(`${current}: ended ${outcome}`);
        if (outcome === 'java.lang.VerifyError') wrong.push(`${current}: accepted, yet it ended in VerifyError`);
        wrong.push(...handed);
        const roots = given(first);
        if (ret.startsWith('L') || ret.startsWith('[')) roots.push([returned ?? null, ret]);
        for (const x of forged(jvm, roots, new Set())) wrong.push(`${current}: ${x}`);

        // the second call, its resolutions and loads done by the first: every live object it was not given unchanged,
        // and every object it made holding only what its slots declare
        if (verify === 'on' && !outcome.startsWith('fatal')) {
          // the garbage of the calls before, collected so the heap compared is the live one
          jvm.collect();
          handed.length = 0;
          const second = args();
          let before: Map<number, number> | null = null;
          let beforeGiven = new Set<number>();
          let statics = new Map<number, JClass>();
          let after: (() => void) | null = null;
          returned = undefined;
          const compare = (): void => {
            const afterGiven = new Set<number>();
            const r2 = given(second);
            if (ret.startsWith('L') || ret.startsWith('[')) r2.push([returned ?? null, ret]);
            for (const x of forged(jvm, r2, afterGiven)) wrong.push(`${current} (second call): ${x}`);
            const now = heapContents(statics);
            for (const [at, h] of before!) {
              if (beforeGiven.has(at) || afterGiven.has(at)) continue;
              figures.compared++;
              if (now.get(at) !== h) wrong.push(`${current}: an object it was not given changed (a ${classForId(U32[at >>> 2]!)?.name ?? 'statics'})`);
            }
            for (const at of now.keys()) {
              if (before!.has(at) || beforeGiven.has(at) || afterGiven.has(at) || !isObject(at)) continue;
              figures.madeChecked++;
              slotsOf(at, (v, d, w) => {
                if (v !== null && (!isObject(v) || !fitsDesc(jvm, classOf(v), d))) wrong.push(`${current}: an object it made (${classOf(at).name}) holds a forged reference at ${w}`);
              });
            }
          };
          after = compare;
          const outcome2 = await runOnThread(jvm, (t) =>
            javaErrors(() =>
              jvm.withInit(t, c, () => {
                statics = staticsOf();
                forged(jvm, given(second), beforeGiven);
                before = heapContents(statics);
                // nothing compared may be freed and its memory taken by another object before the comparison
                for (const at of before.keys()) held.keep(at);
                return andThen(
                  new Invoke(m, second, (v) => v),
                  (v) => {
                    returned = v ?? null;
                    after!();
                    return v;
                  },
                  (e) => {
                    after!();
                    return new ThrowResult(e);
                  },
                );
              }),
            ),
          );
          held.release();
          if (outcome2.startsWith('fatal')) wrong.push(`${current}: the second call ended ${outcome2}`);
          wrong.push(...handed);
        }
        kept.release();
        if (wrong.length > 20) break;
      }
      if (wrong.length > 20) break;
    }
    } catch (e) {
      // a heap broken by code no verifier checked (under off) can fail outside the scheduler, as a JS error
      wrong.push(`${current}: ended outside the scheduler: ${(e as Error).message}`);
    }
  } finally {
    jvm.dispose();
  }
  figures.ms = Math.round(performance.now() - started);
  return { figures, wrong };
}

const be4 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
/** Where `seq` first appears in `bytes`, or -1. */
function indexOf(bytes: Uint8Array, seq: readonly number[]): number {
  outer: for (let i = 0; i + seq.length <= bytes.length; i++) {
    for (let j = 0; j < seq.length; j++) if (bytes[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}

const report = (mode: string, f: Figures): string =>
  `verify fuzz (${mode}${STRESS ? ', stress' : ''}): ${f.made} made, ${f.accepted} accepted (${((100 * f.accepted) / f.made).toFixed(1)}%; ` +
  `typed ${f.typed}, wild ${f.acceptedWild} of ${f.wild}, ${f.acceptedWithWildStep} accepted holding a wild step), ${f.ms} ms; ` +
  `near misses refused ${JSON.stringify(Object.fromEntries([...f.near].map(([k, [made, refused]]) => [k, `${refused}/${made}`])))}; ` +
  `${f.compared} objects compared, ${f.madeChecked} made objects checked; ends ${JSON.stringify(Object.fromEntries(f.outcomes))}; ` +
  `accepted with ${JSON.stringify(Object.fromEntries(f.features))}`;

/** Each feature the accepted methods of the main run must hold, at least FEATURE_FLOOR times. */
const FEATURES: readonly Feature[] = [
  'ref-classes', 'interface', 'ref-array', 'int-array', 'field', 'static', 'invokevirtual', 'invokespecial', 'invokestatic', 'invokeinterface',
  'native', 'handler', 'athrow', 'jsr', 'wide', 'long-double', 'loop', 'switch', 'checkcast', 'monitor', 'returns-value', 'merge-wide',
  'uninit-branch', 'loop-retype', 'handler-retype',
];

describe('random methods the verifier judges', () => {
  it('the property sees a forged reference: with no verifier, methods made with no regard to type break it', async () => {
    const { figures, wrong } = await fuzz('typescript', SEED, 2_000, () => 'wild', 'off');
    console.log(`${report('typescript, off', figures)}; ${wrong.length} broken`);
    // the breaks the property is there to see: a native handed what it does not declare, a slot holding no live object
    // or one of another class
    expect(wrong.filter((w) => / was handed |is no live object|where .* is declared/.test(w)).length).toBeGreaterThan(0);
  }, 600_000);

  for (const mode of ['typescript', 'loop'] as const) {
    it(`accept every well-typed method, refuse every near miss, and what they accept never forges a reference or changes an object it was not given (${mode}, ${METHODS} methods, seed ${SEED})`, async () => {
      const { figures, wrong } = await fuzz(mode, SEED, METHODS, kindOf);
      console.log(report(mode, figures));
      expect(wrong, `seed ${SEED}`).toEqual([]);
      if (METHODS >= 10_000) {
        expect(figures.accepted / figures.made, 'accept rate').toBeGreaterThan(0.5);
        for (const k of NEAR_KINDS) expect(figures.near.get(k)?.[1] ?? 0, `near misses of ${k} refused`).toBeGreaterThanOrEqual(NEAR_FLOOR);
        for (const f of FEATURES) expect(figures.features.get(f) ?? 0, `accepted methods with ${f}`).toBeGreaterThanOrEqual(FEATURE_FLOOR);
        expect(figures.compared, 'objects compared').toBeGreaterThan(METHODS * 100);
      }
    }, 1_800_000);

    it(`wild-heavy methods the verifier accepts never forge a reference (${mode}, ${WILD_METHODS} methods, seed ${SEED})`, async () => {
      const { figures, wrong } = await fuzz(mode, SEED ^ 0x3117, WILD_METHODS, () => 'wild-heavy');
      console.log(report(`${mode}, wild-heavy`, figures));
      expect(wrong, `seed ${SEED ^ 0x3117}`).toEqual([]);
      if (WILD_METHODS >= 10_000) expect(figures.acceptedWithWildStep, 'accepted methods holding a wild step').toBeGreaterThanOrEqual(WILD_FLOOR);
    }, 1_800_000);
  }
});

/**
 * Runs `start` on a new thread of `jvm` for at most `ms` of the scheduler's time: what runOnThread answers, or
 * `running` when the thread has not ended by then (or waits on a timer).
 */
async function runBounded(jvm: Jvm, start: (t: JThread) => NativeResult, ms = 200): Promise<string> {
  let result = 'running';
  const t = jvm.threads.spawnWith(jvm.mainThread, (th) =>
    andThen(
      javaErrors(() => start(th)),
      (v) => {
        result = `ok ${String(v)}`;
        return undefined;
      },
      (e) => {
        result = classOf(e).name;
        return undefined;
      },
    ),
  );
  const stop = new AbortController();
  t.onTerminate = () => stop.abort();
  const timer = setTimeout(() => stop.abort(), ms);
  try {
    if (t.state !== 'terminated') await jvm.threads.run(stop.signal);
  } catch (e) {
    return `fatal: ${(e as Error).message}`;
  } finally {
    clearTimeout(timer);
    t.onTerminate = null;
  }
  return t.state === 'terminated' ? result : 'running';
}

describe('class files with a byte flipped', () => {
  it(`parse to a class or ClassFormatError, verifyCode answers a verdict for every method, and defining and calling them ends in Java (${FLIPS} flips, seed ${SEED})`, async () => {
    const zip = ZipArchive.open(CONFORMANCE);
    const names = [...zip.entries.keys()].filter((n) => n.endsWith('.class')).sort();
    const originals = names.map((n) => zip.read(n));
    // where each class's code lies (its bytes found after their code_length), so that half the flips land in code
    const codeRanges = originals.map((bytes) =>
      parseClassFile(bytes).methods.flatMap((m) => {
        if (m.code === null) return [];
        const at = indexOf(bytes, [...be4(m.code.code.length), ...m.code.code]);
        return at < 0 ? [] : [[at + 4, m.code.code.length] as const];
      }),
    );
    const facts = jarFacts([CONFORMANCE, ...LIBRARY]);
    const r = rng(SEED ^ 0xf11b);
    const wrong: string[] = [];
    const counts = { parsed: 0, formatError: 0, versionError: 0, methods: 0, accepted: 0, refused: 0, load: 0, inCodeParsed: 0 };
    const parsedFlips: { name: string; bytes: Uint8Array; pick: number }[] = [];
    let slowest = 0;
    for (let k = 0; k < FLIPS; k++) {
      const which = r(originals.length);
      const bytes = originals[which]!.slice();
      const ranges = codeRanges[which]!;
      const inCode = r(2) === 0 && ranges.length > 0;
      const range = inCode ? ranges[r(ranges.length)]! : null;
      const at = range === null ? r(bytes.length) : range[0] + r(range[1]);
      bytes[at] = bytes[at]! ^ (1 + r(255));
      const where = `seed ${SEED}, flip ${k} (class ${which}, byte ${at})`;
      let cf;
      try {
        cf = parseClassFile(bytes);
      } catch (e) {
        if (e instanceof UnsupportedClassVersionError) counts.versionError++;
        else if (e instanceof ClassFormatError) counts.formatError++;
        else wrong.push(`${where}: the parser threw ${(e as Error).name}: ${(e as Error).message}`);
        continue;
      }
      counts.parsed++;
      parsedFlips.push({ name: cf.name, bytes, pick: r(1 << 16) });
      if (inCode) counts.inCodeParsed++;
      for (const m of cf.methods) {
        let input;
        try {
          input = verifyInputOf(cf, m);
        } catch (e) {
          wrong.push(`${where}: verifyInputOf threw ${(e as Error).message}`);
          continue;
        }
        if (input === null) continue;
        counts.methods++;
        const t0 = performance.now();
        try {
          const v = verifyCode(input, facts);
          if (v.ok) counts.accepted++;
          else if (v.reason === 'load') counts.load++;
          else counts.refused++;
        } catch (e) {
          wrong.push(`${where}: verifyCode threw ${(e as Error).name}: ${(e as Error).message}`);
        }
        const ms = performance.now() - t0;
        slowest = Math.max(slowest, ms);
        if (ms > 5_000) wrong.push(`${where}: verifyCode took ${Math.round(ms)} ms`);
      }
    }

    // the flipped classes that parse, each defined by a class loader of its own and one of its static methods called,
    // in both interpreters: a class or a Java error, then any end of the call, never a JS error
    const defineOutcomes = new Map<string, number>();
    const callOutcomes = new Map<string, number>();
    const count = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);
    for (const mode of ['typescript', 'loop'] as const) {
      let jvm: Jvm | null = null;
      const fresh = async (): Promise<Jvm> => {
        jvm?.dispose();
        jvm = jvmInMode(mode, {
          bootJars: LIBRARY,
          nowMs: () => Date.now(),
          setTimer: (ms, fn) => {
            const id = setTimeout(fn, ms);
            return () => clearTimeout(id);
          },
          stdout: () => {},
          stderr: () => {},
          verify: 'on',
        });
        await jvm.boot();
        return jvm;
      };
      try {
        let j = await fresh();
        for (let i = 0; i < parsedFlips.length; i++) {
          const { name, bytes, pick } = parsedFlips[i]!;
          let defined: JClass | null = null;
          let called = '';
          const outcome = await runBounded(j, (t) =>
            newClassLoader(j, null, (l) =>
              andThen(
                javaErrors(() => {
                  defined = j.loader.define(name, bytes, l, null);
                  return undefined;
                }),
                () => {
                  const statics = [...defined!.methods.values()].filter((m) => m.isStatic && m.code !== null && m.name !== '<clinit>');
                  if (statics.length === 0) return undefined;
                  called = statics[pick % statics.length]!.name;
                  return callWithDefaults(j, t, defined!, called);
                },
              ),
            ),
          );
          count(defineOutcomes, `${mode} ${defined === null ? (outcome.startsWith('fatal') ? 'fatal' : outcome) : 'defined'}`);
          if (defined !== null) count(callOutcomes, `${mode} ${called === '' ? 'no static method' : outcome.startsWith('ok') ? 'returned' : outcome === 'running' ? 'still running' : outcome.startsWith('fatal') ? 'fatal' : 'threw'}`);
          if (outcome.startsWith('fatal')) wrong.push(`seed ${SEED}, flip of parsed class ${i} (${mode}): ${outcome}`);
          // a call left running, or a JVM a call may have broken, is not used again
          if (outcome === 'running' || outcome.startsWith('fatal')) j = await fresh();
        }
      } finally {
        (jvm as Jvm | null)?.dispose();
      }
    }
    console.log(`verify byte flips: ${JSON.stringify(counts)}, slowest verifyCode ${slowest.toFixed(1)} ms; defined ${JSON.stringify(Object.fromEntries(defineOutcomes))}; called ${JSON.stringify(Object.fromEntries(callOutcomes))}`);
    expect(wrong).toEqual([]);
    expect(counts.parsed + counts.formatError + counts.versionError).toBe(FLIPS);
  }, 600_000);
});
