/*
 * SPDX-License-Identifier: LGPL-3.0-or-later
 *
 * What a native sees of its call, and what its caller gets back, on the TypeScript interpreter and on the C loop: its
 * context (the thread and method of its own call, also in a continuation run after another native), its thread
 * across threads the scheduler interleaves, and each kind of value it answers, also after it preempts its thread.
 * These hold whatever is trimmed of the path a native's call takes out of the C loop and back.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Jvm } from '@seikou/bdj/jvm/jvm';
import type { JMethod } from '@seikou/bdj/jvm/loader';
import { Invoke } from '@seikou/bdj/jvm/interpreter';
import { allocate } from '@seikou/bdj/jvm/store';
import type { JThread } from '@seikou/bdj/jvm/threads';
import type { JValue } from '@seikou/bdj/jvm/values';
import { jvmInMode, type KernelMode } from '../helpers/bdj-modes';
import { assembleClass, type AsmMethod, type Const } from '../helpers/jvm-asm';

const jar = (rel: string): Uint8Array => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
const BOOT = [
  jar('../../packages/bdj-classlib/libbluray-j2se.jar'),
  jar('../../packages/bdj-classlib/libbluray-awt-j2se.jar'),
  jar('../../packages/bdj-classlib/rt-bdj.jar'),
];

const N = 'trip/N';
const ICONST_0 = 0x03, ICONST_1 = 0x04, ICONST_3 = 0x06, IADD = 0x60, POP = 0x57, ARRAYLENGTH = 0xbe, IFNULL = 0xc6;
const IRETURN = 0xac, LRETURN = 0xad, FRETURN = 0xae, DRETURN = 0xaf, RETURN = 0xb1, INVOKESTATIC = 0xb8;
const call = (name: string, desc: string, owner = N): { c: Const } => ({ c: ['method', owner, name, desc] });
const native = (name: string, desc: string): AsmMethod => ({ name, desc, access: 0x0109 }) as AsmMethod;
const code = (name: string, desc: string, body: AsmMethod['code']): AsmMethod => ({ name, desc, access: 0x0009, maxLocals: 1, maxStack: 4, code: body }) as AsmMethod;

interface Ctx { readonly jvm: Jvm; readonly thread: JThread; readonly method: JMethod }

describe.each(['typescript', 'loop'] as const)('a native\'s call, in %s', (mode: KernelMode) => {
  let jvm: Jvm;
  let seenByA: { thread: JThread; method: string; current: JThread | null } | null = null;
  let seenByB: string | null = null;
  const who: { thread: JThread; current: JThread | null }[] = [];

  beforeAll(async () => {
    jvm = jvmInMode(mode, { bootJars: BOOT, nowMs: () => 0, setTimer: (ms, fn) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); }, stdout: () => {}, stderr: () => {} });
    await jvm.boot();
    const fromA = (): JMethod => jvm.loader.loadBoot(N)!.methods.get('fromA()I')!;
    jvm.natives.register({
      // a calls fromA (which calls b), and reads its own context in the continuation, after b's call
      [`${N}.a()I`]: (ctx: Ctx) => new Invoke(fromA(), [], () => {
        seenByA = { thread: ctx.thread, method: ctx.method.name, current: ctx.jvm.currentThread };
        return 1;
      }),
      [`${N}.b()I`]: (ctx: Ctx) => {
        seenByB = ctx.method.name;
        return 5;
      },
      [`${N}.who()I`]: (ctx: Ctx) => {
        who.push({ thread: ctx.thread, current: ctx.jvm.currentThread });
        return 0;
      },
      [`${N}.y()I`]: (ctx: Ctx) => {
        ctx.jvm.threads.yield(ctx.thread);
        return 41;
      },
      [`${N}.ki()I`]: () => -7,
      [`${N}.kl()J`]: () => 2n ** 40n,
      [`${N}.kf()F`]: () => 1.5,
      [`${N}.kd()D`]: () => -0.25,
      [`${N}.kr()Ljava/lang/Object;`]: () => allocate(jvm.loader.arrayOf(jvm.loader.primitive('B')).classId, 4, false),
      [`${N}.kn()Ljava/lang/Object;`]: () => null,
      [`${N}.kv()V`]: () => undefined,
    } as never);
    jvm.loader.defineLibraryClass(N, assembleClass(N, [
      native('a', '()I'), native('b', '()I'), native('who', '()I'), native('y', '()I'),
      native('ki', '()I'), native('kl', '()J'), native('kf', '()F'), native('kd', '()D'),
      native('kr', '()Ljava/lang/Object;'), native('kn', '()Ljava/lang/Object;'), native('kv', '()V'),
      code('callA', '()I', [INVOKESTATIC, call('a', '()I'), IRETURN]),
      code('fromA', '()I', [INVOKESTATIC, call('b', '()I'), IRETURN]),
      code('whoTwice', '()V', [INVOKESTATIC, call('who', '()I'), POP, INVOKESTATIC, call('yield', '()V', 'java/lang/Thread'), INVOKESTATIC, call('who', '()I'), POP, RETURN]),
      code('callY', '()I', [INVOKESTATIC, call('y', '()I'), ICONST_1, IADD, IRETURN]),
      code('ci', '()I', [INVOKESTATIC, call('ki', '()I'), IRETURN]),
      code('cl', '()J', [INVOKESTATIC, call('kl', '()J'), LRETURN]),
      code('cf', '()F', [INVOKESTATIC, call('kf', '()F'), FRETURN]),
      code('cd', '()D', [INVOKESTATIC, call('kd', '()D'), DRETURN]),
      code('cr', '()I', [INVOKESTATIC, call('kr', '()Ljava/lang/Object;'), ARRAYLENGTH, IRETURN]),
      // 0: invokestatic; 3: ifnull 8; 6: iconst_0; ireturn; 8: iconst_1; ireturn
      code('cn', '()I', [INVOKESTATIC, call('kn', '()Ljava/lang/Object;'), IFNULL, 0, 5, ICONST_0, IRETURN, ICONST_1, IRETURN]),
      code('cv', '()I', [INVOKESTATIC, call('kv', '()V'), ICONST_3, IRETURN]),
    ]));
  }, 120_000);

  afterAll(() => jvm.dispose());

  const run = (name: string, desc: string): Promise<JValue | undefined> => jvm.callStatic(N, name, desc, []);

  it('a native\'s context is its own thread and method, read in its continuation after another native ran', async () => {
    expect(await run('callA', '()I')).toBe(1);
    expect(seenByB).toBe('b');
    expect(seenByA).not.toBeNull();
    expect(seenByA!.method).toBe('a');
    expect(seenByA!.thread).toBe(seenByA!.current);
  });

  it('natives on two threads, interleaved by yield between their calls, each see their own thread', async () => {
    who.length = 0;
    const m = jvm.loader.loadBoot(N)!.methods.get('whoTwice()V')!;
    const t1 = jvm.threads.spawn(null, m, []);
    const t2 = jvm.threads.spawn(null, m, []);
    await jvm.threads.run();
    expect(who).toHaveLength(4);
    for (const w of who) expect(w.thread).toBe(w.current);
    expect(who.filter((w) => w.thread === t1)).toHaveLength(2);
    expect(who.filter((w) => w.thread === t2)).toHaveLength(2);
  });

  it('a native that answers and then yields its thread still hands its value to its caller', async () => {
    expect(await run('callY', '()I')).toBe(42);
  });

  it('a native\'s result of each kind reaches its caller', async () => {
    expect(await run('ci', '()I')).toBe(-7);
    expect(await run('cl', '()J')).toBe(2n ** 40n);
    expect(await run('cf', '()F')).toBe(1.5);
    expect(await run('cd', '()D')).toBe(-0.25);
    expect(await run('cr', '()I')).toBe(4);
    expect(await run('cn', '()I')).toBe(1);
    expect(await run('cv', '()I')).toBe(3);
  });
});
