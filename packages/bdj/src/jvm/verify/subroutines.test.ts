/*
 * Original code for Seikou: the bytecode verifier's subroutine rules on small methods written with labels: one test
 * for each rule (a return address is usable only while its activation lasts, a ret returns to the jsr that began it,
 * what a subroutine leaves alone keeps the caller's type), the lists' own operations, and the cost of the worst
 * nests. Written from the Java Virtual Machine Specification, Java SE 8 edition (4.10.2.5 and jsr, jsr_w and ret in
 * chapter 6), only.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { assembleClass, type AsmMethod, type Const } from '../../../../../tests/helpers/jvm-asm';
import { handFacts } from '../../../../../tests/helpers/verify-facts';
import { parseClassFile } from '../classfile';
import { verifyInputOf } from './facts';
import { WORK_BUDGET, verifyCode, verifyCodeCounted } from './flow';
import { NO_SUBROUTINES, enterSubroutine, leaveByRet, levelWords, mergeLists, subroutineAt, touchLocal } from './subroutines';
import type { VerifyInput, VerifyVerdict } from './types';

const OBJ = 'java/lang/Object';
const FACTS = handFacts({
  'java/lang/String': {},
  'p/Me': {},
  'p/Number': {},
  'p/Integer': { superName: 'p/Number' },
  'p/Long': { superName: 'p/Number' },
});

type Item = number | { readonly c: Const } | { readonly l: string } | { readonly j: number; readonly to: string };
type Handler = readonly [start: string, end: string, handler: string, type: string | null];
interface Shape {
  readonly desc?: string;
  readonly name?: string;
  readonly access?: number;
  readonly maxStack?: number;
  readonly maxLocals?: number;
  readonly handlers?: readonly Handler[];
  readonly major?: number;
}

const L = (l: string): Item => ({ l });
const J = (op: number, to: string): Item => ({ j: op, to });
const C = (c: Const): Item => ({ c });

/** Lays `items` out: where each label is, and the code with every branch's offset filled in. */
function layout(items: readonly Item[]): { code: NonNullable<AsmMethod['code']>; at: Map<string, number> } {
  const at = new Map<string, number>();
  const size = (it: Item): number => (typeof it === 'number' ? 1 : 'c' in it ? 2 : 'l' in it ? 0 : it.j === 0xc8 || it.j === 0xc9 ? 5 : 3);
  let pc = 0;
  for (const it of items) {
    if (typeof it === 'object' && 'l' in it) at.set(it.l, pc);
    pc += size(it);
  }
  const code: (number | { c: Const })[] = [];
  pc = 0;
  for (const it of items) {
    const here = pc;
    pc += size(it);
    if (typeof it === 'number' || 'c' in it) code.push(it);
    else if ('j' in it) {
      const off = at.get(it.to)! - here;
      if (it.j === 0xc8 || it.j === 0xc9) code.push(it.j, (off >>> 24) & 255, (off >> 16) & 255, (off >> 8) & 255, off & 255);
      else code.push(it.j, (off >> 8) & 255, off & 255);
    }
  }
  return { code, at };
}

/** The verifier's input for one static method assembled into a class of its own, and where its labels are. */
function method(items: readonly Item[], s: Shape = {}): { input: VerifyInput; at: (label: string) => number } {
  const { code, at } = layout(items);
  const pcOf = (l: string): number => at.get(l) ?? Number.NaN;
  const bytes = assembleClass(
    'p/Me',
    [{
      name: s.name ?? 'run', desc: s.desc ?? '()V', code, access: s.access ?? 0x0009, maxStack: s.maxStack, maxLocals: s.maxLocals,
      handlers: (s.handlers ?? []).map(([a, b, h, t]) => [pcOf(a), pcOf(b), pcOf(h), t] as const),
    }],
    [],
    OBJ,
    { major: s.major ?? 49 },
  );
  const cf = parseClassFile(bytes);
  return { input: verifyInputOf(cf, cf.methods[0]!)!, at: pcOf };
}
/** What the verifier answers for the method: true, or the reason and the label (or pc) it was refused at. */
function verdict(items: readonly Item[], s: Shape = {}): true | { reason: string; at: string | number } | VerifyVerdict {
  const m = method(items, s);
  const v = verifyCode(m.input, FACTS);
  if (v.ok === true) return true;
  if (v.ok === 'load') return v;
  const { at } = layout(items);
  const label = [...at].find(([, pc]) => pc === v.pc)?.[0];
  return { reason: v.reason, at: label ?? v.pc };
}

const NOP = 0x00, ACONST_NULL = 0x01, ICONST_0 = 0x03, ICONST_1 = 0x04, LCONST_1 = 0x0a, LDC_W = 0x13;
const ILOAD_0 = 0x1a, ALOAD_0 = 0x2a, ALOAD_2 = 0x2c, ISTORE_0 = 0x3b, ISTORE_2 = 0x3d, ISTORE_3 = 0x3e;
const ASTORE_0 = 0x4b, ASTORE_1 = 0x4c, ASTORE_2 = 0x4d, POP = 0x57, DUP = 0x59, IDIV = 0x6c, IINC = 0x84;
const IFEQ = 0x99, IFNE = 0x9a, GOTO = 0xa7, JSR = 0xa8, RET = 0xa9, IRETURN = 0xac, RETURN = 0xb1;
const INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, NEW = 0xbb, WIDE = 0xc4, JSR_W = 0xc9;
const str: Item[] = [LDC_W, C(['string', 's'])];
const length = C(['method', 'java/lang/String', 'length', '()I']);
const objInit = C(['method', OBJ, '<init>', '()V']);
const throwing: Item[] = [ICONST_1, ICONST_0, IDIV, POP];

describe('a return address is usable only while its activation lasts', () => {
  it('accepts a subroutine called from two places, by jsr and by jsr_w, through a narrow and a wide ret', () => {
    expect(verdict([J(JSR, 's'), J(JSR, 's'), RETURN, L('s'), ASTORE_0, RET, 0])).toBe(true);
    expect(verdict([J(JSR_W, 's'), RETURN, L('s'), ASTORE_0, RET, 0])).toBe(true);
    expect(verdict([J(JSR, 's'), RETURN, L('s'), WIDE, 0x3a, 1, 0x2c, WIDE, RET, 1, 0x2c], { maxLocals: 0x12d })).toBe(true);
  });

  it('refuses a ret through a local that holds something else', () => {
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, ICONST_0, ISTORE_0 + 1, L('r'), RET, 1])).toEqual({ reason: 'return-address', at: 'r' });
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_1, ICONST_0, J(IFEQ, 'r'), ACONST_NULL, ASTORE_1, L('r'), RET, 1])).toEqual({ reason: 'return-address', at: 'r' });
    expect(verdict([ACONST_NULL, ASTORE_0, L('r'), RET, 0])).toEqual({ reason: 'return-address', at: 'r' });
  });

  it('refuses a stale address kept in a local: the second activation returns through the first one\'s', () => {
    // the subroutine keeps its address in local 1 the first time and in local 2 the second, and returns through 1
    expect(verdict([
      ICONST_0, ISTORE_0, J(JSR, 's'), ILOAD_0, J(IFNE, 'end'), J(JSR, 's'), L('end'), RETURN,
      L('s'), ILOAD_0, J(IFNE, 'second'), ASTORE_1, J(GOTO, 'r'), L('second'), ASTORE_2, L('r'), IINC, 0, 1, L('ret'), RET, 1,
    ])).toEqual({ reason: 'return-address', at: 'ret' });
  });

  it('refuses a stale address kept on the stack', () => {
    // the address stays on the stack over the return and is stored by the caller: it is no address any more
    expect(verdict([J(JSR, 's'), ASTORE_2, L('r'), RET, 2, L('s'), DUP, ASTORE_1, RET, 1])).toEqual({ reason: 'return-address', at: 'r' });
    // left where it is and thrown away, it harms nothing
    expect(verdict([J(JSR, 's'), POP, RETURN, L('s'), DUP, ASTORE_1, RET, 1])).toBe(true);
  });

  it('refuses a stale address copied by dup into another local', () => {
    expect(verdict([
      ICONST_0, ISTORE_0, J(JSR, 's'), ILOAD_0, J(IFNE, 'end'), IINC, 0, 1, L('r'), RET, 2, L('end'), RETURN,
      L('s'), DUP, ASTORE_1, ASTORE_2, RET, 1,
    ])).toEqual({ reason: 'return-address', at: 'r' });
    // and used by another subroutine
    expect(verdict([
      ICONST_0, ISTORE_0, J(JSR, 's'), ILOAD_0, J(IFNE, 'end'), IINC, 0, 1, J(JSR, 't'), L('end'), RETURN,
      L('s'), DUP, ASTORE_1, ASTORE_2, RET, 1,
      L('t'), POP, L('r'), RET, 2,
    ])).toEqual({ reason: 'return-address', at: 'r' });
  });

  it('refuses a stale address carried through a handler that covers code inside and outside the subroutine', () => {
    expect(verdict([
      ICONST_0, ISTORE_0, J(JSR, 's'),
      L('hs'), ILOAD_0, J(IFNE, 'end'), IINC, 0, 1, ...throwing, J(GOTO, 'end'),
      L('s'), ASTORE_1, RET, 1, L('he'),
      L('end'), RETURN,
      L('h'), POP, L('r'), RET, 1,
    ], { handlers: [['hs', 'he', 'h', null]] })).toEqual({ reason: 'return-address', at: 'r' });
  });

  it('lets a handler wholly inside a subroutine return from it', () => {
    expect(verdict([
      J(JSR, 's'), RETURN, L('s'), ASTORE_1, L('hs'), ...throwing, L('he'), L('r'), RET, 1, L('h'), POP, J(GOTO, 'r'),
    ], { handlers: [['hs', 'he', 'h', null]] })).toBe(true);
    // one that also covers the call may be entered with no activation: it may run, and may not ret
    expect(verdict([
      L('hs'), J(JSR, 's'), RETURN, L('s'), ASTORE_1, ...throwing, RET, 1, L('he'), L('h'), POP, RETURN,
    ], { handlers: [['hs', 'he', 'h', null]] })).toBe(true);
  });

  it('refuses the load of a return address', () => {
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, L('load'), ALOAD_0, ASTORE_1, RET, 1])).toEqual({ reason: 'wrong-type', at: 'load' });
  });
});

describe('which subroutine a ret leaves', () => {
  it('refuses jsr of a subroutine from inside itself', () => {
    expect(verdict([
      ICONST_0, ISTORE_0, J(JSR, 's'), RETURN, L('s'), ASTORE_1, ILOAD_0, J(IFNE, 'x'), IINC, 0, 1, L('again'), J(JSR, 's'), RETURN, L('x'), RET, 1,
    ])).toEqual({ reason: 'recursive-jsr', at: 'again' });
  });

  it('accepts a ret that leaves two levels, and the inner address is dead after it', () => {
    expect(verdict([J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, RET, 0])).toBe(true);
    // back in the caller of the outer subroutine, the inner one's address in local 1 returns nowhere
    expect(verdict([J(JSR, 's1'), L('r'), RET, 1, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, RET, 0])).toEqual({ reason: 'return-address', at: 'r' });
    // and it is dead as a value, not only for want of its subroutine in the list
    const v = verifyCode(method([J(JSR, 's1'), L('r'), RET, 1, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, RET, 0]).input, FACTS);
    expect(v.ok === false && v.detail).toBe('local 1 holds no return address a ret may go through');
  });

  it('accepts nested subroutines, the outer address in a local or on the stack while the inner one runs', () => {
    expect(verdict([J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, RET, 1])).toBe(true);
    expect(verdict([J(JSR, 's1'), RETURN, L('s1'), J(JSR, 's2'), ASTORE_0, RET, 0, L('s2'), ASTORE_1, RET, 1])).toBe(true);
    expect(verdict([J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), J(JSR, 's'), RET, 2, L('s'), ASTORE_1, RET, 1])).toBe(true);
  });

  it('accepts a subroutine left by goto or by return, with no ret at all', () => {
    expect(verdict([J(JSR, 's'), L('back'), RETURN, L('s'), ASTORE_0, J(GOTO, 'back')])).toBe(true);
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, RETURN])).toBe(true);
  });

  it('keeps a local the subroutine touched usable after it is left by goto only where the types agree', () => {
    // local 2 is an int before the call and on the way out: the same type where the paths meet
    expect(verdict([ICONST_0, ISTORE_2, ICONST_0, J(IFEQ, 'out'), J(JSR, 's'), L('s'), POP, ICONST_1, ISTORE_2, L('out'), 0x1c, IRETURN], { desc: '()I' })).toBe(true);
    // a reference on the way out: unusable where they meet
    expect(verdict([ICONST_0, ISTORE_2, ICONST_0, J(IFEQ, 'out'), J(JSR, 's'), L('s'), POP, ACONST_NULL, ASTORE_2, L('out'), 0x1c, IRETURN], { desc: '()I' })).toEqual({ reason: 'wrong-type', at: 'out' });
  });

  it('accepts a subroutine called again after it was left by goto, and one first reached from inside another', () => {
    expect(verdict([
      ICONST_0, ISTORE_0, L('top'), J(JSR, 't'), J(GOTO, 'x'),
      L('t'), ASTORE_1, IINC, 0, 1, ILOAD_0, J(IFEQ, 'x'), RET, 1,
      L('x'), ILOAD_0, J(IFEQ, 'top'), RETURN,
    ])).toBe(true);
    expect(verdict([
      ICONST_0, ISTORE_0, J(JSR, 'a'), ILOAD_0, J(IFNE, 'out'), RETURN,
      L('a'), ASTORE_1, ILOAD_0, J(IFEQ, 'out'), RET, 1,
      L('out'), J(JSR, 's'), RETURN, L('s'), ASTORE_2, RET, 2,
    ])).toBe(true);
  });

  it('refuses a subroutine with two ret instructions, and one that returns to calls from different subroutines', () => {
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, ICONST_0, J(IFEQ, 'b'), RET, 0, L('b'), RET, 0])).toMatchObject({ reason: 'subroutine' });
    expect(verdict([J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, ICONST_0, J(IFNE, 'x'), J(JSR, 's2'), L('x'), RET, 0, L('s2'), ASTORE_1, RET, 0])).toMatchObject({ reason: 'subroutine' });
    expect(verdict([J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), RET, 2, L('s'), ASTORE_1, RET, 1])).toMatchObject({ reason: 'subroutine' });
  });

  it('answers jsr-version for jsr, jsr_w and ret from version 51, reached or not', () => {
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, RET, 0], { major: 51 })).toEqual({ reason: 'jsr-version', at: 0 });
    expect(verdict([RETURN, L('j'), J(JSR_W, 's'), RETURN, L('s'), ASTORE_0, RETURN], { major: 52 })).toEqual({ reason: 'jsr-version', at: 'j' });
    expect(verdict([RETURN, L('r'), RET, 0], { major: 51 })).toEqual({ reason: 'jsr-version', at: 'r' });
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, RET, 0], { major: 50 })).toBe(true);
  });
});

describe('what a subroutine leaves alone keeps the caller\'s type', () => {
  it('keeps a local of two types at two calls when the subroutine does not touch it', () => {
    expect(verdict([
      ...str, ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, length, POP, ICONST_1, ISTORE_2, J(JSR, 's'), 0x1c, IRETURN,
      L('s'), ASTORE_1, RET, 1,
    ], { desc: '()I' })).toBe(true);
  });

  it('gives a local the subroutine stored to the subroutine\'s type', () => {
    expect(verdict([
      ...str, ASTORE_2, J(JSR, 's'), L('use'), ALOAD_2, INVOKEVIRTUAL, length, IRETURN, L('s'), ASTORE_1, ICONST_1, ISTORE_2, RET, 1,
    ], { desc: '()I' })).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([
      ...str, ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, length, IRETURN, L('s'), ASTORE_1, ICONST_1, ISTORE_3, RET, 1,
    ], { desc: '()I' })).toBe(true);
  });

  it('counts what an inner subroutine stored as touched by the outer one, and what was stored on the way to a handler', () => {
    const use: Item[] = [L('use'), ALOAD_2, INVOKEVIRTUAL, length, IRETURN];
    expect(verdict([
      ...str, ASTORE_2, J(JSR, 's1'), ...use, L('s1'), ASTORE_0, J(JSR, 's2'), RET, 0, L('s2'), ASTORE_1, ICONST_1, ISTORE_2, RET, 1,
    ], { desc: '()I' })).toEqual({ reason: 'wrong-type', at: 'use' });
    // the store is under a handler of the subroutine's, which goes on to the ret: after other covered instructions, and first
    for (const before of [throwing, []]) {
      expect(verdict([
        ...str, ASTORE_2, J(JSR, 's'), ...use,
        L('s'), ASTORE_1, L('hs'), ...before, ICONST_1, ISTORE_2, ...throwing, L('he'), ACONST_NULL, POP, L('r'), RET, 1, L('h'), POP, J(GOTO, 'r'),
      ], { desc: '()I', handlers: [['hs', 'he', 'h', null]] })).toEqual({ reason: 'wrong-type', at: 'use' });
    }
    // the handler is the only way to the ret
    expect(verdict([
      ...str, ASTORE_2, J(JSR, 's'), ...use,
      L('s'), ASTORE_1, L('hs'), ICONST_1, ISTORE_2, ...throwing, L('he'), ICONST_0, IRETURN, L('h'), POP, RET, 1,
    ], { desc: '()I', handlers: [['hs', 'he', 'h', null]] })).toEqual({ reason: 'wrong-type', at: 'use' });
    // only read under the handler: the type all calls share
    expect(verdict([
      ...str, ASTORE_2, J(JSR, 's'), ...use,
      L('s'), ASTORE_1, L('hs'), ...throwing, ALOAD_2, POP, ...throwing, L('he'), L('r'), RET, 1, L('h'), POP, J(GOTO, 'r'),
    ], { desc: '()I', handlers: [['hs', 'he', 'h', null]] })).toBe(true);
  });

  it('counts a local the subroutine only reads as touched: it has the type all the calls share', () => {
    const integerOf = C(['method', 'p/Integer', 'valueOf', '(I)Lp/Integer;']);
    const longOf = C(['method', 'p/Long', 'valueOf', '(J)Lp/Long;']);
    const body: Item[] = [L('s'), ASTORE_1, ALOAD_2, INVOKEVIRTUAL, C(['method', 'p/Number', 'intValue', '()I']), POP, RET, 1];
    expect(verdict([
      ICONST_1, INVOKESTATIC, integerOf, ASTORE_2, J(JSR, 's'), ALOAD_2, L('use'), INVOKEVIRTUAL, C(['method', 'p/Integer', 'intValue', '()I']), POP,
      LCONST_1, INVOKESTATIC, longOf, ASTORE_2, J(JSR, 's'), RETURN, ...body,
    ])).toEqual({ reason: 'not-assignable', at: 'use' });
    expect(verdict([
      ICONST_1, INVOKESTATIC, integerOf, ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, C(['method', 'p/Number', 'intValue', '()I']), POP,
      LCONST_1, INVOKESTATIC, longOf, ASTORE_2, J(JSR, 's'), RETURN, ...body,
    ])).toBe(true);
  });

  it('keeps an object not yet initialised in a local the subroutine leaves alone, and nowhere else', () => {
    expect(verdict([NEW, C(['class', OBJ]), ASTORE_2, J(JSR, 's'), ALOAD_2, INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
    // read by the subroutine, or initialised by it: unusable after
    expect(verdict([NEW, C(['class', OBJ]), ASTORE_2, J(JSR, 's'), L('use'), ALOAD_2, INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, ALOAD_2, POP, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([NEW, C(['class', OBJ]), ASTORE_2, J(JSR, 's'), L('use'), ALOAD_2, POP, RETURN, L('s'), ASTORE_1, ALOAD_2, INVOKESPECIAL, objInit, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    // on the stack at a jsr
    expect(verdict([NEW, C(['class', OBJ]), L('j'), J(JSR, 's'), INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1])).toEqual({ reason: 'uninitialised', at: 'j' });
  });

  it('follows a constructor\'s call of its superclass\'s into and past a subroutine', () => {
    const init = { name: '<init>', access: 0x0001, maxLocals: 2 };
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_1, ALOAD_0, INVOKESPECIAL, objInit, RET, 1], init)).toBe(true);
    expect(verdict([J(JSR, 's'), ALOAD_0, INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1], init)).toBe(true);
    expect(verdict([ALOAD_0, J(JSR, 's'), INVOKESPECIAL, objInit, RETURN, L('s'), ASTORE_1, RET, 1], init)).toBe(true);
    expect(verdict([J(JSR, 's'), L('r'), RETURN, L('s'), ASTORE_1, RET, 1], init)).toEqual({ reason: 'constructor', at: 'r' });
  });

  it('refuses stacks of different depths or of types with nothing in common where two calls meet', () => {
    expect(verdict([J(JSR, 's'), ICONST_0, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, RET, 1])).toEqual({ reason: 'stack-merge', at: 's' });
    expect(verdict([ICONST_0, J(JSR, 's'), POP, ACONST_NULL, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, RET, 1])).toEqual({ reason: 'stack-merge', at: 's' });
    expect(verdict([ICONST_0, J(JSR, 's'), POP, ICONST_1, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
  });

  it('refuses stack slots of types with nothing in common where any two paths meet', () => {
    const fork = (a: Item[], b: Item[], use: Item[]): Item[] => [ICONST_0, J(IFEQ, 'a'), ...b, J(GOTO, 'join'), L('a'), ...a, L('join'), ...use];
    expect(verdict(fork([ICONST_1], [ACONST_NULL], [POP, RETURN]))).toEqual({ reason: 'stack-merge', at: 'join' });
    expect(verdict(fork([NEW, C(['class', OBJ])], [ACONST_NULL], [POP, RETURN]))).toEqual({ reason: 'stack-merge', at: 'join' });
    expect(verdict(fork([...str], [ACONST_NULL], [POP, RETURN]))).toBe(true);
  });
});

describe('the subroutine lists', () => {
  const W = levelWords(40);

  it('enters a subroutine at the end of the list with nothing touched, and marks a local in every level', () => {
    expect(W).toBe(3);
    const one = enterSubroutine(NO_SUBROUTINES, W, 10);
    const two = enterSubroutine(one, W, 20);
    expect([...two]).toEqual([10, 0, 0, 20, 0, 0]);
    expect(touchLocal(two, W, 33)).toBe(true);
    expect(touchLocal(two, W, 33)).toBe(false);
    expect([...two]).toEqual([10, 0, 2, 20, 0, 2]);
    expect([subroutineAt(two, W, 10), subroutineAt(two, W, 20), subroutineAt(two, W, 30)]).toEqual([0, 1, -1]);
    expect([...one]).toEqual([10, 0, 0]);
  });

  it('merges two lists to the subroutines both hold in the same order, with either one\'s touched locals', () => {
    const out = { changed: false, work: 0 };
    const a = enterSubroutine(enterSubroutine(NO_SUBROUTINES, W, 10), W, 20);
    touchLocal(a, W, 1);
    const b = enterSubroutine(enterSubroutine(NO_SUBROUTINES, W, 10), W, 20);
    touchLocal(b, W, 2);
    expect(mergeLists(a, b, W, out)).toBe(a);
    expect(out.changed).toBe(true);
    expect([...a]).toEqual([10, 6, 0, 20, 6, 0]);
    mergeLists(a, b, W, out);
    expect(out.changed).toBe(false);
    // the outer one dropped and the inner one kept; then nothing in common
    const inner = enterSubroutine(NO_SUBROUTINES, W, 20);
    touchLocal(inner, W, 0);
    const kept = mergeLists(a, inner, W, out);
    expect([[...kept], out.changed]).toEqual([[20, 7, 0], true]);
    expect([...mergeLists(kept, enterSubroutine(NO_SUBROUTINES, W, 10), W, out)]).toEqual([]);
    expect(mergeLists(kept, NO_SUBROUTINES, W, out)).toBe(NO_SUBROUTINES);
    // two orders: what is kept is in the order of both
    const ba = enterSubroutine(enterSubroutine(NO_SUBROUTINES, W, 20), W, 10);
    const ab = enterSubroutine(enterSubroutine(NO_SUBROUTINES, W, 10), W, 20);
    expect(mergeLists(ab, ba, W, out).length).toBe(W);
  });

  it('gives the continuation of a ret the caller\'s list, with what the subroutine touched added to each level', () => {
    const site = enterSubroutine(NO_SUBROUTINES, W, 10);
    touchLocal(site, W, 0);
    const inside = enterSubroutine(site, W, 20);
    touchLocal(inside, W, 5);
    const after = leaveByRet(inside, site, W, 1);
    expect([...after]).toEqual([10, 0b100001, 0]);
    expect([...site]).toEqual([10, 1, 0]);
    expect(leaveByRet(enterSubroutine(NO_SUBROUTINES, W, 20), NO_SUBROUTINES, W, 0)).toBe(NO_SUBROUTINES);
  });
});

describe('the cost of subroutines', () => {
  /** `k` subroutines, each calling the next one twice: 2^k ways down for a verifier that follows each call. */
  const nest = (k: number): VerifyInput => {
    const items: Item[] = [J(JSR_W, 's1'), J(JSR_W, 's1'), RETURN];
    for (let i = 1; i <= k; i++) {
      items.push(L(`s${i}`), WIDE, 0x3a, i >> 8, i & 255);
      if (i < k) items.push(J(JSR_W, `s${i + 1}`), J(JSR_W, `s${i + 1}`));
      items.push(WIDE, RET, i >> 8, i & 255);
    }
    return method(items, { maxLocals: k + 1, maxStack: 1 }).input;
  };
  const overBudget = { ok: false, reason: 'unsupported' };

  it('verifies a nest of subroutines each called twice in work that grows as a power of its depth, not as 2 to it', () => {
    const work = [8, 16, 32, 64].map((k) => {
      const r = verifyCodeCounted(nest(k), FACTS);
      expect(r.verdict.ok, String(k)).toBe(true);
      return r.work;
    });
    // doubling the depth costs at most sixteen times the work (the lists are a level deeper at every level): 2^64 ways down, never followed
    for (let i = 1; i < work.length; i++) expect(work[i]! / work[i - 1]!, String(i)).toBeLessThan(16);
    expect(work[3]).toBeLessThan(WORK_BUDGET);
  });

  it('refuses a nest too deep for the budgets, having done no more work than the budget allows', () => {
    for (const k of [100, 400, 3000]) {
      const r = verifyCodeCounted(nest(k), FACTS);
      expect(r.verdict, String(k)).toMatchObject(overBudget);
      expect(r.work, String(k)).toBeLessThan(WORK_BUDGET * 1.05);
    }
  });

  it('pays for a subroutine\'s calls once each: twice the calls, about twice the work', () => {
    const calls = (m: number): VerifyInput => {
      const items: Item[] = [];
      for (let i = 0; i < m; i++) items.push(J(JSR_W, 's'));
      items.push(RETURN, L('s'), WIDE, 0x3a, 0, 99, ICONST_0, ISTORE_0, WIDE, RET, 0, 99);
      return method(items, { maxLocals: 100, maxStack: 1 }).input;
    };
    const [a, b] = [1000, 2000].map((m) => verifyCodeCounted(calls(m), FACTS));
    expect([a!.verdict.ok, b!.verdict.ok]).toEqual([true, true]);
    expect(b!.work / a!.work).toBeLessThan(2.2);
    expect(b!.work).toBeLessThan(2000 * 100 * 12);
  });

  it('counts nothing more for a method without subroutines', () => {
    const plain = verifyCodeCounted(method([ICONST_0, ISTORE_0, NOP, ILOAD_0, POP, RETURN]).input, FACTS);
    expect(plain.verdict.ok).toBe(true);
    expect(plain.work).toBeLessThan(200);
  });
});
