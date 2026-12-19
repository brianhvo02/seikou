/*
 * Original code for Seikou: a trace of the scheduler's decisions over small programs of threads handing work to each
 * other, on the TypeScript interpreter and on the C loop. After each slice it records which thread ran, its state
 * after the slice and who owns the program's lock; at the end each thread's state and uncaught exception and the
 * program's statics. The traces in scheduler-trace/ were taken from the scheduler before its hand-off was made
 * cheaper, and a change to the scheduler must leave every one of them as it is: they are never rewritten.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JClass, JMethod } from '@seikou/bdj/jvm/loader';
import { classOf, getStatic, monitorOf } from '@seikou/bdj/jvm/object';
import { Scheduler, type JThread } from '@seikou/bdj/jvm/threads';
import type { JValue } from '@seikou/bdj/jvm/values';
import { jvmInMode, type KernelMode } from '../helpers/bdj-modes';
import { ACC_PUBLIC_STATIC, VirtualClock, assembleClass, runWithClock, type AsmMethod, type Const } from '../helpers/jvm-asm';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../packages/bdj-classlib/libbluray-j2se.jar'),
  jar('../../packages/bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../packages/bdj-classlib/rt-bdj.jar'),
];

const ICONST_0 = 0x03, ICONST_1 = 0x04, BIPUSH = 0x10, SIPUSH = 0x11, LDC_W = 0x13, LDC2_W = 0x14, LCONST_0 = 0x09;
const ILOAD_0 = 0x1a, ILOAD_1 = 0x1b, ALOAD_0 = 0x2a, ALOAD_2 = 0x2c, ISTORE_0 = 0x3b, ISTORE_1 = 0x3c, ASTORE_0 = 0x4b, ASTORE_2 = 0x4d;
const POP = 0x57, DUP = 0x59, IADD = 0x60, IINC = 0x84, IFEQ = 0x99, IFNE = 0x9a, IF_ICMPGE = 0xa2, IF_ICMPGT = 0xa3, GOTO = 0xa7;
const IRETURN = 0xac, RETURN = 0xb1, GETSTATIC = 0xb2, PUTSTATIC = 0xb3, INVOKEVIRTUAL = 0xb6, INVOKESTATIC = 0xb8;
const MONITORENTER = 0xc2, MONITOREXIT = 0xc3;

const cls = (name: string): { c: Const } => ({ c: ['class', name] });
const field = (name: string): { c: Const } => ({ c: ['field', 'S', name, 'I'] });
const method = (owner: string, name: string, desc: string): { c: Const } => ({ c: ['method', owner, name, desc] });
const S = cls('S'), C = cls('C');
const n = field('n'), done = field('done'), flag = field('flag'), caught = field('caught');
const full = field('full'), value = field('value'), sum = field('sum');
const WAIT = method('java/lang/Object', 'wait', '()V');
const WAIT_J = method('java/lang/Object', 'wait', '(J)V');
const NOTIFY = method('java/lang/Object', 'notify', '()V');
const NOTIFY_ALL = method('java/lang/Object', 'notifyAll', '()V');
const STATICS = ['n', 'done', 'flag', 'caught', 'sum'];

/** `for (int i = 0; i < count; i++) body` with `i` in local 0; the body must not branch. */
function loop(count: number, body: number[]): AsmMethod['code'] & object {
  const exit = 9 + body.length;
  const back = -(10 + body.length);
  return [
    ICONST_0, ISTORE_0,
    ILOAD_0, SIPUSH, (count >> 8) & 0xff, count & 0xff,
    IF_ICMPGE, (exit >> 8) & 0xff, exit & 0xff,
    ...body,
    IINC, 0, 1,
    GOTO, (back >> 8) & 0xff, back & 0xff,
    RETURN,
  ];
}

/** Waits on `lock`'s monitor while `flag` is 0, then adds one to `done`. */
const waiterOn = (lock: { c: Const }): AsmMethod['code'] & object => [
  LDC_W, lock, DUP, ASTORE_0, MONITORENTER, // 0
  GETSTATIC, flag, IFNE, 0, 10, // 6
  ALOAD_0, INVOKEVIRTUAL, WAIT, GOTO, 0xff, 0xf6, // 12
  GETSTATIC, done, ICONST_1, IADD, PUTSTATIC, done, ALOAD_0, MONITOREXIT, RETURN, // 19
];

/** Sets `flag` and wakes `lock`'s waiters with `notify` (one) or `notifyAll`. */
const notifierOn = (lock: { c: Const }, how: { c: Const }): AsmMethod['code'] & object => [
  LDC_W, lock, DUP, ASTORE_0, MONITORENTER, ICONST_1, PUTSTATIC, flag, ALOAD_0, INVOKEVIRTUAL, how, ALOAD_0, MONITOREXIT, RETURN,
];

const METHODS: AsmMethod[] = [
  {
    // for (i = 1; i <= n; i++) synchronized (S.class) { while (full != 0) wait(); value = i; full = 1; notifyAll(); }
    name: 'produce', desc: '(I)V', code: [
      ICONST_1, ISTORE_1, // 0
      ILOAD_1, ILOAD_0, IF_ICMPGT, 0, 42, // 2
      LDC_W, S, DUP, ASTORE_2, MONITORENTER, // 7
      GETSTATIC, full, IFEQ, 0, 10, // 13
      ALOAD_2, INVOKEVIRTUAL, WAIT, GOTO, 0xff, 0xf6, // 19
      ILOAD_1, PUTSTATIC, value, ICONST_1, PUTSTATIC, full, // 26
      ALOAD_2, INVOKEVIRTUAL, NOTIFY_ALL, ALOAD_2, MONITOREXIT, // 34
      IINC, 1, 1, GOTO, 0xff, 0xd7, // 40
      RETURN, // 46
    ],
  },
  {
    // for (i = 0; i < n; i++) synchronized (S.class) { while (full == 0) wait(); sum += value; full = 0; notifyAll(); }
    name: 'consume', desc: '(I)V', code: [
      ICONST_0, ISTORE_1, // 0
      ILOAD_1, ILOAD_0, IF_ICMPGE, 0, 48, // 2
      LDC_W, S, DUP, ASTORE_2, MONITORENTER, // 7
      GETSTATIC, full, IFNE, 0, 10, // 13
      ALOAD_2, INVOKEVIRTUAL, WAIT, GOTO, 0xff, 0xf6, // 19
      GETSTATIC, sum, GETSTATIC, value, IADD, PUTSTATIC, sum, // 26
      ICONST_0, PUTSTATIC, full, // 36
      ALOAD_2, INVOKEVIRTUAL, NOTIFY_ALL, ALOAD_2, MONITOREXIT, // 40
      IINC, 1, 1, GOTO, 0xff, 0xd1, // 46
      RETURN, // 52
    ],
  },
  { name: 'waiter', desc: '()V', code: waiterOn(S) },
  { name: 'waiterOnC', desc: '()V', code: waiterOn(C) },
  { name: 'notifyOne', desc: '()V', code: notifierOn(S, NOTIFY) },
  { name: 'notifyEvery', desc: '()V', code: notifierOn(S, NOTIFY_ALL) },
  { name: 'notifyEveryOnC', desc: '()V', code: notifierOn(C, NOTIFY_ALL) },
  {
    name: 'timedWait', desc: '()V', code: [
      LDC_W, S, DUP, ASTORE_0, MONITORENTER,
      ALOAD_0, LDC2_W, { c: ['long', 100n] }, INVOKEVIRTUAL, WAIT_J,
      ICONST_1, PUTSTATIC, done, ALOAD_0, MONITOREXIT, RETURN,
    ],
  },
  {
    name: 'waitCatch', desc: '()V', code: [
      LDC_W, S, DUP, ASTORE_0, MONITORENTER, // 0
      ALOAD_0, LCONST_0, INVOKEVIRTUAL, WAIT_J, // 6
      ICONST_1, PUTSTATIC, done, ALOAD_0, MONITOREXIT, RETURN, // 11
      POP, ICONST_1, PUTSTATIC, caught, ALOAD_0, MONITOREXIT, RETURN, // 18
    ],
    handlers: [[6, 18, 18, 'java/lang/InterruptedException']],
  },
  { name: 'burn', desc: '()V', code: loop(5000, []) },
  {
    // holds the lock long enough for another thread to block entering, then sets n to 1 and leaves
    name: 'holder', desc: '()V', code: [
      LDC_W, S, DUP, ASTORE_0, MONITORENTER, INVOKESTATIC, method('S', 'burn', '()V'),
      ICONST_1, PUTSTATIC, n, ALOAD_0, MONITOREXIT, RETURN,
    ],
  },
  { name: 'entrant', desc: '()V', code: [LDC_W, S, DUP, ASTORE_0, MONITORENTER, GETSTATIC, n, PUTSTATIC, done, ALOAD_0, MONITOREXIT, RETURN] },
  { name: 'getX', desc: '()I', code: [GETSTATIC, { c: ['field', 'C', 'x', 'I'] }, IRETURN] },
  { name: 'sleeper', desc: '()V', code: [LDC2_W, { c: ['long', 50n] }, INVOKESTATIC, method('java/lang/Thread', 'sleep', '(J)V'), ICONST_1, PUTSTATIC, done, RETURN] },
  {
    name: 'yielder', desc: '()V', code: [
      INVOKESTATIC, method('java/lang/Thread', 'yield', '()V'), INVOKESTATIC, method('java/lang/Thread', 'yield', '()V'),
      GETSTATIC, done, PUTSTATIC, n, RETURN,
    ],
  },
  {
    // Unsafe.getUnsafe().park(false, 0L); caught = 1
    name: 'parker', desc: '()V', code: [
      INVOKESTATIC, method('sun/misc/Unsafe', 'getUnsafe', '()Lsun/misc/Unsafe;'), ICONST_0, LCONST_0,
      INVOKEVIRTUAL, method('sun/misc/Unsafe', 'park', '(ZJ)V'), ICONST_1, PUTSTATIC, caught, RETURN,
    ],
  },
];

/** What one scenario does: the threads it starts (in order) and how it runs them; the lock its trace follows. */
interface Scenario {
  readonly lock: 'S' | 'C';
  readonly slice?: number;
  run(ctx: Ctx): Promise<void>;
}

interface Ctx {
  readonly jvm: Jvm;
  readonly clock: VirtualClock;
  spawn(name: string, desc?: string, args?: JValue[]): JThread;
  /** One scheduler run, its answer recorded in the trace. */
  run(): Promise<void>;
  /** Runs, advancing the virtual clock while threads wait on time, the answer recorded. */
  runClock(): Promise<void>;
  note(s: string): void;
}

const SCENARIOS: Record<string, Scenario> = {
  'producer-consumer': {
    lock: 'S',
    run: async (x) => {
      x.spawn('produce', '(I)V', [20]);
      x.spawn('consume', '(I)V', [20]);
      await x.runClock();
    },
  },
  'notify-one-of-three': {
    lock: 'S',
    run: async (x) => {
      for (let i = 0; i < 3; i++) x.spawn('waiter');
      x.spawn('notifyOne');
      x.spawn('notifyEvery');
      await x.runClock();
    },
  },
  'timed-wait-times-out': {
    lock: 'S',
    run: async (x) => {
      x.spawn('timedWait');
      await x.run();
      x.clock.advance(100);
      x.note('clock +100 ms');
      await x.run();
    },
  },
  'notify-before-timeout': {
    lock: 'S',
    run: async (x) => {
      x.spawn('timedWait');
      x.spawn('notifyOne');
      await x.run();
      x.clock.advance(200);
      x.note('clock +200 ms');
      await x.run();
    },
  },
  'interrupt-during-wait': {
    lock: 'S',
    run: async (x) => {
      const t = x.spawn('waitCatch');
      await x.run();
      x.jvm.threads.interrupt(t);
      x.note('interrupt thread 0');
      await x.run();
    },
  },
  'interrupt-then-notify': {
    lock: 'S',
    run: async (x) => {
      const t = x.spawn('waitCatch');
      await x.run();
      x.spawn('notifyEvery');
      x.jvm.threads.interrupt(t);
      x.note('interrupt thread 0');
      await x.run();
    },
  },
  'init-and-wait': {
    lock: 'C',
    run: async (x) => {
      x.spawn('getX', '()I');
      x.spawn('waiterOnC');
      x.spawn('getX', '()I');
      x.spawn('notifyEveryOnC');
      await x.runClock();
    },
  },
  contended: {
    lock: 'S',
    slice: 1000,
    run: async (x) => {
      x.spawn('holder');
      x.spawn('entrant');
      await x.runClock();
    },
  },
  'sleep-yield-park': {
    lock: 'S',
    run: async (x) => {
      x.spawn('sleeper');
      x.spawn('yielder');
      const p = x.spawn('parker');
      await x.runClock();
      x.jvm.threads.unpark(p);
      x.note('unpark thread 2');
      await x.run();
    },
  },
};

/** The trace being written, while a scenario runs: execute's wrapper appends to it. */
let recording: { lines: string[]; index: (t: JThread) => string; owner: () => string } | null = null;
const proto = Scheduler.prototype as unknown as { execute(t: JThread): void };
const execute = proto.execute;
beforeAll(() => {
  proto.execute = function (this: Scheduler, t: JThread): void {
    execute.call(this, t);
    if (recording !== null) recording.lines.push(`${recording.index(t)} ${t.state} owner=${recording.owner()}`);
  };
});
afterAll(() => {
  proto.execute = execute;
});

async function trace(mode: KernelMode, name: string, scenario: Scenario): Promise<string> {
  const clock = new VirtualClock();
  const jvm = jvmInMode(mode, { bootJars: BOOT, nowMs: clock.nowMs, setTimer: clock.setTimer, stdout: () => {}, stderr: () => {} });
  try {
    jvm.loader.defineLibraryClass('S', assembleClass('S', METHODS, [
      ['n', 'I'], ['done', 'I'], ['flag', 'I'], ['caught', 'I'], ['full', 'I'], ['value', 'I'], ['sum', 'I'],
    ]));
    jvm.loader.defineLibraryClass('C', assembleClass('C', [
      { name: '<clinit>', desc: '()V', access: ACC_PUBLIC_STATIC, code: [INVOKESTATIC, method('S', 'burn', '()V'), BIPUSH, 5, PUTSTATIC, { c: ['field', 'C', 'x', 'I'] }, RETURN] },
    ], [['x', 'I']]));
    const s = jvm.loader.loadBoot('S')!;
    const lockClass: JClass = jvm.loader.loadBoot(scenario.lock)!;
    if (scenario.slice !== undefined) jvm.threads.slice = scenario.slice;
    const threads: JThread[] = [];
    const lines: string[] = [];
    const byToken = (token: number): string => {
      const i = threads.findIndex((t) => t.token === token);
      return i < 0 ? '?' : String(i);
    };
    recording = {
      lines,
      index: (t) => String(threads.indexOf(t)),
      owner: () => {
        const m = lockClass.mirror ? monitorOf(jvm.mirror(lockClass)) : null;
        const token = m?.ownerToken ?? 0;
        return token === 0 ? '-' : byToken(token);
      },
    };
    const ctx: Ctx = {
      jvm,
      clock,
      spawn: (method, desc = '()V', args = []) => {
        const m: JMethod = s.methods.get(method + desc)!;
        const t = jvm.threads.spawn(null, m, args);
        threads.push(t);
        lines.push(`spawn ${threads.length - 1} ${method}`);
        return t;
      },
      run: async () => {
        lines.push(`run: ${await jvm.threads.run()}`);
      },
      runClock: async () => {
        lines.push(`run with clock: ${await runWithClock(jvm, clock)}`);
      },
      note: (text) => lines.push(text),
    };
    await scenario.run(ctx);
    recording = null;
    for (const [i, t] of threads.entries()) {
      lines.push(`thread ${i}: ${t.state}, uncaught ${t.uncaught === null ? '-' : classOf(t.uncaught).name}`);
    }
    lines.push(STATICS.map((f) => `${f}=${String(getStatic(s, s.findField(f, 'I')!))}`).join(' '));
    return lines.join('\n') + '\n';
  } finally {
    recording = null;
    jvm.dispose();
  }
}

describe('the scheduler\'s decisions, as traced before the hand-off was made cheaper', () => {
  for (const mode of ['typescript', 'loop'] as const) {
    for (const [name, scenario] of Object.entries(SCENARIOS)) {
      it(`${mode}: ${name}`, async () => {
        await expect(await trace(mode, name, scenario)).toMatchFileSnapshot(`scheduler-trace/${mode}-${name}.txt`);
      });
    }
  }
});
