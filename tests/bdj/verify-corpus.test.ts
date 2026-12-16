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
    /** The families whose verdicts later rules give: subroutines, access at resolution, class-level rules, missing classes. */
    const LATER: readonly CaseFamily[] = ['subroutine', 'access', 'class', 'missing'];
    /**
     * The cases of family `valid` whose method is a subroutine (a jsr or jsr_w and its ret): they belong with the
     * subroutine family's rules and are compared with it. Until then the verifier answers `unsupported` for each,
     * which the test below holds it to, so that none of them is passed over unseen.
     */
    const VALID_SUBROUTINES: readonly string[] = [
      'finally-jsr-valid', 'subroutine-nested', 'subroutine-shared', 'subroutine-jsr-w', 'subroutine-local-untouched', 'subroutine-local-untouched-two-types',
    ];
    const later = (c: VerifyCase): boolean => LATER.includes(c.family) || VALID_SUBROUTINES.includes(c.id);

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
          : verdict === 'accept';
        if (!agree) disagreements.push(`${c.id}: HotSpot ${theirs}, ours ${verdict} ${why}`);
      }
      console.log(`verify-corpus: ${compared.length} cases compared (HotSpot / ours): ${JSON.stringify(counts)}`);
      expect(disagreements).toEqual([]);
      expect(compared.length).toBe(cases.length - cases.filter((c) => LATER.includes(c.family)).length - VALID_SUBROUTINES.length);
      expect(compared.length).toBe(182);
    });

    it('answers unsupported for the valid subroutines, and for nothing else it is compared on', () => {
      const cases: VerifyCase[] = JSON.parse(read('cases.json'));
      const unsupported = cases.filter((c) => !LATER.includes(c.family) && /: unsupported: /.test(ours(c).why)).map((c) => c.id);
      expect(unsupported).toEqual([...VALID_SUBROUTINES]);
      expect(cases.filter((c) => VALID_SUBROUTINES.includes(c.id)).every((c) => c.family === 'valid')).toBe(true);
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
        expect(cases.length).toBe(24);
      } finally {
        jvm.dispose();
      }
    }, 120_000);
  }
});
