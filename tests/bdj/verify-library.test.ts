/*
 * Original code for Seikou: the class library under the bytecode verifier. Every method with code of every linkable
 * class of the three jars must be accepted, by the build-time rule for the classes the trimmed library cannot link
 * (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, 7.4: such a class has no instances, so a value of
 * its type is null), and ours must accept whatever HotSpot was recorded accepting. Written from the Java Virtual Machine Specification, Java SE 8; HotSpot is only a black box
 * whose answers are recorded.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseClassFile } from '@seikou/bdj/jvm/classfile';
import { jarFacts, verifyInputOf } from '@seikou/bdj/jvm/verify/facts';
import { WORK_BUDGET, verifyCodeCounted } from '@seikou/bdj/jvm/verify/flow';
import { ZipArchive } from '@seikou/bdj/jvm/zip';

const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
/** The jars in the boot class path's order (runtime.ts): a name both libbluray's jar and rt-bdj.jar hold is libbluray's. */
const JARS = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'] as const;
/** Methods with code in each jar, as section 4 of the design measured them. */
const METHODS: Readonly<Record<(typeof JARS)[number], number>> = { 'libbluray-j2se.jar': 3989, 'libbluray-awt-j2se.jar': 527, 'rt-bdj.jar': 27604 };

describe('the class library under the verifier', () => {
  const jars = JARS.map((j) => new Uint8Array(readFileSync(lib + j)));
  const facts = jarFacts(jars);
  const hotspot: { accepted: number; refused: string[]; shadowed: string[] } = JSON.parse(readFileSync(fileURLToPath(new URL('./verify/hotspot-library.json', import.meta.url)), 'utf8'));

  /** The bytes of the class file the jars hold under a name; null when none does. */
  const held = (name: string): Uint8Array | null => {
    for (const jar of jars) {
      const zip = ZipArchive.open(jar);
      if (zip.entries.has(`${name}.class`)) return zip.read(`${name}.class`);
    }
    return null;
  };

  /** Every class file of every jar, verified method by method. */
  const run = (): {
    classes: number; accepted: number; skipped: number; unlinkable: string[]; refused: string[]; acceptedClasses: Set<string>; perJar: number[]; reasons: Record<string, number>; maxWork: number;
  } => {
    let maxWork = 0;
    let classes = 0;
    let accepted = 0;
    let skipped = 0;
    const unlinkable: string[] = [];
    const refused: string[] = [];
    const reasons: Record<string, number> = {};
    const acceptedClasses = new Set<string>();
    const perJar: number[] = [];
    jars.forEach((jar, j) => {
      const zip = ZipArchive.open(jar);
      let methods = 0;
      for (const entry of zip.names) {
        if (!entry.endsWith('.class')) continue;
        const cf = parseClassFile(zip.read(entry)!);
        classes++;
        const inputs = cf.methods.map((m) => verifyInputOf(cf, m)).filter((i) => i !== null);
        methods += inputs.length;
        if (facts.unlinkable(cf.name)) {
          unlinkable.push(`${JARS[j]}: ${cf.name}`);
          skipped += inputs.length;
          continue;
        }
        let whole = true;
        for (const input of inputs) {
          const counted = verifyCodeCounted(input, facts);
          const v = counted.verdict;
          maxWork = Math.max(maxWork, counted.work);
          if (v.ok === true) {
            accepted++;
            continue;
          }
          whole = false;
          const reason = v.ok === 'load' ? 'load' : v.reason;
          reasons[reason] = (reasons[reason] ?? 0) + 1;
          refused.push(`${JARS[j]}: ${cf.name}.${input.methodName}${input.desc} ${v.ok === 'load' ? `load ${v.className}` : `pc ${v.pc}: ${v.reason}: ${v.detail}`}`);
        }
        if (whole) acceptedClasses.add(`${j}:${cf.name}`);
      }
      perJar.push(methods);
    });
    return { classes, accepted, skipped, unlinkable, refused, acceptedClasses, perJar, reasons, maxWork };
  };

  const result = run();

  it('accepts every method with code of every linkable class', () => {
    console.log(
      `verify-library: ${result.classes} classes, ${result.accepted} methods accepted, ${result.refused.length} refused ${JSON.stringify(result.reasons)}, ` +
        `${result.unlinkable.length} unlinkable classes with ${result.skipped} methods, ${facts.missing.size} missing classes named`,
    );
    expect(result.refused).toEqual([]);
    expect(result.perJar).toEqual(JARS.map((j) => METHODS[j]));
    expect({ accepted: result.accepted, skipped: result.skipped }).toEqual({ accepted: 31693, skipped: 427 });
    expect(result.accepted + result.skipped).toBe(27604 + 3989 + 527);
  });

  it('needs at most 95,784 units of work for a method, 175 times under the budget', () => {
    expect(result.maxWork).toBe(95784);
    expect(Math.floor(WORK_BUDGET / result.maxWork)).toBe(175);
  });

  it('names 793 classes the jars do not hold', () => {
    expect(facts.missing.size).toBe(793);
  });

  it('skips only classes whose superclass or interface cannot be linked, and treats each as a class with no instances', () => {
    for (const u of result.unlinkable) expect(facts.lookup(u.slice(u.indexOf(': ') + 2)), u).toMatchObject({ opaque: true });
    for (const u of result.unlinkable) {
      const name = u.slice(u.indexOf(': ') + 2);
      const cf = parseClassFile(ZipArchive.open(jars[JARS.findIndex((j) => u.startsWith(j))]!).read(`${name}.class`)!);
      const lacking = [cf.superName, ...cf.interfaces].filter((s): s is string => s !== null && facts.unlinkable(s));
      expect(lacking.length, u).toBeGreaterThan(0);
      // the chain of unlinkable supertypes ends at a name no jar holds: a circular chain would never reach one
      let at = lacking[0]!;
      for (let steps = 0; held(at); steps++) {
        expect(steps, u).toBeLessThan(64);
        const above = parseClassFile(held(at)!);
        at = [above.superName, ...above.interfaces].find((s): s is string => s !== null && facts.unlinkable(s)) ?? '';
        expect(at, u).not.toBe('');
      }
      expect(facts.missing.has(at) || !held(at), u).toBe(true);
    }
    expect(new Set(result.unlinkable).size).toBe(result.unlinkable.length);
    expect({ classes: result.unlinkable.length, methods: result.skipped }).toEqual({ classes: 90, methods: 427 });
  });

  it('accepts every class HotSpot was recorded accepting', () => {
    // HotSpot linked and accepted every class of the three jars but the ones another jar's copy shadows on its class
    // path (recorded by name); it cannot link what the trimmed library cannot, which HotSpot verified against the full
    // JDK's classes. So: every class file is HotSpot's accepted set, less the shadowed copies; ours must accept each
    // of them that links here.
    expect(hotspot.refused).toEqual([]);
    expect(hotspot.accepted + hotspot.shadowed.length).toBe(result.classes);
    const shadowed = new Set(hotspot.shadowed.map((n) => `0:${n.replaceAll('.', '/')}`));
    let theirs = 0;
    const lost: string[] = [];
    jars.forEach((jar, j) => {
      for (const entry of ZipArchive.open(jar).names) {
        if (!entry.endsWith('.class')) continue;
        const name = entry.slice(0, -6);
        if (shadowed.has(`${j}:${name}`)) continue;
        theirs++;
        if (!result.acceptedClasses.has(`${j}:${name}`) && !facts.unlinkable(name)) lost.push(`${JARS[j]}: ${name}`);
      }
    });
    expect(theirs).toBe(hotspot.accepted);
    expect(lost).toEqual([]);
    expect(result.acceptedClasses.size + result.unlinkable.length).toBe(result.classes);
  });
});

describe('the class library at run time', () => {
  it('is never verified, nor given the structural check, when a disc starts (disc-bdj)', async () => {
    const { verifiedProfile } = await import('@seikou/bdj/jvm/verify/verified');
    const { checkedMethods } = await import('@seikou/bdj/jvm/native/tables');
    const { replayBdj } = await import('./replay');
    const before = { trusted: verifiedProfile.trusted.calls, boot: verifiedProfile.boot.calls, other: verifiedProfile.other.calls, checked: checkedMethods.boot };
    verifiedProfile.on = true;
    try {
      const { trace } = await replayBdj('fixtures/synthetic/disc-bdj', { until: 'selectPlaylistN' });
      expect(trace.some((e) => e.call === 'selectPlaylistN')).toBe(true);
    } finally {
      verifiedProfile.on = false;
    }
    // the library's methods ran (trusted, answered at once), the disc's were verified, none of the library's was
    expect(verifiedProfile.trusted.calls - before.trusted).toBeGreaterThan(1000);
    expect(verifiedProfile.other.calls - before.other).toBeGreaterThan(0);
    expect(verifiedProfile.boot.calls - before.boot).toBe(0);
    expect(checkedMethods.boot - before.checked).toBe(0);
  }, 120_000);
});
