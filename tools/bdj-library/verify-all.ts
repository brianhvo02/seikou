/*
 * Original code for Seikou: the bytecode verifier run over every class of the BD-J library copies, counted.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/**
 * npm run bdj-library:verify
 *
 * Runs the verifier (packages/bdj/src/jvm/verify/flow.ts) over every method with code of every class file of the
 * library copies ($BDJ_LIBRARY_DIR/discs/*, every `.jar` under each disc, BACKUP included), and writes what it found
 * to $BDJ_LIBRARY_DIR/verify.md (and prints it), and each refused class with its disc to
 * $BDJ_LIBRARY_DIR/verify-refused.tsv, for HotSpot's verdicts (tools/bdj-classlib/oracle.sh discs). A class's names are resolved as its loader would find them from the
 * disc's jars and the class library alone: its own jar first, then the disc's other jars in path order, then the
 * three class-library jars (`jarFacts`). A method whose verification needs a class neither holds, or one the jars
 * cannot link, is refused as `missing-class` and counted apart: at run time its loader's answer decides it. A class
 * file met again (by `classHash`, on this disc or another) is not verified again; its first verdicts count for every
 * disc it is on.
 *
 * Privacy: the report holds disc ids, class hashes, reason codes and counts only, never a disc, file, class or method
 * name; a class or jar that cannot be read is counted, never named.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClassFile, type ClassFile } from '@seikou/bdj/jvm/classfile';
import { jarFacts, verifyInputOf, type JarFacts } from '@seikou/bdj/jvm/verify/facts';
import { verifyCodeCounted, WORK_BUDGET } from '@seikou/bdj/jvm/verify/flow';
import type { ClassFacts, VerifyReason } from '@seikou/bdj/jvm/verify/types';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import { classHash, walkCode } from './classes';
import { libraryDir } from './classify';

/** Why a method is counted as not accepted: the verifier's reason, or a class its verification needed that nothing holds. */
export type RefusalReason = VerifyReason | 'missing-class';

/** The verdict on one method of a class file, by the class's hash and the method's index among the class's methods. */
export interface MethodVerdict {
  readonly classHash: string;
  /** The method's index in the class file's method table. */
  readonly method: number;
  /** null when accepted. */
  readonly reason: RefusalReason | null;
  /** Whether the method has a jsr or jsr_w. */
  readonly jsr: boolean;
  /** The verifier's work for it (WORK_BUDGET's unit). */
  readonly work: number;
  /**
   * For `missing-class`, why the class could not be given: `own-class` when it is the method's own class (a
   * superclass or an interface of it is missing, so the class never links and the method never runs), `absent` when
   * neither the disc's jars nor the class library hold the name, `unlinkable` when one holds it and it cannot link.
   */
  readonly missing?: MissingKind;
}

/** Why a `missing-class` method's class could not be given (MethodVerdict.missing). */
export type MissingKind = 'own-class' | 'absent' | 'unlinkable';

/** What the verifier answered for one disc's class files (each distinct class file once). */
export interface DiscVerdicts {
  /** Methods with code. */
  methods: number;
  accepted: number;
  refused: { readonly classHash: string; readonly method: number; readonly reason: RefusalReason; readonly jsr: boolean; readonly missing?: MissingKind }[];
  /** The methods with a jsr, as `<class hash>:<method index>`, accepted or not. */
  jsr: string[];
  /** Every class file verified or met, by hash, with its number of methods with code. */
  classes: Map<string, number>;
  /** The most work one method needed. */
  maxWork: number;
  /** The methods whose work came within ten times of WORK_BUDGET, as `<class hash>:<method index>` with the work. */
  nearBudget: { readonly key: string; readonly work: number }[];
  /** Jars and class files that could not be read or parsed. */
  unreadable: number;
}

const key = (h: string, m: number): string => `${h}:${m}`;

/** Facts that note the names answered as a class the jars cannot give (opaque). */
interface Noting {
  readonly facts: ClassFacts;
  /** The names answered as opaque since the last `reset`. */
  readonly missed: Set<string>;
  /** Whether the disc's jars or the class library hold a class file under the name. */
  holds(name: string): boolean;
}

function noting(base: JarFacts, zips: readonly ZipArchive[]): Noting {
  const missed = new Set<string>();
  return {
    facts: {
      lookup(name) {
        const info = base.lookup(name);
        if (info !== 'unloaded' && info.opaque) missed.add(name);
        return info;
      },
      protectedIn: (owner, name, desc, field) => base.protectedIn(owner, name, desc, field),
    },
    missed,
    holds: (name) => zips.some((z) => z.entries.has(`${name}.class`)),
  };
}

/** Verifies every method with code of one class file. */
function verifyClass(cf: ClassFile, hash: string, facts: Noting): MethodVerdict[] {
  const out: MethodVerdict[] = [];
  cf.methods.forEach((m, i) => {
    const input = verifyInputOf(cf, m);
    if (input === null) return;
    const jsr = walkCode(input.code).jsr > 0;
    facts.missed.clear();
    const r = verifyCodeCounted(input, facts.facts);
    const v = r.verdict;
    if (facts.missed.size > 0 || v.ok === 'load') {
      const names = [...facts.missed];
      const missing: MissingKind = names.includes(cf.name) ? 'own-class' : names.some((n) => !facts.holds(n)) || v.ok === 'load' ? 'absent' : 'unlinkable';
      out.push({ classHash: hash, method: i, reason: 'missing-class', jsr, work: r.work, missing });
    } else {
      out.push({ classHash: hash, method: i, reason: v.ok === true ? null : v.reason, jsr, work: r.work });
    }
  });
  return out;
}

/**
 * Verifies every method with code of a disc's jars, each class resolved among its own jar first, then the disc's
 * other jars, then `library` (the class-library jars). `cache` keeps each class file's verdicts by hash across calls,
 * so that a class met on an earlier disc is not verified again.
 */
export function verifyDisc(jars: readonly Uint8Array[], library: readonly Uint8Array[], cache: Map<string, MethodVerdict[]> = new Map()): DiscVerdicts {
  const d: DiscVerdicts = { methods: 0, accepted: 0, refused: [], jsr: [], classes: new Map(), maxWork: 0, nearBudget: [], unreadable: 0 };
  const zips: (ZipArchive | null)[] = jars.map((j) => {
    try {
      return ZipArchive.open(j);
    } catch {
      d.unreadable++;
      return null;
    }
  });
  const readable = jars.filter((_, i) => zips[i] !== null);
  let everyZip: ZipArchive[] | null = null;
  zips.forEach((zip, ji) => {
    if (zip === null) return;
    let facts: Noting | null = null;
    const own = jars[ji]!;
    for (const name of zip.names) {
      if (!name.endsWith('.class')) continue;
      let bytes: Uint8Array | null = null;
      try {
        bytes = zip.read(name);
      } catch {
        // counted below
      }
      if (bytes === null) {
        d.unreadable++;
        continue;
      }
      const hash = classHash(bytes);
      if (d.classes.has(hash)) continue;
      let verdicts = cache.get(hash);
      if (verdicts === undefined) {
        let cf: ClassFile;
        try {
          cf = parseClassFile(bytes);
        } catch {
          d.unreadable++;
          d.classes.set(hash, 0);
          continue;
        }
        everyZip ??= [...zips.filter((z) => z !== null), ...library.map((j) => ZipArchive.open(j))];
        facts ??= noting(jarFacts([own, ...readable.filter((j) => j !== own), ...library]), everyZip);
        verdicts = verifyClass(cf, hash, facts);
        cache.set(hash, verdicts);
      }
      d.classes.set(hash, verdicts.length);
      for (const v of verdicts) {
        d.methods++;
        if (v.jsr) d.jsr.push(key(v.classHash, v.method));
        if (v.work > d.maxWork) d.maxWork = v.work;
        if (v.work * 10 >= WORK_BUDGET) d.nearBudget.push({ key: key(v.classHash, v.method), work: v.work });
        if (v.reason === null) d.accepted++;
        else d.refused.push({ classHash: v.classHash, method: v.method, reason: v.reason, jsr: v.jsr, ...(v.missing !== undefined ? { missing: v.missing } : {}) });
      }
    }
  });
  return d;
}

const fmt = (n: number): string => n.toLocaleString('en-US');

/**
 * The report over every disc's verdicts, by disc id: distinct methods and classes; per reason, the distinct methods,
 * distinct classes and discs it refused; the methods with a jsr accepted and refused; the most work and the methods
 * near the budget; the refused methods by class hash. Holds no name.
 */
export function report(all: ReadonlyMap<string, DiscVerdicts>): string {
  const classes = new Map<string, number>();
  const jsr = new Set<string>();
  const near = new Map<string, number>();
  const byReason = new Map<RefusalReason, { methods: Set<string>; classes: Set<string>; discs: Set<string> }>();
  const jsrRefused = new Map<string, RefusalReason>();
  const missingKinds = new Map<MissingKind, { methods: Set<string>; classes: Set<string>; discs: Set<string> }>();
  let maxWork = 0;
  let unreadable = 0;
  let everyMethod = 0;
  for (const [disc, d] of all) {
    for (const [h, n] of d.classes) classes.set(h, n);
    for (const k of d.jsr) jsr.add(k);
    for (const e of d.nearBudget) near.set(e.key, e.work);
    maxWork = Math.max(maxWork, d.maxWork);
    unreadable += d.unreadable;
    everyMethod += d.methods;
    for (const r of d.refused) {
      let e = byReason.get(r.reason);
      if (e === undefined) byReason.set(r.reason, (e = { methods: new Set(), classes: new Set(), discs: new Set() }));
      e.methods.add(key(r.classHash, r.method));
      e.classes.add(r.classHash);
      e.discs.add(disc);
      if (r.jsr) jsrRefused.set(key(r.classHash, r.method), r.reason);
      if (r.missing !== undefined) {
        let m = missingKinds.get(r.missing);
        if (m === undefined) missingKinds.set(r.missing, (m = { methods: new Set(), classes: new Set(), discs: new Set() }));
        m.methods.add(key(r.classHash, r.method));
        m.classes.add(r.classHash);
        m.discs.add(disc);
      }
    }
  }
  const methods = [...classes.values()].reduce((a, b) => a + b, 0);
  const refusedMethods = new Set([...byReason.values()].flatMap((e) => [...e.methods]));
  const lines: string[] = [];
  lines.push('# The verifier over the BD-J library copies', '');
  lines.push(`- Discs: ${fmt(all.size)}; distinct class files: ${fmt(classes.size)}; distinct methods with code: ${fmt(methods)} (${fmt(everyMethod)} counted disc by disc)`);
  lines.push(`- Accepted: ${fmt(methods - refusedMethods.size)}; refused: ${fmt(refusedMethods.size)}; jars or class files unreadable: ${fmt(unreadable)}`);
  const jsrByReason = new Map<RefusalReason, number>();
  for (const r of jsrRefused.values()) jsrByReason.set(r, (jsrByReason.get(r) ?? 0) + 1);
  lines.push(`- Methods with a jsr: ${fmt(jsr.size - jsrRefused.size)} accepted, ${fmt(jsrRefused.size)} refused, of ${fmt(jsr.size)}${jsrRefused.size > 0 ? ` (${[...jsrByReason].map(([r, n]) => `${r} ${fmt(n)}`).join(', ')})` : ''}`);
  lines.push(`- Most work for one method: ${fmt(maxWork)} (budget ${fmt(WORK_BUDGET)}); within ten times of the budget: ${fmt(near.size)} methods${near.size > 0 ? ` (${[...near.values()].sort((a, b) => b - a).map(fmt).join(', ')})` : ''}`);
  lines.push('', '## Refused, by reason', '', '| Reason | Methods | Classes | Discs |', '|---|---|---|---|');
  for (const [r, e] of [...byReason].sort((a, b) => b[1].methods.size - a[1].methods.size || a[0].localeCompare(b[0]))) {
    lines.push(`| ${r} | ${fmt(e.methods.size)} | ${fmt(e.classes.size)} | ${fmt(e.discs.size)} |`);
  }
  if (byReason.size === 0) lines.push('| (none) | 0 | 0 | 0 |');
  if (missingKinds.size > 0) {
    lines.push('', '## missing-class, by why', '', '| Why | Methods | Classes | Discs |', '|---|---|---|---|');
    for (const [k, e] of [...missingKinds].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(`| ${k} | ${fmt(e.methods.size)} | ${fmt(e.classes.size)} | ${fmt(e.discs.size)} |`);
  }
  lines.push('', '## Refused classes (hash: reason × methods)', '');
  const perClass = new Map<string, Map<RefusalReason, number>>();
  for (const [r, e] of byReason) {
    for (const k of e.methods) {
      const h = k.slice(0, k.indexOf(':'));
      const m = perClass.get(h) ?? new Map<RefusalReason, number>();
      m.set(r, (m.get(r) ?? 0) + 1);
      perClass.set(h, m);
    }
  }
  for (const [h, m] of [...perClass].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`- ${h}: ${[...m].map(([r, n]) => `${r} × ${n}`).join(', ')}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Each distinct class with a refused method, once, as `<disc id>\t<class hash>\t<reasons>` lines: the first disc (in
 * the order of `all`) that holds it, whose jars its verdicts were reached among, and its methods' reasons
 * (`missing-class:<why>` for a missing class), comma-separated. What `oracle.sh discs` judges.
 */
export function refusedClasses(all: ReadonlyMap<string, DiscVerdicts>): string {
  const out = new Map<string, { disc: string; reasons: Set<string> }>();
  for (const [disc, d] of all) {
    for (const r of d.refused) {
      const e = out.get(r.classHash) ?? { disc, reasons: new Set<string>() };
      e.reasons.add(r.missing !== undefined ? `${r.reason}:${r.missing}` : r.reason);
      out.set(r.classHash, e);
    }
  }
  return [...out].map(([h, e]) => `${e.disc}\t${h}\t${[...e.reasons].sort().join(',')}\n`).join('');
}

/** Every `.jar` file under `dir`, at any depth, in a stable order. */
function jarsUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...jarsUnder(p));
    else if (e.toLowerCase().endsWith('.jar')) out.push(p);
  }
  return out;
}

function main(): void {
  const lib = fileURLToPath(new URL('../../packages/bdj-classlib/', import.meta.url));
  const library = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => new Uint8Array(readFileSync(join(lib, j))));
  const discs = join(libraryDir(), 'discs');
  if (!existsSync(discs)) {
    console.log('library copies: absent');
    return;
  }
  const all = new Map<string, DiscVerdicts>();
  const cache = new Map<string, MethodVerdict[]>();
  const t0 = performance.now();
  for (const d of readdirSync(discs).sort()) {
    if (d.startsWith('.') || !/^[0-9a-f]+$/.test(d) || !statSync(join(discs, d)).isDirectory()) continue;
    const jars: Uint8Array[] = [];
    let unreadable = 0;
    for (const p of jarsUnder(join(discs, d))) {
      try {
        jars.push(new Uint8Array(readFileSync(p)));
      } catch {
        unreadable++;
      }
    }
    const v = verifyDisc(jars, library, cache);
    v.unreadable += unreadable;
    all.set(d, v);
    process.stderr.write(`\r${all.size} discs, ${cache.size} distinct class files`);
  }
  process.stderr.write(`\n${((performance.now() - t0) / 1000).toFixed(0)} s\n`);
  const text = report(all);
  writeFileSync(join(libraryDir(), 'verify.md'), text);
  writeFileSync(join(libraryDir(), 'verify-refused.tsv'), refusedClasses(all));
  console.log(text);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
