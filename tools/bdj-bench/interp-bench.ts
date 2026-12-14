// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The BD-J interpreter's speed on plain Java work, from the conformance programs (collections, strings, reflection,
 * sorting and so on), each checked against what HotSpot prints. Cold: a new JVM boots and runs every program once, as a
 * disc's start-up loads and first runs its classes. Warm: the programs that can run again do, 20 times in one JVM, as
 * a menu runs code already loaded. Runs in Node
 * (`npx tsx tools/bdj-bench/interp-bench.ts [rounds]`, `NODE_OPTIONS=--jitless` for no JIT) and in JavaScriptCore's shell
 * (`sh tools/bdj-bench/run-jsc.sh [rounds]`, which turns the JIT off as on an Apple TV or in Lockdown Mode).
 * Run from the repository's root.
 */
import { Jvm } from '@seikou/bdj/jvm/jvm';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import type { JValue } from '@seikou/bdj/jvm/values';
import { setBytecodeProfile, type BytecodeProfile } from '@seikou/bdj/jvm/interpreter';

type Host = { readBin(path: string): Uint8Array; log(s: string): void; args: string[]; exit(code: number): void };
const g = globalThis as unknown as { readFile?: (p: string, mode: string) => ArrayBuffer; print?: (s: string) => void; scriptArgs?: string[]; process?: { getBuiltinModule(n: string): { readFileSync(p: string): Uint8Array }; argv: string[]; exit(c: number): void } };
const host: Host = g.readFile
  ? { readBin: (p) => new Uint8Array(g.readFile!(p, 'binary')), log: (s) => g.print!(s), args: g.scriptArgs ?? [], exit: () => {} }
  : { readBin: (p) => new Uint8Array(g.process!.getBuiltinModule('node:fs').readFileSync(p)), log: (s) => console.log(s), args: g.process!.argv.slice(2), exit: (c) => g.process!.exit(c) };

const PROGRAMS = ['Arith', 'Arrays', 'Exceptions', 'Init', 'Strings', 'Collections', 'Reflect', 'Sorted', 'FieldReflect'];
/** The programs whose output is the same on a second run (Init and FieldReflect print what changed since their first). */
const REPEATABLE = ['Arith', 'Arrays', 'Exceptions', 'Strings', 'Collections', 'Reflect', 'Sorted'];
const WARM_RUNS = 20;
const rounds = Number(host.args[0] ?? 5);
/** `count` as the second argument counts the Java instructions of one warm run instead of timing (the count slows it). */
const counting = host.args[1] === 'count';
const RT = host.readBin('packages/bdj-classlib/rt-bdj.jar');
const jars = [host.readBin('packages/bdj-classlib/libbluray-j2se.jar'), host.readBin('packages/bdj-classlib/libbluray-awt-j2se.jar'), RT, host.readBin('tests/bdj/conformance.jar')];
const expected = new Map(PROGRAMS.map((p) => [p, new TextDecoder().decode(host.readBin(`tests/bdj/conformance/${p}.out`))]));

let out = '';
let wrong = 0;
const newJvm = (): Jvm =>
  new Jvm({
    bootJars: jars,
    nowMs: () => Date.now(),
    setTimer: (ms, fn) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); },
    stdout: (s) => (out += s),
    stderr: () => {},
    vfs: new Vfs({ disc: null, discPaths: undefined, jdkLib: ZipArchive.open(RT), nowMs: () => Date.now() }),
    systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]),
    jit: 'off',
  });
async function runMain(jvm: Jvm, p: string): Promise<void> {
  out = '';
  const strings = jvm.loader.arrayOf(jvm.loader.loadBoot('java/lang/String')!);
  await jvm.callStatic(`conformance/${p}`, 'main', '([Ljava/lang/String;)V', [jvm.heap.newArray(strings, 0) as JValue]);
  if (out !== expected.get(p)) { wrong++; host.log(`WRONG OUTPUT: ${p}`); }
}
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;

if (counting) {
  const jvm = newJvm();
  await jvm.boot();
  for (const p of PROGRAMS) await runMain(jvm, p);
  const prof: BytecodeProfile = { bytecodes: new Map(), calls: new Map() };
  setBytecodeProfile(prof);
  for (let i = 0; i < WARM_RUNS; i++) for (const p of REPEATABLE) await runMain(jvm, p);
  setBytecodeProfile(null);
  const n = [...prof.bytecodes.values()].reduce((a, b) => a + b, 0);
  const calls = [...prof.calls.values()].reduce((a, b) => a + b, 0);
  host.log(`warm: ${(n / 1e6).toFixed(2)} M instructions, ${(calls / 1e6).toFixed(2)} M calls (one call per ${(n / calls).toFixed(1)} instructions)`);
  host.exit(0);
}
const cold: number[] = [];
const warm: number[] = [];
for (let r = 0; r < (counting ? 0 : rounds); r++) {
  const c0 = performance.now();
  const jvm = newJvm();
  await jvm.boot();
  for (const p of PROGRAMS) await runMain(jvm, p);
  cold.push(performance.now() - c0);
  const w0 = performance.now();
  for (let i = 0; i < WARM_RUNS; i++) for (const p of REPEATABLE) await runMain(jvm, p);
  warm.push(performance.now() - w0);
}
if (!counting) host.log(`cold ${median(cold).toFixed(0)} ms (${cold.map((x) => x.toFixed(0)).join(' ')}); warm ${median(warm).toFixed(0)} ms (${warm.map((x) => x.toFixed(0)).join(' ')}); medians of ${rounds}; ${wrong ? `${wrong} WRONG` : 'all outputs right'}`);
host.exit(wrong ? 1 : 0);
