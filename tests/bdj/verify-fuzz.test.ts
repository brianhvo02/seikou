/*
 * Original code for Seikou: the bytecode verifier's two fuzz properties
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md).
 *
 * The first makes seeded random methods (tests/helpers/verified-methods.ts: mostly well typed, a share made with no
 * regard to type) over a small world of classes standing in for the class library's, as static methods of classes a
 * disc's own class loader defines, and calls each under `on` in the TypeScript interpreter and on the C loop. Every
 * method the verifier accepts runs; after it, every reference slot, field, static and array element reachable from
 * its arguments and the world's statics must be null or a live object of its declared class (an interface's slot any
 * live object, as the verifier types interfaces), every reference a native of the world was handed must have been
 * null or a live object of the class its descriptor names, and objects made beside the arguments but never handed to
 * the method (bystanders) must read exactly as before, every field and element. A refused method must never have run
 * (VerifyError, the native never called).
 *
 * The second flips one byte at a time at seeded positions of the class files in tests/bdj/conformance.jar (half of them
 * in a method's code): the class
 * file parser (the loader's structural check) must answer a class or ClassFormatError (UnsupportedClassVersionError
 * for the version), and for a class that parses verifyCode must answer a verdict for every method, never throw and
 * never take more than a bounded time; a flipped class that parses is then defined by a disc's class loader, which
 * must end in a class or a Java error, never a JS error.
 *
 * BDJ_VERIFY_FUZZ_METHODS sets how many methods each interpreter runs (default 20,000), BDJ_VERIFY_FUZZ_FLIPS how
 * many flips (default 2,000), BDJ_VERIFY_FUZZ_SEED the seed. A failure names the seed and the method's index.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ClassFormatError, UnsupportedClassVersionError, parseClassFile } from '@seikou/bdj/jvm/classfile';
import { Invoke, andThen, type NativeResult } from '@seikou/bdj/jvm/interpreter';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass, JMethod } from '@seikou/bdj/jvm/loader';
import { arrayLength, classOf, getStatic, getValue, ints, isObject, isRefArray, refAt, setRefAt, setValue } from '@seikou/bdj/jvm/object';
import { STRESS } from '@seikou/bdj/jvm/store';
import type { JValue } from '@seikou/bdj/jvm/values';
import { jarFacts, verifyInputOf } from '@seikou/bdj/jvm/verify/facts';
import { verifyCode } from '@seikou/bdj/jvm/verify/flow';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { javaErrors, jvmInMode, newClassLoader, runOnThread, type KernelMode } from '../helpers/bdj-modes';
import { assembleClass, keepAlive } from '../helpers/jvm-asm';
import { VA, VB, VC, VI, VN, VN_NATIVES, VA_STATICS, makeVerifiedMethod, worldClasses, type Feature } from '../helpers/verified-methods';

const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
const LIBRARY = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));
const CONFORMANCE = new Uint8Array(readFileSync(fileURLToPath(new URL('./conformance.jar', import.meta.url))));

const envInt = (name: string, dflt: number): number => {
  const v = process.env[name];
  return v === undefined || v === '' ? dflt : Number(v);
};
const METHODS = envInt('BDJ_VERIFY_FUZZ_METHODS', 20_000);
const FLIPS = envInt('BDJ_VERIFY_FUZZ_FLIPS', 2_000);
const SEED = envInt('BDJ_VERIFY_FUZZ_SEED', 0x5e1c0);
/** Methods per class the disc's loader defines. */
const PER_CLASS = 100;
/** A share of the methods made with instructions chosen without regard to type. */
const WILD_EVERY = 5;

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

/** Whether a live object of class `k` may be in a slot whose declared type is `desc` (an interface's: any object). */
function fitsDesc(jvm: Jvm, k: JClass, desc: string): boolean {
  if (desc === 'Ljava/lang/Object;') return true;
  const name = desc.startsWith('L') ? desc.slice(1, -1) : desc;
  const target = jvm.loader.findLoaded(null, name) ?? (desc.startsWith('[') ? arrayClassOf(jvm, desc) : null);
  if (target === null) return false;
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

/** Every reference reachable from `roots` that is not null or a live object of its slot's declared type, described. */
function forged(jvm: Jvm, roots: readonly [JValue, string][]): string[] {
  const bad: string[] = [];
  const seen = new Set<number>();
  const visit = (v: JValue, desc: string, where: string): void => {
    if (v === null) return;
    if (!isObject(v)) {
      bad.push(`${where}: ${String(v)} is no live object (declared ${desc})`);
      return;
    }
    const k = classOf(v);
    if (!fitsDesc(jvm, k, desc)) bad.push(`${where}: a ${k.name} where ${desc} is declared`);
    if (seen.has(v)) return;
    seen.add(v);
    if (k.componentType !== null) {
      if (!isRefArray(v)) return;
      const n = arrayLength(v);
      for (let i = 0; i < n; i++) visit(refAt(v, i), k.componentType.descriptor, `${where}[${i}]`);
      return;
    }
    if (!k.name.startsWith('z/')) return;
    for (const f of k.instanceFields) if (f.desc.startsWith('L') || f.desc.startsWith('[')) visit(getValue(v, f), f.desc, `${where}.${f.name}`);
  };
  for (const [v, d] of roots) visit(v, d, `root ${d}`);
  return bad;
}

/** Every field and element of `o`, as text: what a bystander must still read after a method ran. */
function contents(o: number): string {
  const k = classOf(o);
  if (k.componentType !== null) {
    if (isRefArray(o)) return Array.from({ length: arrayLength(o) }, (_, i) => String(refAt(o, i))).join(',');
    return Array.from(ints(o)).join(',');
  }
  return k.instanceFields.map((f) => String(getValue(o, f))).join(',');
}

interface Figures {
  made: number;
  accepted: number;
  acceptedWild: number;
  wild: number;
  /** How each accepted method ended. */
  outcomes: Map<string, number>;
  features: Map<Feature, number>;
  ms: number;
}

/** Makes, defines and calls `count` methods in `mode` under `verify`; answers the figures and every broken property. */
async function fuzz(mode: KernelMode, seed: number, count: number, verify: 'on' | 'off' = 'on'): Promise<{ figures: Figures; wrong: string[] }> {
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
  const figures: Figures = { made: 0, accepted: 0, acceptedWild: 0, wild: 0, outcomes: new Map(), features: new Map(), ms: 0 };
  try {
    await jvm.boot();
    const kept = keepAlive(jvm);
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

    const r = rng(seed);
    for (let base = 0; base < count; base += PER_CLASS) {
      const n = Math.min(PER_CLASS, count - base);
      const made = Array.from({ length: n }, (_, i) => {
        const wild = (base + i) % WILD_EVERY === 0;
        return { wild, ...makeVerifiedMethod(r, `m${base + i}`, wild) };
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
        const { wild, features } = made[i]!;
        const index = base + i;
        current = `seed ${seed}, method ${index}${wild ? ' (wild)' : ''}`;
        figures.made++;
        if (wild) figures.wild++;
        // the arguments, and bystanders made between them
        const bystanders: number[] = [];
        const by = (): void => {
          const o = kept.keep(jvm.heap.newObject(r(2) === 0 ? va : vb) as number);
          setValue(o, va.findField('i', 'I')!, 7);
          bystanders.push(o);
        };
        const a = kept.keep(jvm.heap.newObject(va) as number);
        by();
        const b = kept.keep(jvm.heap.newObject(vb) as number);
        setValue(a, va.findField('a', `L${VA};`)!, b);
        by();
        const arr = kept.keep(jvm.heap.newArray(vaArray, 3) as number);
        setRefAt(arr, 0, a);
        setRefAt(arr, 2, b);
        const ia = kept.keep(jvm.heap.newArray(intArray, 4) as number);
        by();
        const bya = kept.keep(jvm.heap.newArray(vaArray, 2) as number);
        setRefAt(bya, 0, bystanders[0]!);
        bystanders.push(bya);
        const obj = kept.keep(r(2) === 0 ? (jvm.heap.newString('Starfall') as number) : (jvm.heap.newObject(vc) as number));
        const vi = kept.keep(jvm.heap.newObject(vc) as number);
        const byi = kept.keep(jvm.heap.newArray(intArray, 3) as number);
        ints(byi).set([1, 2, 3]);
        bystanders.push(byi);
        const before = bystanders.map(contents);
        const args: JValue[] = [a, b, arr, ia, obj, vi, r(5) - 2, BigInt(r(9)), 1.5];
        const m: JMethod = [...c.methods.values()].find((x) => x.name === `m${index}`)!;
        handed.length = 0;
        const outcome = await runOnThread(jvm, (t) => javaErrors(() => jvm.withInit(t, c, () => new Invoke(m, args, (v) => v))));
        const accepted = m.verdict === true;
        if (!accepted) {
          if (outcome !== 'java.lang.VerifyError' && outcome !== 'java.lang.ClassFormatError') wrong.push(`${current}: refused, yet it ended ${outcome}`);
          if (handed.length > 0 || bystanders.some((o, k) => contents(o) !== before[k])) wrong.push(`${current}: refused, yet it ran`);
          kept.release();
          continue;
        }
        figures.accepted++;
        if (wild) figures.acceptedWild++;
        for (const f of features) figures.features.set(f, (figures.features.get(f) ?? 0) + 1);
        const end = outcome.startsWith('ok') ? 'returned' : outcome.startsWith('fatal') ? outcome : outcome;
        figures.outcomes.set(end, (figures.outcomes.get(end) ?? 0) + 1);
        if (outcome.startsWith('fatal') || outcome === 'unfinished') wrong.push(`${current}: ended ${outcome}`);
        if (outcome === 'java.lang.VerifyError') wrong.push(`${current}: accepted, yet it ended in VerifyError`);
        wrong.push(...handed);
        const statics: [JValue, string][] = VA_STATICS.filter(([, d]) => d.startsWith('L') || d.startsWith('[')).map(([fn, d]) => [getStatic(va, va.findField(fn, d)!), d]);
        const bad = forged(jvm, [[a, `L${VA};`], [b, `L${VB};`], [arr, `[L${VA};`], [ia, '[I'], [obj, 'Ljava/lang/Object;'], [vi, `L${VI};`], ...statics]);
        for (const x of bad) wrong.push(`${current}: ${x}`);
        bystanders.forEach((o, k) => {
          if (contents(o) !== before[k]) wrong.push(`${current}: bystander ${k} changed`);
        });
        kept.release();
        if (wrong.length > 20) break;
      }
      if (wrong.length > 20) break;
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
  `verify fuzz (${mode}${STRESS ? ', stress' : ''}): ${f.made} made, ${f.accepted} accepted (${((100 * f.accepted) / f.made).toFixed(1)}%; wild ${f.acceptedWild} of ${f.wild}), ` +
  `${f.ms} ms; ends ${JSON.stringify(Object.fromEntries(f.outcomes))}; accepted with ${JSON.stringify(Object.fromEntries(f.features))}`;

describe('random methods the verifier accepts', () => {
  it('the property sees a forged reference: with no verifier, methods made with no regard to type break it', async () => {
    const { figures, wrong } = await fuzz('typescript', SEED, 2_000, 'off');
    console.log(`${report('typescript, off', figures)}; ${wrong.length} broken, first ${JSON.stringify(wrong.slice(0, 21).map((w) => w.replace(/^seed \d+, method \d+( \(wild\))?: /, '')))}`);
    expect(wrong.length).toBeGreaterThan(0);
  }, 600_000);
  for (const mode of ['typescript', 'loop'] as const) {
    it(`never forge a reference or change an object they were not given (${mode}, ${METHODS} methods, seed ${SEED})`, async () => {
      const { figures, wrong } = await fuzz(mode, SEED, METHODS);
      console.log(report(mode, figures));
      expect(wrong, `seed ${SEED}`).toEqual([]);
      if (METHODS >= 1000) {
        expect(figures.accepted / figures.made, 'accept rate').toBeGreaterThan(0.2);
        expect(figures.acceptedWild, 'wild methods accepted').toBeGreaterThan(0);
        const want: Feature[] = ['ref-classes', 'interface', 'ref-array', 'int-array', 'field', 'static', 'invokevirtual', 'invokespecial', 'invokestatic',
          'invokeinterface', 'native', 'handler', 'athrow', 'jsr', 'wide', 'long-double', 'loop', 'switch', 'checkcast', 'monitor'];
        for (const f of want) expect(figures.features.get(f) ?? 0, `accepted methods with ${f}`).toBeGreaterThan(10);
      }
    }, 1_800_000);
  }
});

describe('class files with a byte flipped', () => {
  it(`parse to a class or ClassFormatError, and verifyCode answers a verdict for every method (${FLIPS} flips, seed ${SEED})`, async () => {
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
    const parsedFlips: { name: string; bytes: Uint8Array }[] = [];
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
      parsedFlips.push({ name: cf.name, bytes });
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

    // the flipped classes that parse, each defined by a class loader of its own: a class or a Java error, never a JS one
    const jvm = jvmInMode('typescript', { bootJars: LIBRARY, nowMs: () => Date.now(), setTimer: () => () => {}, stdout: () => {}, stderr: () => {}, verify: 'on' });
    const defineOutcomes = new Map<string, number>();
    try {
      await jvm.boot();
      for (let i = 0; i < parsedFlips.length; i += 50) {
        const batch = parsedFlips.slice(i, i + 50);
        const results: string[] = [];
        const step = (j: number): NativeResult =>
          j === batch.length
            ? undefined
            : newClassLoader(jvm, null, (l) =>
                andThen(
                  javaErrors(() => {
                    jvm.loader.define(batch[j]!.name, batch[j]!.bytes, l, null);
                    return undefined;
                  }),
                  () => {
                    results.push('defined');
                    return step(j + 1);
                  },
                  (e) => {
                    results.push(classOf(e).name);
                    return step(j + 1);
                  },
                ),
              );
        const outcome = await runOnThread(jvm, () => step(0));
        if (outcome.startsWith('fatal')) wrong.push(`seed ${SEED}, flips ${i} to ${i + batch.length - 1}: defining ended ${outcome}`);
        for (const x of results) defineOutcomes.set(x, (defineOutcomes.get(x) ?? 0) + 1);
      }
    } finally {
      jvm.dispose();
    }
    console.log(`verify byte flips: ${JSON.stringify(counts)}, slowest verifyCode ${slowest.toFixed(1)} ms; defined ${JSON.stringify(Object.fromEntries(defineOutcomes))}`);
    expect(wrong).toEqual([]);
    expect(counts.parsed + counts.formatError + counts.versionError).toBe(FLIPS);
  }, 600_000);
});
