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
 * them either).
 */

import { PendingThrow, resolveClass } from '../interpreter';
import type { Jvm } from '../jvm';
import { LoadPending, classHash, externalName, type JMethod } from '../loader';
import { checkStructure } from '../native/code-check';
import { tableHandlerResolved } from '../native/tables';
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
 *   next call tries again; under `count` the method runs as it always did;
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

/** The verification itself, for a method of a class the verifier does not trust. */
function run(jvm: Jvm, m: JMethod): void {
  const cls = m.cls;
  const code = m.code!;
  const file = cls.file!;
  try {
    // every catch type first, as a class reference of the class (its access checked, its loader's answer recorded)
    // (the block's copy of the exception table, when the method's code is written there already, learns each class)
    code.handlers.forEach((h, i) => {
      if (h.catchType === 0) return;
      const type = resolveClass(jvm, cls, h.catchType);
      if (jvm.tables !== undefined) tableHandlerResolved(m, i, type);
    });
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
        // a load that left the name unloaded would ask for it for ever
        if (verdict.className === asked) throw new Error(`the verifier asked for ${verdict.className} again after it was loaded`);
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
    if (e instanceof LoadPending) throw e;
    if (e instanceof JavaThrowable || e instanceof PendingThrow) {
      // a class that cannot be loaded, or a catch type's resolution refused: under `on`, what it threw and no verdict,
      // so that the next call tries again; under `count` the method runs as it always did, from now on without asking
      pending.delete(m);
      if (jvm.verify === 'count') {
        m.verdict = true;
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
