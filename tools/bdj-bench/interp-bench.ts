// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The BD-J interpreter's speed on plain Java work, from the conformance programs (collections, strings, reflection,
 * sorting and so on), each checked against what HotSpot prints. Cold: a new JVM boots and runs every program once, as a
 * disc's start-up loads and first runs its classes. Warm: the programs that can run again do, 20 times in one JVM, as
 * a menu runs code already loaded. Runs in Node
 * (`npx tsx tools/bdj-bench/interp-bench.ts [rounds]`, `NODE_OPTIONS=--jitless` for no JIT) and in JavaScriptCore's shell
 * (`sh tools/bdj-bench/run-jsc.sh [rounds]`, which turns the JIT off as on an Apple TV or in Lockdown Mode).
 * Three engines: the TypeScript interpreter; the C loop as WebAssembly (`BDJ_NATIVE=1` in Node); and the C loop
 * compiled for the machine, in the native host (`sh tools/bdj-bench/native-host/run.sh [rounds]`, which runs this in a
 * JSContext with the JIT off, as the Apple TV app will). With the C loop, a last round counts the exits of a warm
 * round by kind (and, in the native host, times the C loop and the JavaScript work of its exits apart).
 * Run from the repository's root.
 */
import { heapStats } from '@seikou/bdj/jvm/store';
import { Jvm } from '@seikou/bdj/jvm/jvm';
import { Vfs } from '@seikou/bdj/jvm/vfs';
import { ZipArchive } from '@seikou/bdj/jvm/zip';
import type { JValue } from '@seikou/bdj/jvm/values';
import { setBytecodeProfile, type BytecodeProfile } from '@seikou/bdj/jvm/interpreter';
import { I32 } from '@seikou/bdj/jvm/store';
import { environmentModule } from '@seikou/bdj/jvm/native/environment';
import type { NativeModule } from '@seikou/bdj/jvm/native/module';
import {
  EXIT_BUDGET, EXIT_CALL, EXIT_HOOK, EXIT_INIT_CLASS, EXIT_MONITOR, EXIT_NEEDS_STACK, EXIT_NO_ROOM, EXIT_NONE, EXIT_RESOLVE,
  EXIT_RETURNED, EXIT_THROW, EXIT_THROW_NEW, EXIT_UNSUPPORTED, THREAD_BUDGET, THREAD_EXIT_A,
} from '@seikou/bdj/jvm/native/layout';
import { assembleClass, type AsmMethod } from '../../tests/helpers/jvm-asm';
import { hostModule, hostNative } from './native-host/native-module';

type Host = { readBin(path: string): Uint8Array; log(s: string): void; args: string[]; exit(code: number): void };
const g = globalThis as unknown as { readFile?: (p: string, mode: string) => ArrayBuffer; print?: (s: string) => void; scriptArgs?: string[]; arguments?: string[]; hostExit?: (c: number) => void; process?: { getBuiltinModule(n: string): { readFileSync(p: string): Uint8Array }; argv: string[]; env: Record<string, string | undefined>; exit(c: number): void } };
const host: Host = g.readFile
  ? { readBin: (p) => new Uint8Array(g.readFile!(p, 'binary')), log: (s) => g.print!(s), args: g.scriptArgs ?? g.arguments ?? [], exit: (c) => g.hostExit?.(c) }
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

/** The exit kinds by number. */
const EXIT_NAMES: Readonly<Record<number, string>> = {
  [EXIT_NONE]: 'NONE', [EXIT_NEEDS_STACK]: 'NEEDS_STACK', [EXIT_BUDGET]: 'BUDGET', [EXIT_RETURNED]: 'RETURNED', [EXIT_CALL]: 'CALL',
  [EXIT_RESOLVE]: 'RESOLVE', [EXIT_INIT_CLASS]: 'INIT_CLASS', [EXIT_THROW_NEW]: 'THROW_NEW', [EXIT_THROW]: 'THROW',
  [EXIT_MONITOR]: 'MONITOR', [EXIT_NO_ROOM]: 'NO_ROOM', [EXIT_UNSUPPORTED]: 'UNSUPPORTED', [EXIT_HOOK]: 'HOOK',
};
/** The exit kinds counted apart; a larger value counts as the last. */
const EXIT_KINDS = 16;
const appNative = hostNative();
const engine = appNative !== undefined ? 'the C loop in the native host' : g.process?.env['BDJ_NATIVE'] === '1' ? 'the C loop as WebAssembly' : 'the TypeScript interpreter';
/** The exit counter of the WebAssembly module (the native host counts in C): on only for the counted round. */
const counter = { on: false, runs: 0, instructions: 0, exits: new Array<number>(EXIT_KINDS).fill(0), callees: new Map<number, number>() };
/** A module whose run counts its exits and the instructions the loop used while the counter is on. */
const counted = (m: NativeModule): NativeModule => ({
  ...m,
  run: (thread, budget) => {
    const exit = m.run(thread, budget);
    if (counter.on) {
      counter.runs++;
      counter.exits[exit >>> 0 < EXIT_KINDS ? exit : EXIT_KINDS - 1]!++;
      counter.instructions += exit === EXIT_BUDGET ? budget : budget - I32[(thread + THREAD_BUDGET) >>> 2]!;
      if (exit === EXIT_CALL) {
        const selected = I32[(thread + THREAD_EXIT_A) >>> 2]!;
        counter.callees.set(selected, (counter.callees.get(selected) ?? 0) + 1);
      }
    }
    return exit;
  },
});
/** The C module every JVM runs on (the process's heap made on its memory once), or undefined for the TypeScript interpreter. */
let nativeModule: NativeModule | undefined;
const native = (): NativeModule | undefined => {
  if (nativeModule === undefined && appNative !== undefined) nativeModule = hostModule(appNative);
  else if (nativeModule === undefined && g.process?.env['BDJ_NATIVE'] === '1') nativeModule = counted(environmentModule());
  return nativeModule;
};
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
    native: native() ?? null,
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
/**
 * `handoff` as the second argument times the hand-off between two threads: a producer and a consumer pass N items
 * through a one-slot queue guarded by a class's monitor, each side waiting (`wait`) while the slot is not its to use
 * and waking the other (`notifyAll`) once it is, so every item is two hand-offs. A pass is one item through the slot.
 */
if (host.args[1] === 'handoff') {
  const jvm = newJvm();
  await jvm.boot();
  type Code = NonNullable<AsmMethod['code']>;
  const lock = { c: ['class', 'H'] } as const;
  const full = { c: ['field', 'H', 'full', 'I'] } as const;
  const value = { c: ['field', 'H', 'value', 'I'] } as const;
  const sum = { c: ['field', 'H', 'sum', 'I'] } as const;
  const notifyAll = { c: ['method', 'java/lang/Object', 'notifyAll', '()V'] } as const;
  // `timed` as the third argument: every wait is wait(10000), as a watchdog's are, which sets a timer and cancels it
  const timed = host.args[2] === 'timed';
  // JavaScriptCore's shell has setTimeout but no clearTimeout, which a wait that ends early needs
  if (timed && typeof (globalThis as { clearTimeout?: unknown }).clearTimeout !== 'function') {
    host.log('handoff (timed waits): this host has no clearTimeout; run it in the native host');
  } else {
    const waitCall: Code = timed
      ? [0x2c, 0x14, { c: ['long', 10000n] }, 0xb6, { c: ['method', 'java/lang/Object', 'wait', '(J)V'] }]
      : [0x2c, 0xb6, { c: ['method', 'java/lang/Object', 'wait', '()V'] }];
    const d = timed ? 3 : 0; // the bytes the timed wait adds
    const s16 = (v: number): [number, number] => [(v >> 8) & 0xff, v & 0xff];
    jvm.loader.define('H', assembleClass('H', [
      {
        // for (i = 1; i <= n; i++) synchronized (H.class) { while (full != 0) wait(); value = i; full = 1; notifyAll(); }
        // locals: 0 = n, 1 = i, 2 = the lock; offsets as without `timed`
        name: 'produce', desc: '(I)V', code: [
          0x04, 0x3c, // 0: i = 1
          0x1b, 0x1a, 0xa3, ...s16(42 + d), // 2: if (i > n) goto 46
          0x13, lock, 0x59, 0x4d, 0xc2, // 7: monitorenter
          0xb2, full, 0x99, ...s16(10 + d), // 13: if (full == 0) goto 26
          ...waitCall, 0xa7, ...s16(-(10 + d)), // 19: wait(); goto 13
          0x1b, 0xb3, value, 0x04, 0xb3, full, // 26: value = i; full = 1
          0x2c, 0xb6, notifyAll, 0x2c, 0xc3, // 34: notifyAll(); monitorexit
          0x84, 1, 1, 0xa7, ...s16(-(41 + d)), // 40: i++; goto 2
          0xb1, // 46
        ],
      },
      {
        // for (i = 0; i < n; i++) synchronized (H.class) { while (full == 0) wait(); sum += value; full = 0; notifyAll(); }
        // return sum;   locals: 0 = n, 1 = i, 2 = the lock; offsets as without `timed`
        name: 'consume', desc: '(I)I', code: [
          0x03, 0x3c, // 0: i = 0
          0x1b, 0x1a, 0xa2, ...s16(48 + d), // 2: if (i >= n) goto 52
          0x13, lock, 0x59, 0x4d, 0xc2, // 7: monitorenter
          0xb2, full, 0x9a, ...s16(10 + d), // 13: if (full != 0) goto 26
          ...waitCall, 0xa7, ...s16(-(10 + d)), // 19: wait(); goto 13
          0xb2, sum, 0xb2, value, 0x60, 0xb3, sum, // 26: sum += value
          0x03, 0xb3, full, // 36: full = 0
          0x2c, 0xb6, notifyAll, 0x2c, 0xc3, // 40: notifyAll(); monitorexit
          0x84, 1, 1, 0xa7, ...s16(-(47 + d)), // 46: i++; goto 2
          0xb2, sum, 0xac, // 52: return sum
        ],
      },
    ], [['full', 'I'], ['value', 'I'], ['sum', 'I']]), null, null);
    const produce = jvm.loader.loadBoot('H')!.methods.get('produce(I)V')!;
    const N = 2000;
    const each = (N * (N + 1)) / 2;
    let before = 0;
    const times: number[] = [];
    for (let r = 0; r < 6; r++) {
      const t0 = performance.now();
      jvm.threads.spawn(null, produce, [N]);
      const after = (await jvm.callStatic('H', 'consume', '(I)I', [N])) as number;
      // the producer's last turns after its last item (an increment and a return)
      await jvm.threads.run();
      const ms = performance.now() - t0;
      if (after - before !== each) { wrong++; host.log(`WRONG SUM: ${after - before}, not ${each}`); }
      before = after;
      if (r > 0) times.push(ms);
    }
    host.log(`handoff${timed ? ' (timed waits)' : ''}: ${N} passes, ${(median(times) * 1000 / N).toFixed(2)} µs a pass (median of ${times.length}), on ${engine}`);
  }
  host.exit(wrong ? 1 : 0);
}
/**
 * `trip` as the second argument times a native's call from the interpreter and back: four trivial natives of a library
 * class (one answering an int, one its reference argument, one a long, one nothing), each called N times by a loop
 * that sums what it answers, less the same loop with the call replaced by the value the native would answer. What is
 * left is the call's trip: on the C loop, leaving the loop for TypeScript, the native's bookkeeping, and coming back.
 */
if (host.args[1] === 'trip') {
  const jvm = newJvm();
  await jvm.boot();
  type Code = NonNullable<AsmMethod['code']>;
  const T = 'bench/Trip';
  const call = (name: string, desc: string) => ({ c: ['method', T, name, desc] }) as const;
  const self = { c: ['class', T] } as const;
  jvm.natives.register({
    [`${T}.i()I`]: () => 1,
    [`${T}.o(Ljava/lang/Object;)Ljava/lang/Object;`]: (_ctx: unknown, o: JValue) => o,
    [`${T}.l()J`]: () => 1n,
    [`${T}.v()V`]: () => undefined,
  } as never);
  const s16 = (v: number): [number, number] => [(v >> 8) & 0xff, v & 0xff];
  /** for (i = 0; i < n; i++) <body>; return sum   (locals: 0 = n, 1 = i, 2 = sum; `bytes` is the body's length) */
  const loop = (body: Code, bytes: number): Code => [
    0x03, 0x3c, 0x03, 0x3d, // 0: i = 0; sum = 0
    0x1b, 0x1a, 0xa2, ...s16(9 + bytes), // 4: if (i >= n) goto end
    ...body, // 9
    0x84, 1, 1, 0xa7, ...s16(-(8 + bytes)), // i++; goto 4
    0x1c, 0xac, // end: return sum
  ];
  // each native's loop body and its twin without the call, with their lengths in bytes (a constant's index is two)
  const cases: { name: string; call: [Code, number]; twin: [Code, number] }[] = [
    { name: 'i()I', call: [[0x1c, 0xb8, call('i', '()I'), 0x60, 0x3d], 6], twin: [[0x1c, 0x04, 0x60, 0x3d], 4] },
    { name: 'o(Object)Object', call: [[0x13, self, 0xb8, call('o', '(Ljava/lang/Object;)Ljava/lang/Object;'), 0x57, 0x84, 2, 1], 10], twin: [[0x13, self, 0x57, 0x84, 2, 1], 7] },
    { name: 'l()J', call: [[0x1c, 0xb8, call('l', '()J'), 0x88, 0x60, 0x3d], 7], twin: [[0x1c, 0x0a, 0x88, 0x60, 0x3d], 5] },
    { name: 'v()V', call: [[0xb8, call('v', '()V'), 0x84, 2, 1], 6], twin: [[0x84, 2, 1], 3] },
  ];
  const methods: AsmMethod[] = [
    { name: 'i', desc: '()I', access: 0x0109 },
    { name: 'o', desc: '(Ljava/lang/Object;)Ljava/lang/Object;', access: 0x0109 },
    { name: 'l', desc: '()J', access: 0x0109 },
    { name: 'v', desc: '()V', access: 0x0109 },
  ] as AsmMethod[];
  cases.forEach((c, k) => {
    methods.push({ name: `call${k}`, desc: '(I)I', access: 0x0009, maxLocals: 3, maxStack: 4, code: loop(...c.call) } as AsmMethod);
    methods.push({ name: `twin${k}`, desc: '(I)I', access: 0x0009, maxLocals: 3, maxStack: 4, code: loop(...c.twin) } as AsmMethod);
  });
  jvm.loader.defineLibraryClass(T, assembleClass(T, methods));
  const N = 20000;
  const time = async (name: string): Promise<number> => {
    const t0 = performance.now();
    const sum = (await jvm.callStatic(T, name, '(I)I', [N])) as number;
    const ms = performance.now() - t0;
    if (sum !== N) { wrong++; host.log(`WRONG SUM in ${name}: ${sum}, not ${N}`); }
    return ms;
  };
  for (let k = 0; k < cases.length; k++) {
    const per: number[] = [];
    for (let r = 0; r < 6; r++) {
      const withCall = await time(`call${k}`);
      const without = await time(`twin${k}`);
      if (r > 0) per.push(((withCall - without) * 1e6) / N);
    }
    host.log(`trip ${cases[k]!.name}: ${median(per).toFixed(0)} ns a call (median of ${per.length}), on ${engine}`);
  }
  host.exit(wrong ? 1 : 0);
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
for (let r = 0; r < (counting || host.args[1] === 'each' || host.args[1] === 'micro' || host.args[1] === 'handoff' || host.args[1] === 'trip' ? 0 : rounds); r++) {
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
if (!counting && host.args[1] !== 'each' && host.args[1] !== 'micro' && host.args[1] !== 'handoff' && host.args[1] !== 'trip') host.log(`${engine}: cold ${median(cold).toFixed(0)} ms (${cold.map((x) => x.toFixed(0)).join(' ')}); warm ${median(warm).toFixed(0)} ms (${warm.map((x) => x.toFixed(0)).join(' ')}); medians of ${rounds}; ${wrong ? `${wrong} WRONG` : 'all outputs right'}`);
/**
 * With the C loop, one more round whose warm part is counted: the calls of the C loop, the instructions it ran and its
 * exits by kind. In the native host, host.c also times the C loop and the time from each exit to the next call of the
 * loop (the JavaScript work the exit caused, both crossings included), by the kind of exit.
 */
if (!counting && host.args[1] !== 'each' && host.args[1] !== 'micro' && host.args[1] !== 'handoff' && host.args[1] !== 'trip' && native() !== undefined) {
  const jvm = newJvm();
  await jvm.boot();
  for (const p of PROGRAMS) await runMain(jvm, p);
  let stats: number[] | null = null;
  const w0 = performance.now();
  if (appNative !== undefined) appNative.stats_start();
  else counter.on = true;
  for (let i = 0; i < WARM_RUNS; i++) for (const p of REPEATABLE) await runMain(jvm, p);
  if (appNative !== undefined) stats = appNative.stats_read();
  counter.on = false;
  const ms = performance.now() - w0;
  // the methods the C loop left to TypeScript most often (EXIT_CALL's selected method), named while the JVM is alive
  const callees = [...counter.callees].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([id, n]) => {
    const m = id === 0 ? undefined : jvm.tables!.methodById(id);
    const what = m === undefined ? 'none selected' : `${m.cls.name}.${m.name}${m.desc}${m.isNative ? ' native' : ''}${m.intrinsic !== undefined ? ' intrinsic' : ''}${m.isSynchronized ? ' synchronized' : ''}`;
    return `${n} ${what}`;
  });
  jvm.dispose();
  const runs = stats !== null ? stats[2]! : counter.runs;
  const instructions = stats !== null ? stats[3]! : counter.instructions;
  const exits = stats !== null ? stats.slice(4, 4 + EXIT_KINDS) : counter.exits;
  const fmt = (x: number, d = 0): string => x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
  host.log(`counted warm round: ${ms.toFixed(0)} ms, ${fmt(instructions / 1e6, 2)} M instructions in ${fmt(runs)} calls of the C loop, ${fmt(runs * 1000 / instructions, 1)} exits per 1,000 instructions`);
  const kinds = exits.map((n, k) => [k, n] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (stats === null) {
    host.log(`  exits by kind: ${kinds.map(([k, n]) => `${EXIT_NAMES[k] ?? k} ${fmt(n)}`).join(', ')}`);
    host.log(`  the calls left to TypeScript most often:\n    ${callees.join('\n    ')}`);
  }
  else {
    const wall = stats[0]!, inside = stats[1]!, outside = stats.slice(4 + EXIT_KINDS, 4 + 2 * EXIT_KINDS);
    const out = outside.reduce((a, b) => a + b, 0);
    host.log(`  wall ${fmt(wall / 1e6, 1)} ms: inside bdj_run ${fmt(inside / 1e6, 1)} ms (${fmt(100 * inside / wall, 1)}%), outside ${fmt((wall - inside) / 1e6, 1)} ms, of which charged to exits ${fmt(out / 1e6, 1)} ms`);
    host.log(`  ${fmt(inside / instructions, 2)} ns an instruction in C (bdj_run's whole time over the instructions it ran); ${fmt(out / runs, 0)} ns of JavaScript an exit (the time from a return of bdj_run to the next call, over the calls)`);
    host.log('  by kind: exits, share, ns of JavaScript each, ms in all');
    for (const [k, n] of kinds) host.log(`    ${(EXIT_NAMES[k] ?? String(k)).padEnd(12)} ${fmt(n).padStart(10)} ${fmt(100 * n / runs, 1).padStart(5)}% ${fmt(outside[k]! / n, 0).padStart(8)} ns ${fmt(outside[k]! / 1e6, 1).padStart(8)} ms`);
    const N = 200_000;
    let t0 = performance.now();
    for (let i = 0; i < N; i++) appNative!.layout_version();
    const call = (performance.now() - t0) * 1e6 / N;
    t0 = performance.now();
    let x = 0;
    for (let i = 0; i < N; i++) x = (x + i) | 0;
    const loop = (performance.now() - t0) * 1e6 / N + (x & 0);
    host.log(`  a call of a C function from JavaScript (bdj_layout_version): ${fmt(call - loop, 0)} ns over an empty loop's turn; a reading of the counters' clock ${fmt(appNative!.timer_cost_ns(), 1)} ns, two at each call of the loop`);
  }
}
host.exit(wrong ? 1 : 0);
