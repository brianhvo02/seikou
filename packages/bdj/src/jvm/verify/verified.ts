/*
 * Original code for Seikou: the run-time gate between a method's bytecode and every way into it. A method is verified
 * before its first instruction runs, from the facts its own class loader has, loading through that loader what the
 * verifier needs. Written from the Java Virtual Machine Specification, Java SE 8 edition (4.10, verification; 5.3,
 * loading; 5.4.1, verification as part of linking), only; no other virtual machine's source was read, copied or
 * paraphrased.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * Who calls it. Every way into a method's code: the TypeScript interpreter's call() before its frameless shapes read
 * a byte (and tinyOf for the constructor such a shape chains to, which it reads and never enters), complete()'s
 * Invoke (a native's or intrinsic's call into Java, reflection, method handles, class initialisers, a thread's run),
 * and with the C loop the driver's callMethod and completeNative before codeFor writes the code the loop may enter.
 * Each calls it before anything of the call exists: no frame, no monitor, the caller's instruction still to run. So
 * a class load it must wait for (LoadPending, as an unresolved constant throws) leaves the call to be made again
 * from its start once the load is done, and the method is verified again from its start then. The interpreter's
 * quicken, which every frame passes before its first instruction, asserts the verdict (isVerified).
 *
 * What it trusts without verifying: the class library's own classes (JClass.fromBootJars: their bytes came from the
 * boot jars, verified when the library is built, tests/bdj/verify-library.test.ts), and the accessors reflection's
 * generator defines for the class library (JClass.reflectionAccessor, set only where the library's own
 * DelegatingClassLoader is given a class through Unsafe: a serialization constructor accessor calls a superclass's
 * constructor on an object of another class, which no verifier following 4.10 accepts, and HotSpot does not verify
 * them either). An accessor's catch types are still resolved before it first runs, as any verified method's are, so
 * that its handlers are found by class under `count` and `on` alike.
 *
 * A class the verification needs and its loader cannot give (the load fails, at once or once the loader's Java code
 * has run): under `on`, what the load threw, at this call and at the next, which tries again (HotSpot answers
 * NoClassDefFoundError when it links such a class, catch types included). Under `count`, the method runs exactly as
 * under `off` from then on, its handlers found by name as there, and the method is counted once as a refusal of
 * reason `missing-class`.
 */

import { PendingThrow, andThen, resolveClass } from '../interpreter';
import type { Jvm } from '../jvm';
import { LoadPending, classHash, externalName, type JClass, type JMethod } from '../loader';
import { checkStructure } from '../native/code-check';
import { tableHandlerResolved } from '../native/tables';
import { classOf } from '../object';
import { JavaThrowable } from '../values';
import { loaderFacts } from './facts';
import { WORK_BUDGET, verifyCodeCounted, type StructureVerdict } from './flow';
import type { VerifyInput } from './types';

/** A verification a class load interrupted: its input and structural answer, kept so that neither is made twice. */
interface Pending {
  readonly input: VerifyInput;
  readonly structure: StructureVerdict;
}

const pending = new WeakMap<JMethod, Pending>();
/** What each refused method throws: the error's class and its message (the reason and detail, with the method's name). */
const refusals = new WeakMap<JMethod, { readonly cls: string; readonly message: string }>();

/**
 * Profile of `verified` while `on` (bdj-bench's `PROFILE=link`, and the test that the class library is never
 * verified at run time): `trusted`, the first calls it answered at once for a method of the boot jars; `boot`, the
 * verifications it ran for one (none, while the boot jars are trusted); `other`, those it ran for any other class.
 */
export const verifiedProfile = {
  on: false,
  trusted: { calls: 0, ms: 0, bytes: 0 },
  boot: { calls: 0, ms: 0, bytes: 0 },
  other: { calls: 0, ms: 0, bytes: 0 },
};

/**
 * Verifies `m` before its code first runs, or answers at once: for a JVM that verifies nothing (`off`), a method
 * with no code, a class of the boot jars or one reflection's generator made for the class library, or a verdict
 * already kept on the method (JMethod.verdict). Otherwise every catch type of the method is resolved, then the method
 * is verified with the facts of its class's loader (loaderFacts):
 * - a class the verifier needs that the loader has not loaded is loaded through it and the verification made again
 *   from its start (a load that has to run Java code throws LoadPending; the caller lets it run and calls again);
 * - a load or a catch type's resolution that fails throws what it threw under `on`, and keeps no verdict, so the
 *   next call tries again; under `count` the method keeps the verdict `missing-class`, counted once, and runs as it
 *   would under `off` (a load that had to run Java code first completes, then the caller calls again);
 * - a refusal is kept, counted (Jvm.refuse) and, under `on`, thrown as PendingThrow('java/lang/VerifyError') here and
 *   at every later call (ClassFormatError for a rule of the Code attribute's format);
 * - an acceptance is kept with the ret targets bitmap, for codeFor and the interpreter's ret.
 */
export function verified(jvm: Jvm, m: JMethod): void {
  const v = m.verdict;
  if (v === true) return;
  if (v !== undefined) {
    // counted once already; under `count` the method runs as it always did
    if (jvm.verify === 'on') throw refusal(m);
    return;
  }
  const cls = m.cls;
  if (cls.file === null && m.code !== null) throw new Error(`${m.nativeKey} has code but its class no class file`);
  if (cls.reflectionAccessor && m.code !== null && jvm.verify !== 'off') {
    // trusted, but its handlers are found by class as a verified method's are: its catch types resolved first
    resolveCatchTypes(jvm, m);
    m.verdict = true;
    return;
  }
  if (jvm.verify === 'off' || m.code === null || cls.fromBootJars || cls.reflectionAccessor || cls.file === null) {
    m.verdict = true;
    if (verifiedProfile.on && cls.fromBootJars && m.code !== null) {
      verifiedProfile.trusted.calls++;
      verifiedProfile.trusted.bytes += m.code.code.length;
    }
    return;
  }
  const started = verifiedProfile.on ? performance.now() : 0;
  try {
    run(jvm, m);
  } finally {
    if (verifiedProfile.on) {
      const to = cls.fromBootJars ? verifiedProfile.boot : verifiedProfile.other;
      to.calls++;
      to.ms += performance.now() - started;
      to.bytes += m.code.code.length;
    }
  }
}

/**
 * Resolves every catch type of `m`, as a class reference of its class (its access checked, its loader's answer
 * recorded); the block's copy of the exception table, when the method's code is written there already, learns each.
 */
function resolveCatchTypes(jvm: Jvm, m: JMethod): void {
  m.code!.handlers.forEach((h, i) => {
    if (h.catchType === 0) return;
    const type = resolveClass(jvm, m.cls, h.catchType);
    if (jvm.tables !== undefined) tableHandlerResolved(m, i, type);
  });
}

/** Under `count`: `m` needs a class its loader cannot give, and runs as under `off` from now on, counted once. */
function missingClass(jvm: Jvm, m: JMethod): void {
  pending.delete(m);
  m.verdict = 'missing-class';
  jvm.refuse({ kind: 'verify', reason: 'missing-class', classHash: classHash(m.cls) });
}

/** Whether `e` says a class could not be had (NoClassDefFoundError or a subclass). */
function noClass(e: JavaThrowable | PendingThrow): boolean {
  if (e instanceof PendingThrow) return e.cls === 'java/lang/NoClassDefFoundError';
  for (let c: JClass | null = classOf(e.obj); c !== null; c = c.superClass) if (c.name === 'java/lang/NoClassDefFoundError') return true;
  return false;
}

/** The verification itself, for a method of a class the verifier does not trust. */
function run(jvm: Jvm, m: JMethod): void {
  const cls = m.cls;
  const code = m.code!;
  const file = cls.file!;
  try {
    resolveCatchTypes(jvm, m);
    let p = pending.get(m);
    if (p === undefined) {
      const input: VerifyInput = {
        code: code.code,
        maxStack: code.maxStack,
        maxLocals: code.maxLocals,
        handlers: code.handlers,
        argSlots: m.argSlots,
        desc: m.desc,
        cp: file.cp,
        hookedGotos: m.loopHooks,
        className: cls.name,
        superName: file.superName,
        methodName: m.name,
        access: m.access,
        major: file.major,
      };
      p = { input, structure: checkStructure(input, WORK_BUDGET) };
    }
    let asked = '';
    for (;;) {
      // the flow writes the structural answer's `starts`: each run is given its own copy
      const structure = p.structure.ok ? { ...p.structure, starts: p.structure.starts.slice() } : p.structure;
      const { verdict } = verifyCodeCounted(p.input, loaderFacts(jvm, cls), structure);
      if (verdict.ok === 'load') {
        // a load that left the name unloaded (the loader gave no class of that name) would ask for it for ever: the
        // class cannot be had, as when the load fails
        if (verdict.className === asked) throw new PendingThrow('java/lang/NoClassDefFoundError', verdict.className);
        asked = verdict.className;
        pending.set(m, p);
        // throws LoadPending when the loader runs Java code, NoClassDefFoundError (a JavaThrowable) when it fails
        jvm.loader.resolveIn(cls.loader, verdict.className);
        continue;
      }
      pending.delete(m);
      jvm.noteVerified(code.code.length);
      if (verdict.ok) {
        m.retTargets = verdict.retTargets;
        m.verdict = true;
        return;
      }
      m.verdict = verdict.reason;
      refusals.set(m, {
        cls: verdict.format === true ? 'java/lang/ClassFormatError' : 'java/lang/VerifyError',
        message: `${verdict.reason} at pc ${verdict.pc} of ${externalName(cls.name)}.${m.name}${m.desc}: ${verdict.detail}`,
      });
      if (jvm.refuse({ kind: 'verify', reason: verdict.reason, classHash: classHash(cls) })) throw refusal(m);
      return;
    }
  } catch (e) {
    if (e instanceof LoadPending) {
      if (jvm.verify === 'on') throw e;
      // under `count` a load the loader fails once its Java code has run is a class the method cannot have: the load
      // completes either way, and the call made again finds the verdict
      throw new LoadPending(andThen(e.work, () => undefined, () => (missingClass(jvm, m), undefined)));
    }
    if (e instanceof JavaThrowable || e instanceof PendingThrow) {
      // a class that cannot be loaded, or a catch type's resolution refused: under `on`, what it threw and no verdict,
      // so that the next call tries again; under `count` the method runs as under `off` from now on, counted when a
      // class could not be had (any other error, a catch type that is no Class constant, is what `off` meets too,
      // at the handler search, and is not a verifier's refusal)
      pending.delete(m);
      if (jvm.verify === 'count') {
        if (noClass(e)) missingClass(jvm, m);
        else m.verdict = true;
        return;
      }
    }
    throw e;
  }
}

/** The error a refused method throws when it is called. */
function refusal(m: JMethod): PendingThrow {
  const r = refusals.get(m);
  return r === undefined ? new PendingThrow('java/lang/VerifyError', `${String(m.verdict)} in ${externalName(m.cls.name)}.${m.name}${m.desc}`) : new PendingThrow(r.cls, r.message);
}

/**
 * Whether `m` may run: `verified` has passed it (JMethod.verdict true), or it refused it and the JVM only counts
 * (`count`). The interpreter's quicken asserts it of every method whose frame it starts.
 */
export function isVerified(jvm: Jvm, m: JMethod): boolean {
  const v = m.verdict;
  return v === true || (v !== undefined && jvm.verify !== 'on');
}
