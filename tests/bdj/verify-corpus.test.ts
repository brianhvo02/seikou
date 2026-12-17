/*
 * Original code for Seikou: the verifier's corpus against HotSpot (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md,
 * section 8). The committed class files are what scripts/make-verify-corpus.ts generates, HotSpot's recorded verdicts
 * (tools/bdj-classlib/oracle.sh) cover every case, and they were recorded for these very bytes. Written from the Java
 * Virtual Machine Specification, Java SE 8; HotSpot is only a black box whose answers are recorded.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseClassFile, type ClassFile } from '@seikou/bdj/jvm/classfile';
import { jarFacts, verifyInputOf } from '@seikou/bdj/jvm/verify/facts';
import { verifyCode } from '@seikou/bdj/jvm/verify/flow';
import type { VerifyVerdict } from '@seikou/bdj/jvm/verify/types';
import { casesJson, verifyCorpus, type CaseFamily, type VerifyCase } from '../../scripts/make-verify-corpus';
import { classHash } from '../../tools/bdj-library/classes';
import { storedZip } from '../helpers/jvm-asm';

const dir = fileURLToPath(new URL('./verify/', import.meta.url));
const read = (rel: string): string => readFileSync(dir + rel, 'utf8');
const VERDICTS = new Set(['accept', 'java.lang.VerifyError', 'java.lang.NoClassDefFoundError', 'java.lang.ClassFormatError', 'java.lang.IllegalAccessError', 'java.lang.IncompatibleClassChangeError', 'java.lang.LinkageError']);

describe('the verifier corpus', () => {
  const corpus = verifyCorpus();

  it('is committed as the script generates it, byte for byte', () => {
    expect(read('cases.json')).toBe(casesJson(corpus.cases));
    const committed = readdirSync(dir + 'corpus').filter((f) => f.endsWith('.class')).sort();
    expect(committed).toEqual([...corpus.files.keys()].sort());
    for (const [name, bytes] of corpus.files) {
      expect(new Uint8Array(readFileSync(dir + 'corpus/' + name)), name).toEqual(bytes);
    }
  });

  it('has unique ids, one class file per case, and at least 30 valid methods', () => {
    const cases: VerifyCase[] = JSON.parse(read('cases.json'));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.file)).size).toBe(cases.length);
    for (const c of cases) for (const n of c.needs ?? []) expect(existsSync(dir + 'corpus/' + n), n).toBe(true);
    expect(cases.filter((c) => c.family === 'valid').length).toBeGreaterThanOrEqual(30);
  });

  it('has HotSpot\'s verdict for every case and no other', () => {
    const cases: VerifyCase[] = JSON.parse(read('cases.json'));
    const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
    expect(Object.keys(hotspot).sort()).toEqual(cases.map((c) => c.id).sort());
    for (const [id, v] of Object.entries(hotspot)) expect(VERDICTS.has(v), `${id}: ${v}`).toBe(true);
  });

  it('has its verdicts recorded for the committed bytes', () => {
    // hotspot-hashes.json is written by the oracle from the files it judged: a class file changed since is unjudged
    const judged: Record<string, string> = JSON.parse(read('hotspot-hashes.json'));
    const committed = readdirSync(dir + 'corpus').filter((f) => f.endsWith('.class')).sort();
    expect(Object.keys(judged).sort()).toEqual(committed);
    for (const f of committed) expect(classHash(new Uint8Array(readFileSync(dir + 'corpus/' + f))), f).toBe(judged[f]);
  });

  it('records the verdicts the corpus is built around', () => {
    const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
    expect(hotspot).toMatchObject({
      'int-as-reference': 'java.lang.VerifyError',
      'ret-through-int': 'java.lang.VerifyError',
      'missing-class-run': 'java.lang.NoClassDefFoundError',
      'private-field-read': 'java.lang.IllegalAccessError',
      'methodref-names-interface': 'java.lang.IncompatibleClassChangeError',
      'finally-jsr-valid': 'accept',
      // the subroutine rules are held to these: what HotSpot refuses and the proof alone would not
      'subroutine-two-rets': 'java.lang.VerifyError',
      'subroutine-ret-two-levels-and-own': 'java.lang.VerifyError',
      'subroutine-called-from-two-levels': 'java.lang.VerifyError',
      'subroutine-without-ret-called-from-two-levels': 'accept',
      'subroutine-local-read-two-classes': 'java.lang.VerifyError',
      'new-across-subroutine-on-stack': 'java.lang.VerifyError',
      'new-in-local-read-by-subroutine': 'java.lang.VerifyError',
      'merge-stack-int-and-reference-unused': 'java.lang.VerifyError',
      // and what it accepts that a narrower rule would refuse
      'subroutine-called-again-after-leaving': 'accept',
      'subroutine-called-after-leaving-another': 'accept',
      'subroutine-address-on-stack-across-inner': 'accept',
      'stale-address-stored-after-return': 'accept',
      'subroutine-ret-two-levels': 'accept',
    });
  });

  it('has every valid case accepted by HotSpot', () => {
    const cases: VerifyCase[] = JSON.parse(read('cases.json'));
    const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
    expect(cases.filter((c) => c.family === 'valid' && hotspot[c.id] !== 'accept').map((c) => `${c.id}: ${hotspot[c.id]}`)).toEqual([]);
  });

  describe('against the verifier', () => {
    const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
    // the boot class path's order (runtime.ts)
    const library = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));
    /** The families whose verdicts later rules give: access at resolution, class-level rules, missing classes. */
    const LATER: readonly CaseFamily[] = ['access', 'class', 'missing'];
    /**
     * Cases HotSpot accepts and the verifier refuses on purpose, one by one, each with the reason it is refused for:
     * a shape whose safety the subroutine rules do not prove. A case the verifier accepts and HotSpot refuses is
     * never listed: it fails the comparison, whatever it is.
     */
    const REFUSED_ON_PURPOSE: Readonly<Record<string, string>> = {};
    /**
     * The cases HotSpot answers with a plain LinkageError ("Illegal class file encountered"), and our verdict on each.
     * Its verifier passed them; a later pass of its own over methods with a jsr did not. Every one is about code no
     * execution reaches and neither verifier follows: with that code replaced by `return`, HotSpot accepts (measured
     * over a thousand generated programs). Accepting them is right; the one refused is a jsr as the last instruction
     * of the code, which the structural check refuses wherever it is.
     */
    const LATER_PASS: Readonly<Record<string, 'accept' | 'refuse'>> = {
      'jsr-unreached-major-49': 'refuse',
      'unreached-handler-falls-into-subroutine': 'accept',
      'unreached-after-jsr-that-never-returns': 'accept',
    };
    /**
     * Cases of the family `class` the verifier answers already: a class or a superclass named as an array type, which
     * it refuses as `structure` because `this` would be an array. HotSpot calls each class file malformed, so they
     * are compared by the rule for malformed class files, like any other.
     */
    const CLASS_NAMES: readonly string[] = ['class-named-int-array', 'class-named-object-array', 'superclass-named-array'];
    const later = (c: VerifyCase): boolean => LATER.includes(c.family) && !CLASS_NAMES.includes(c.id);

    /**
     * Our verdict on a case as HotSpot's is recorded: the case's class is verified whole, every method with code,
     * since HotSpot verifies a class when it links it. `format` is a class file that cannot be parsed.
     */
    function ours(c: VerifyCase): { verdict: 'accept' | 'refuse' | 'format'; why: string } {
      const own = [c.file, ...(c.needs ?? [])].map((f) => new Uint8Array(readFileSync(dir + 'corpus/' + f)));
      let cf: ClassFile;
      try {
        cf = parseClassFile(own[0]!);
      } catch (e) {
        return { verdict: 'format', why: String(e) };
      }
      const entries = own.map((b, i) => [`${i === 0 ? cf.name : parseClassFile(b).name}.class`, b] as const);
      const facts = jarFacts([storedZip(entries), ...library]);
      for (const m of cf.methods) {
        const input = verifyInputOf(cf, m);
        if (input === null) continue;
        const v: VerifyVerdict = verifyCode(input, facts);
        if (v.ok === 'load') throw new Error(`${c.id}: jar facts never ask for a load`);
        if (!v.ok) return { verdict: 'refuse', why: `${m.name} pc ${v.pc}: ${v.reason}: ${v.detail}` };
      }
      return { verdict: 'accept', why: '' };
    }

    it('agrees with HotSpot on every case of the rules built so far, with no exception', () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
      const compared = cases.filter((c) => !later(c));
      const disagreements: string[] = [];
      const counts: Record<string, number> = {};
      for (const c of compared) {
        const theirs = hotspot[c.id]!;
        const { verdict, why } = ours(c);
        counts[`${theirs.replace('java.lang.', '')} / ${verdict}`] = (counts[`${theirs.replace('java.lang.', '')} / ${verdict}`] ?? 0) + 1;
        // accepted by both; refused by both; a malformed class file is refused by ours as well (by the parser or the
        // structural check); any other error is thrown where HotSpot resolves a member, after its verifier accepted
        // the class, so ours accepts it too (the access rules at resolution are compared with their own family)
        const agree =
          theirs === 'accept' ? verdict === 'accept'
          : theirs === 'java.lang.VerifyError' ? verdict === 'refuse'
          : theirs === 'java.lang.ClassFormatError' ? verdict !== 'accept'
          : theirs === 'java.lang.LinkageError' ? LATER_PASS[c.id] === verdict
          : verdict === 'accept';
        const onPurpose = REFUSED_ON_PURPOSE[c.id];
        if (onPurpose !== undefined) {
          // listed: HotSpot accepts it and ours refuses it, for the reason listed and no other
          if (theirs !== 'accept' || verdict !== 'refuse' || !new RegExp(`^\\S+ pc \\d+: ${onPurpose}: `).test(why)) disagreements.push(`${c.id}: listed as refused on purpose for ${onPurpose}; HotSpot ${theirs}, ours ${verdict} ${why}`);
          continue;
        }
        if (!agree) disagreements.push(`${c.id}: HotSpot ${theirs}, ours ${verdict} ${why}`);
      }
      console.log(`verify-corpus: ${compared.length} cases compared (HotSpot / ours): ${JSON.stringify(counts)}`);
      expect(disagreements).toEqual([]);
      expect(compared.length).toBe(cases.length - cases.filter((c) => LATER.includes(c.family)).length + CLASS_NAMES.length);
      expect(compared.length).toBe(467);
      expect(compared.filter((c) => hotspot[c.id] === 'java.lang.LinkageError').map((c) => c.id).sort()).toEqual(Object.keys(LATER_PASS).sort());
    });

    it('answers unsupported for no case it is compared on', () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      expect(cases.filter((c) => !later(c) && /: unsupported: /.test(ours(c).why)).map((c) => c.id)).toEqual([]);
    });

    it('refuses each class file HotSpot calls malformed as structure', () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
      const malformed = cases.filter((c) => !later(c) && hotspot[c.id] === 'java.lang.ClassFormatError');
      expect(malformed.map((c) => c.id).sort()).toEqual([
        'class-named-int-array', 'class-named-object-array', 'code-length-zero', 'handler-empty-range', 'handler-entry-at-zero-reached-range',
        'handler-entry-at-zero-unreached-range', 'handler-entry-at-zero-unreached-range-major-45', 'handler-entry-at-zero-unreached-range-pops',
        'handler-entry-mid-instruction', 'max-locals-below-arguments', 'superclass-named-array',
      ]);
      for (const c of malformed) {
        const { verdict, why } = ours(c);
        expect(verdict, c.id).toBe('refuse');
        expect(why, c.id).toMatch(/^\S+ pc \d+: structure: /);
      }
    });

    it('lists no case as refused on purpose that is not one, and refuses each subroutine case for its own reason', () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      expect(Object.keys(REFUSED_ON_PURPOSE).filter((id) => !cases.some((c) => c.id === id))).toEqual([]);
      const why = (id: string): string => ours(cases.find((c) => c.id === id)!).why.replace(/^\S+ pc \d+: ([a-z-]+):.*$/, '$1');
      const expected: Readonly<Record<string, string>> = {
        'jsr-version-51': 'jsr-version',
        'ret-through-int': 'return-address',
        'ret-address-loaded': 'wrong-type',
        'ret-without-jsr': 'return-address',
        'subroutine-two-rets': 'subroutine',
        'subroutine-ret-two-levels-and-own': 'subroutine',
        'subroutine-called-from-two-levels': 'return-address',
        'two-levels-outer-called-first': 'return-address',
        'two-levels-outer-address-on-stack': 'stack-merge',
        'three-levels-and-two-all-ret': 'return-address',
        'three-levels-and-two-middle-rets': 'return-address',
        'three-levels-and-two-inner-rets-middle': 'return-address',
        'address-two-subroutines-meet-on-stack': 'stack-merge',
        'address-meets-inner-subroutines-on-stack': 'stack-merge',
        'address-after-return-meets-another-on-stack': 'stack-merge',
        'address-loop-to-entry-with-another': 'stack-merge',
        'recursion-third-call-branched-to': 'recursive-jsr',
        'recursion-loop-two-calls-then-branched-to': 'recursive-jsr',
        'recursion-loops-then-branched-to': 'recursive-jsr',
        'recursion-one-loop-then-branched-to': 'recursive-jsr',
        'recursion-two-branches-then-branched-to': 'recursive-jsr',
        'recursion-subroutine-first-three-calls': 'recursive-jsr',
        'recursion-target-low-reached-after-two-calls': 'recursive-jsr',
        'recursion-subroutine-first-call-goto-around': 'recursive-jsr',
        'recursion-self-call': 'recursive-jsr',
        'recursion-through-handler-inside': 'recursive-jsr',
        'new-twice-through-untouched-copy': 'wrong-type',
        'null-then-unusable-slot': 'stack-merge',
        'unusable-slot-over-one-that-widens': 'stack-merge',
        'unusable-slot-over-one-that-widens-no-ret': 'stack-merge',
        'unusable-slot-under-load-that-widens': 'stack-merge',
        'unusable-slot-handler-widens-under': 'stack-merge',
        'unusable-slot-over-string-then-interface': 'stack-merge',
        'constructor-this-on-stack-at-two-calls': 'stack-merge',
        'unusable-slot-meets-null-after-return': 'stack-merge',
        'new-used-through-untouched-copy': 'wrong-type',
        'new-read-by-subroutine-leaving-path': 'wrong-type',
        'new-read-after-ret-branch': 'wrong-type',
        'new-site-looped-from-subroutine-copied': 'wrong-type',
        'new-site-looped-from-subroutine-read': 'wrong-type',
        'new-on-stack-at-jsr-no-ret-initialised': 'wrong-type',
        'new-on-stack-at-ret-initialised': 'wrong-type',
        'new-in-local-by-subroutine-initialised-after': 'wrong-type',
        'subroutine-recursive': 'recursive-jsr',
        'subroutine-local-touched': 'wrong-type',
        'subroutine-local-read-two-classes': 'not-assignable',
        'subroutine-handler-across-rets': 'return-address',
        'stale-address-in-local': 'return-address',
        'stale-address-on-stack': 'return-address',
        'stale-address-by-dup': 'return-address',
        'stale-address-through-handler': 'return-address',
        'stale-address-copy-after-return': 'return-address',
        'stale-address-in-another-subroutine': 'return-address',
        'stale-address-merged-with-null': 'return-address',
        'new-across-subroutine-on-stack': 'wrong-type',
        'new-on-stack-into-subroutine-without-ret': 'wrong-type',
        'new-initialised-by-subroutine': 'wrong-type',
        'new-in-local-read-by-subroutine': 'wrong-type',
        'subroutine-sites-different-depths': 'stack-merge',
        'subroutine-sites-different-stack-types': 'stack-merge',
        'merge-stack-int-and-reference-unused': 'stack-merge',
        'merge-stack-int-and-float-unused': 'stack-merge',
        'merge-stack-long-and-two-ints-unused': 'stack-merge',
        'merge-stack-two-news-unused': 'stack-merge',
        'merge-stack-new-and-null-unused': 'stack-merge',
        'merge-stack-depths-differ-in-loop': 'stack-merge',
      };
      expect(Object.fromEntries(Object.keys(expected).map((id) => [id, why(id)]))).toEqual(expected);
    });

    it('refuses the cases the corpus is built around for the reason each was written for', () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      const why = (id: string): string => ours(cases.find((c) => c.id === id)!).why.replace(/^\S+ pc \d+: ([a-z-]+):.*$/, '$1');
      expect({
        'int-as-reference': why('int-as-reference'),
        'wrong-class-invokevirtual': why('wrong-class-invokevirtual'),
        'new-used-before-init': why('new-used-before-init'),
        'constructor-without-super': why('constructor-without-super'),
        'ireturn-from-void': why('ireturn-from-void'),
        'areturn-wrong-class': why('areturn-wrong-class'),
        'stack-underflow': why('stack-underflow'),
        'stack-overflow': why('stack-overflow'),
        'merge-different-depths': why('merge-different-depths'),
        'local-out-of-range': why('local-out-of-range'),
        'handler-catch-type-not-throwable': why('handler-catch-type-not-throwable'),
        'protected-field-other-receiver': why('protected-field-other-receiver'),
      }).toEqual({
        'int-as-reference': 'wrong-type',
        'wrong-class-invokevirtual': 'not-assignable',
        'new-used-before-init': 'uninitialised',
        'constructor-without-super': 'constructor',
        'ireturn-from-void': 'return-kind',
        'areturn-wrong-class': 'return-type',
        'stack-underflow': 'stack-underflow',
        'stack-overflow': 'stack-overflow',
        'merge-different-depths': 'stack-merge',
        'local-out-of-range': 'structure',
        'handler-catch-type-not-throwable': 'handler-type',
        'protected-field-other-receiver': 'protected',
      });
    });
  });
});

describe('the corpus\'s rules of resolution and linking, in a running JVM that verifies', () => {
  const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
  const library = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));
  /** The families whose verdicts are rules of resolution and linking, and the protected case HotSpot refuses at resolution. */
  const ruled = (c: VerifyCase): boolean => c.family === 'access' || c.family === 'class' || c.id === 'protected-not-subclass';

  /**
   * Our verdict on a case as the oracle's is taken: the bytecode verifier's first (VerifyError, as HotSpot refuses a
   * class at link), then the case run in a JVM with `verify: 'on'`, as the oracle runs it: the first LinkageError
   * thrown, or accept.
   */
  async function verdict(jvm: import('@seikou/bdj/jvm/jvm').Jvm, c: VerifyCase): Promise<string> {
    const { runCorpusCase } = await import('../helpers/bdj-modes');
    const own = [c.file, ...(c.needs ?? [])].map((f) => new Uint8Array(readFileSync(dir + 'corpus/' + f)));
    let cf: ClassFile | null = null;
    try {
      cf = parseClassFile(own[0]!);
    } catch {
      // a class file the parser refuses is the loader's ClassFormatError, met when the case runs
    }
    if (cf !== null) {
      const facts = jarFacts([storedZip(own.map((b) => [`${parseClassFile(b).name}.class`, b] as const)), ...library]);
      for (const m of cf.methods) {
        const input = verifyInputOf(cf, m);
        if (input === null) continue;
        const v = verifyCode(input, facts);
        if (v.ok === false && v.reason !== 'structure') return 'java.lang.VerifyError';
      }
    }
    const outcome = await runCorpusCase(jvm, own, c.method);
    if (outcome.startsWith('fatal')) return outcome;
    const thrown = outcome.startsWith('ok ') ? null : jvm.loader.loadBoot(outcome.replace(/\./g, '/'));
    return thrown !== null && thrown.isSubclassOf(jvm.bootClass('java/lang/LinkageError')) ? outcome : 'accept';
  }

  for (const mode of ['typescript', 'loop'] as const) {
    it(`agrees with HotSpot on every case, by the class of the error (${mode})`, async () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json')).filter(ruled);
      const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
      // imported here, so that the file's head stays as it was
      const { jvmInMode } = await import('../helpers/bdj-modes');
      const jvm = jvmInMode(mode, {
        bootJars: library,
        nowMs: () => Date.now(),
        setTimer: (ms, fn) => {
          const id = setTimeout(fn, ms);
          return () => clearTimeout(id);
        },
        stdout: () => {},
        stderr: () => {},
        heapBytes: { initial: 32 << 20, max: 96 << 20 },
        verify: 'on',
      });
      try {
        await jvm.boot();
        const disagreements: string[] = [];
        const counts: Record<string, number> = {};
        for (const c of cases) {
          const ours = await verdict(jvm, c);
          counts[ours] = (counts[ours] ?? 0) + 1;
          if (ours !== hotspot[c.id]) disagreements.push(`${c.id}: HotSpot ${hotspot[c.id]}, ours ${ours}`);
        }
        console.log(`verify-corpus at run time (${mode}): ${cases.length} cases: ${JSON.stringify(counts)}`);
        expect(disagreements).toEqual([]);
        expect(cases.length).toBe(27);
      } finally {
        jvm.dispose();
      }
    }, 120_000);
  }
});

/** The cases HotSpot answers with a plain LinkageError, and our verdict on each (as LATER_PASS above). */
const LIVE_LATER_PASS: Readonly<Record<string, 'accept' | 'refuse'>> = {
  'jsr-unreached-major-49': 'refuse',
  'unreached-handler-falls-into-subroutine': 'accept',
  'unreached-after-jsr-that-never-returns': 'accept',
};

describe('the whole corpus, live: each case\'s class loaded and its method called in a JVM that verifies', () => {
  const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
  const library = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(lib + j)));

  for (const mode of ['typescript', 'loop'] as const) {
    it(`throws the class of error HotSpot throws, or none, for every case (${mode})`, async () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
      const { jvmInMode, runCorpusCase } = await import('../helpers/bdj-modes');
      const jvm = jvmInMode(mode, {
        bootJars: library,
        nowMs: () => Date.now(),
        setTimer: (ms, fn) => {
          const id = setTimeout(fn, ms);
          return () => clearTimeout(id);
        },
        stdout: () => {},
        stderr: () => {},
        heapBytes: { initial: 32 << 20, max: 128 << 20 },
        verify: 'on',
      });
      try {
        await jvm.boot();
        const linkage = jvm.bootClass('java/lang/LinkageError');
        const disagreements: string[] = [];
        const counts: Record<string, number> = {};
        for (const c of cases) {
          const own = [c.file, ...(c.needs ?? [])].map((f) => new Uint8Array(readFileSync(dir + 'corpus/' + f)));
          const outcome = await runCorpusCase(jvm, own, c.method);
          // what the oracle records: the first LinkageError the case throws, or accept (an exception of another kind
          // is the method's own doing, after its class was linked)
          const thrown = outcome.startsWith('ok ') || outcome.startsWith('fatal') ? null : jvm.loader.loadBoot(outcome.replace(/\./g, '/'));
          const ours = outcome.startsWith('fatal') ? outcome : thrown !== null && thrown.isSubclassOf(linkage) ? outcome : 'accept';
          counts[ours] = (counts[ours] ?? 0) + 1;
          // HotSpot's plain LinkageError comes from a later pass of its own over code with a jsr, which no execution
          // reaches: judged as the comparison above judges it (accepted, or the one jsr at the code's end refused)
          const later = LIVE_LATER_PASS[c.id];
          const agree = later !== undefined ? ours === (later === 'accept' ? 'accept' : 'java.lang.VerifyError') : ours === hotspot[c.id];
          if (!agree) disagreements.push(`${c.id}: HotSpot ${hotspot[c.id]}, ours ${ours}`);
        }
        console.log(`verify-corpus live (${mode}): ${cases.length} cases: ${JSON.stringify(counts)}`);
        expect(disagreements).toEqual([]);
      } finally {
        jvm.dispose();
      }
    }, 300_000);
  }
});
