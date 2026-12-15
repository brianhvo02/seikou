/*
 * Original code for Seikou: a minimal driver of the C instruction loop, for tests: it enters one static method with
 * its arguments on a native thread and runs it in C to its return, or to the first exit it does not handle. Nothing in
 * the player uses it.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JMethod } from '../loader';
import { JThread } from '../threads';
import type { JValue } from '../values';
import type { NativeModule } from './module';
import { codeFor, codeRejection, type JvmTables } from './tables';
import {
  EXIT_BUDGET,
  EXIT_CALL,
  EXIT_INIT_CLASS,
  EXIT_MONITOR,
  EXIT_NEEDS_STACK,
  EXIT_NO_ROOM,
  EXIT_RESOLVE,
  EXIT_RETURNED,
  EXIT_THROW,
  EXIT_THROW_NEW,
  EXIT_UNSUPPORTED,
  NO_OPCODE,
} from './layout';
import {
  createNativeThread,
  growNativeThread,
  nativeFrame,
  nativeRecord,
  popNativeFrame,
  pushNativeFrame,
  readSlot,
  writeSlot,
} from './threads-native';

/** How a run of executeNative ended. */
export interface NativeOutcome {
  /** EXIT_RETURNED, EXIT_THROW_NEW or EXIT_BUDGET. */
  readonly exit: number;
  /** The method's return value at EXIT_RETURNED (undefined for a void method). */
  readonly value?: JValue | undefined;
  /** The exit's first detail: for EXIT_THROW_NEW, which exception (a THROW_NEW_ value). */
  readonly exitA: number;
  /** The exit's second detail. */
  readonly exitB: number;
  /** The method's pc at the exit: its return instruction, the instruction that throws, or the one the budget stopped before. */
  readonly pc: number;
  /** What is left of the whole budget: the budget less every instruction counted. */
  readonly budgetLeft: number;
}

/** executeNative's answer for a method whose code failed the check made before it is written (tables.ts codeFor): the loop never ran. */
export interface NativeRejection {
  readonly exit: 'rejected';
  /** Why the check rejected the code (what VerifyError would say). */
  readonly reason: string;
}

/** Options of executeNative. */
export interface NativeRunOptions {
  /** The instructions the whole run may take (default: no limit); at the limit it ends with EXIT_BUDGET. */
  readonly budget?: number;
  /** The budget given to each call of the C loop (default 1,000,000); the run calls it again while it stops for the budget. */
  readonly slice?: number;
  /**
   * A thread with frames in the block and none on it now (createNativeThread), to run on and leave as it was found;
   * without one a thread is made for the run and finished after it.
   */
  readonly thread?: JThread;
}

/** The exit kinds by number, for messages. */
const EXIT_NAMES: Readonly<Record<number, string>> = {
  [EXIT_NEEDS_STACK]: 'NEEDS_STACK', [EXIT_BUDGET]: 'BUDGET', [EXIT_RETURNED]: 'RETURNED', [EXIT_CALL]: 'CALL',
  [EXIT_RESOLVE]: 'RESOLVE', [EXIT_INIT_CLASS]: 'INIT_CLASS', [EXIT_THROW_NEW]: 'THROW_NEW', [EXIT_THROW]: 'THROW',
  [EXIT_MONITOR]: 'MONITOR', [EXIT_NO_ROOM]: 'NO_ROOM', [EXIT_UNSUPPORTED]: 'UNSUPPORTED',
};

/** Thread ids for the threads the driver makes, far from the scheduler's. */
let nextThreadId = 1 << 30;

/**
 * Runs the static method `m` of the virtual machine `jvm` (made with the C module, JvmOptions.native) in C, with
 * `args` as JValues of its argument types, on a thread of its own: the method's code is written into the block
 * (codeFor), the arguments into its first locals by descriptor, and its frame pushed; then the C loop runs it, again
 * and again while it stops for the budget, growing the thread's areas when it asks (EXIT_NEEDS_STACK). It answers at
 * EXIT_RETURNED with the return value read by the method's return type, at EXIT_THROW_NEW with which exception and
 * its detail (no exception object is made), and at EXIT_BUDGET when `opts.budget` runs out, and with a NativeRejection, without
 * running anything, when the method's code fails the check codeFor makes; the thread is left with no frames. Any other exit throws an error naming it (EXIT_UNSUPPORTED names the opcode and its pc). Every view of
 * the block is read afresh after each call of the C loop.
 */
export function executeNative(
  jvm: { readonly tables: JvmTables | undefined },
  native: NativeModule,
  m: JMethod,
  args: readonly JValue[],
  opts: NativeRunOptions = {},
): NativeOutcome | NativeRejection {
  if (!m.isStatic) throw new Error(`executeNative runs static methods only, not ${m.nativeKey}`);
  const own = opts.thread === undefined;
  let t: JThread;
  if (opts.thread !== undefined) {
    t = opts.thread;
  } else {
    t = new JThread(nextThreadId++, null);
    if (createNativeThread(jvm, t) === null) throw new Error('no room in the heap for a native thread');
  }
  const n = t.native;
  if (n === null || !n.live || n.depth() !== 0) throw new Error(`thread #${t.id} has no frames in the block or is running some`);
  try {
    return run(native, t, m, args, opts);
  } finally {
    while (n.live && n.depth() > 0) popNativeFrame(t);
    if (own) n.finish();
  }
}

function run(native: NativeModule, t: JThread, m: JMethod, args: readonly JValue[], opts: NativeRunOptions): NativeOutcome | NativeRejection {
  const code = m.code;
  if (code === null) throw new Error(`${m.nativeKey} has no code`);
  if (codeFor(m) === 0) {
    const reason = codeRejection(m);
    if (reason !== undefined) return { exit: 'rejected', reason };
    throw new Error(`${m.nativeKey} has no code in the block`);
  }
  const slots = Math.max(code.maxLocals, m.argSlots) + code.maxStack;
  for (;;) {
    const pushed = pushNativeFrame(t, m, 0);
    if (pushed === 'pushed') break;
    if (pushed === 'overflow' || growNativeThread(t, slots, 1) !== 'grown') throw new Error(`no room on thread #${t.id} for ${m.nativeKey}`);
  }
  let at = 0;
  m.argTypes.forEach((desc, i) => {
    writeSlot(t, at, desc, args[i]!);
    at += desc === 'J' || desc === 'D' ? 2 : 1;
  });
  const n = t.native!;
  let left = opts.budget ?? Infinity;
  const slice = opts.slice ?? 1_000_000;
  for (;;) {
    const give = Math.min(slice, left);
    const exit = native.run(n.at, give);
    // the C code may have written anything in the block: every read below goes through the views as they are now
    const rec = nativeRecord(t);
    left -= give - (exit === EXIT_BUDGET ? 0 : rec.budget);
    switch (exit) {
      case EXIT_BUDGET:
        if (left > 0) continue;
        return { exit, exitA: 0, exitB: 0, pc: rec.pc, budgetLeft: 0 };
      case EXIT_NEEDS_STACK:
        if (growNativeThread(t, rec.exitA, rec.exitB) !== 'grown') throw new Error(`thread #${t.id} cannot grow to ${rec.exitA} slots and ${rec.exitB} frames`);
        continue;
      case EXIT_RETURNED: {
        const base = nativeFrame(t, n.depth() - 1).base;
        const value = rec.exitA === 0 ? undefined : readSlot(t, base, m.returnType);
        return { exit, value, exitA: rec.exitA, exitB: rec.exitB, pc: rec.pc, budgetLeft: left };
      }
      case EXIT_THROW_NEW:
        return { exit, exitA: rec.exitA, exitB: rec.exitB, pc: rec.pc, budgetLeft: left };
      case EXIT_UNSUPPORTED: {
        const what = rec.exitA === NO_OPCODE ? 'a frame it cannot run' : `opcode 0x${rec.exitA.toString(16)}${rec.exitB !== 0 ? ` (wide 0x${rec.exitB.toString(16)})` : ''}`;
        throw new Error(`the C loop does not carry out ${what} at pc ${rec.pc} of ${m.nativeKey}`);
      }
      default:
        throw new Error(`the C loop exited with ${EXIT_NAMES[exit] ?? exit} at pc ${rec.pc} of ${m.nativeKey}, which this driver does not handle`);
    }
  }
}
