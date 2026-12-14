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
import { heapStats } from '@seikou/bdj/jvm/store';
import { Jvm } from '@seikou/bdj/jvm/jvm';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import type { JValue } from '@seikou/bdj/jvm/values';
import { setBytecodeProfile, type BytecodeProfile } from '@seikou/bdj/jvm/interpreter';
import { assembleClass, type AsmMethod } from '../../tests/helpers/jvm-asm';

type Host = { readBin(path: string): Uint8Array; log(s: string): void; args: string[]; exit(code: number): void };
const g = globalThis as unknown as { readFile?: (p: string, mode: string) => ArrayBuffer; print?: (s: string) => void; scriptArgs?: string[]; arguments?: string[]; process?: { getBuiltinModule(n: string): { readFileSync(p: string): Uint8Array }; argv: string[]; exit(c: number): void } };
const host: Host = g.readFile
  ? { readBin: (p) => new Uint8Array(g.readFile!(p, 'binary')), log: (s) => g.print!(s), args: g.scriptArgs ?? g.arguments ?? [], exit: () => {} }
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

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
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
  });
async function runMain(jvm: Jvm, p: string): Promise<void> {
  out = '';
  const strings = jvm.loader.arrayOf(jvm.loader.loadBoot('java/lang/String')!);
  await jvm.callStatic(`conformance/${p}`, 'main', '([Ljava/lang/String;)V', [jvm.heap.newArray(strings, 0) as JValue]);
  if (out !== expected.get(p)) { wrong++; host.log(`WRONG OUTPUT: ${p}`); }
}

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
/**
 * `micro` as the second argument times single instructions: a counting loop of a million turns around each body,
 * less the empty loop, so a call's cost can be told from an add's.
 */
if (host.args[1] === 'micro') {
  const jvm = newJvm();
  await jvm.boot();
  type Code = NonNullable<AsmMethod['code']>;
  const loop = (body: Code): Code => {
    const n = body.reduce((a: number, x) => a + (typeof x === 'number' ? 1 : 2), 0);
    const out = 9 + n;
    const back = -(7 + n) & 0xffff;
    // acc = 0; while (i > 0) { body; i--; } return acc;   locals: 0 = i, 1 = an object, 2 = acc
    return [0x03, 0x3d, 0x1a, 0x9e, out >> 8, out & 0xff, ...body, 0x84, 0, 0xff, 0xa7, back >> 8, back & 0xff, 0x1c, 0xac];
  };
  const idS = { c: ['method', 'M', 'id', '(I)I'] } as const;
  const idV = { c: ['method', 'M', 'vid', '(I)I'] } as const;
  const fld = { c: ['field', 'M', 'v', 'I'] } as const;
  const sfld = { c: ['field', 'M', 's', 'I'] } as const;
  const bodies: [string, Code, number][] = [
    ['empty loop (4 instructions)', [], 0],
    ['iload iconst iadd istore', [0x1c, 0x04, 0x60, 0x3d], 4],
    ['static call of a 4-instruction method', [0x1c, 0xb8, idS, 0x3d], 6],
    ['virtual call of a 4-instruction method', [0x2b, 0x1c, 0xb6, idV, 0x3d], 7],
    ['getfield', [0x2b, 0xb4, fld, 0x3d], 3],
    ['getstatic', [0xb2, sfld, 0x3d], 2],
    ['new Object', [0xbb, { c: ['class', 'java/lang/Object'] }, 0x57], 2],
    ['native hashCode', [0x2b, 0xb6, { c: ['method', 'java/lang/Object', 'hashCode', '()I'] }, 0x3d], 3],
    ['synchronized static call', [0x1c, 0xb8, { c: ['method', 'M', 'sid', '(I)I'] }, 0x3d], 6],
    ['String.charAt intrinsic', [0x13, { c: ['string', 'hello'] }, 0x04, 0xb6, { c: ['method', 'java/lang/String', 'charAt', '(I)C'] }, 0x3d], 4],
    ['new int[4]', [0x07, 0xbc, 10, 0x57], 3],
    ['String.hashCode intrinsic', [0x13, { c: ['string', 'hello'] }, 0xb6, { c: ['method', 'java/lang/String', 'hashCode', '()I'] }, 0x3d], 3],
    ['Integer.valueOf(1000)', [0x11, 0x03, 0xe8, 0xb8, { c: ['method', 'java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;'] }, 0x57], 3],
  ];
  jvm.loader.define('M', assembleClass('M', [
    { name: 'id', desc: '(I)I', code: [0x1a, 0x04, 0x60, 0xac] },
    { name: 'vid', desc: '(I)I', access: 0x0001, code: [0x1b, 0x04, 0x60, 0xac] },
    { name: 'sid', desc: '(I)I', access: 0x0029, code: [0x1a, 0x04, 0x60, 0xac] },
    ...bodies.map(([, body], i): AsmMethod => ({ name: `b${i}`, desc: '(ILM;)I', code: loop(body) })),
  ], [['s', 'I']], 'java/lang/Object', { instanceFields: [['v', 'I']] }), null, null);
  const self = jvm.heap.newObject(jvm.loader.loadBoot('M')!);
  const N = 1_000_000;
  let empty = 0;
  for (let i = 0; i < bodies.length; i++) {
    const [name, , count] = bodies[i]!;
    const times: number[] = [];
    for (let r = 0; r < 3; r++) {
      const t0 = performance.now();
      await jvm.callStatic('M', `b${i}`, '(ILM;)I', [N, self]);
      times.push(performance.now() - t0);
    }
    const ns = median(times) * 1e6 / N;
    if (i === 0) empty = ns;
    host.log(`${name.padEnd(40)} ${ns.toFixed(0).padStart(5)} ns a turn${i === 0 ? `, ${(ns / 4).toFixed(0)} ns an instruction` : `, ${(ns - empty).toFixed(0)} ns over the empty loop for ${count} instructions`}`);
  }
  host.exit(0);
}
/** `each` as the second argument times and counts each repeatable program apart: what a Java instruction and a call cost. */
if (host.args[1] === 'each') {
  const jvm = newJvm();
  await jvm.boot();
  for (const p of PROGRAMS) await runMain(jvm, p);
  for (const p of REPEATABLE) {
    const t0 = performance.now();
    for (let i = 0; i < WARM_RUNS; i++) await runMain(jvm, p);
    const ms = performance.now() - t0;
    const prof: BytecodeProfile = { bytecodes: new Map(), calls: new Map() };
    setBytecodeProfile(prof);
    await runMain(jvm, p);
    setBytecodeProfile(null);
    const n = WARM_RUNS * [...prof.bytecodes.values()].reduce((x, y) => x + y, 0);
    const calls = WARM_RUNS * [...prof.calls.values()].reduce((x, y) => x + y, 0);
    host.log(`${p.padEnd(12)} ${ms.toFixed(0).padStart(5)} ms  ${(n / 1e6).toFixed(2).padStart(6)} M instructions  ${(calls / 1e6).toFixed(2).padStart(5)} M calls  ${(ms * 1e6 / n).toFixed(0).padStart(4)} ns each`);
  }
  host.exit(wrong ? 1 : 0);
}
const cold: number[] = [];
const warm: number[] = [];
for (let r = 0; r < (counting || host.args[1] === 'each' || host.args[1] === 'micro' ? 0 : rounds); r++) {
  const c0 = performance.now();
  const jvm = newJvm();
  await jvm.boot();
  for (const p of PROGRAMS) await runMain(jvm, p);
  cold.push(performance.now() - c0);
  const w0 = performance.now();
  for (let i = 0; i < WARM_RUNS; i++) for (const p of REPEATABLE) await runMain(jvm, p);
  warm.push(performance.now() - w0);
  // the heap is the process's: a round's JVM gives its objects back before the next round's starts
  jvm.dispose();
}
{
  const h = heapStats();
  host.log(`heap: ${h.collections} collections taking ${h.collectMs.toFixed(0)} ms, ${(h.allocatedBytes / 1e6).toFixed(0)} MB allocated, ${(h.usedBytes / 1e6).toFixed(1)} MB in use, a block of ${(h.blockBytes / 1e6).toFixed(0)} MB`);
}
if (!counting && host.args[1] !== 'each' && host.args[1] !== 'micro') host.log(`cold ${median(cold).toFixed(0)} ms (${cold.map((x) => x.toFixed(0)).join(' ')}); warm ${median(warm).toFixed(0)} ms (${warm.map((x) => x.toFixed(0)).join(' ')}); medians of ${rounds}; ${wrong ? `${wrong} WRONG` : 'all outputs right'}`);
host.exit(wrong ? 1 : 0);
