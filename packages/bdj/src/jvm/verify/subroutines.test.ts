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

const SWAP = 0x5f, ALOAD_3 = 0x2d, ASTORE_3 = 0x4e, ATHROW = 0xbf;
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

  it('judges a jsr by the list it has when it is followed, in the order of the code going round', () => {
    const S: Item[] = [L('s'), ASTORE_1, ICONST_0, J(IFEQ, 'b'), RET, 1];
    // the branch out of the subroutine reaches the second call, and the first call's return reaches it before it is followed
    expect(verdict([J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S])).toBe(true);
    // it reaches the third call: the second call's return comes only when the ret is followed again, after the third call
    expect(verdict([J(JSR, 's'), J(JSR, 's'), L('b'), J(JSR, 's'), RETURN, ...S])).toEqual({ reason: 'recursive-jsr', at: 'b' });
    expect(verdict([J(JSR, 's'), L('b'), J(JSR, 's'), J(JSR, 's'), RETURN, ...S])).toBe(true);
    // the call branched to is before the subroutine in the code and the path that clears it after: found cleared, going round
    expect(verdict([J(GOTO, 'main'), L('b'), J(JSR, 's'), RETURN, ...S, L('main'), J(JSR, 's'), J(GOTO, 'b')])).toBe(true);
    expect(verdict([J(GOTO, 'main'), L('b'), J(JSR, 's'), RETURN, ...S, L('main'), J(JSR, 's'), J(JSR, 's'), J(GOTO, 'b')])).toEqual({ reason: 'recursive-jsr', at: 'b' });
    expect(verdict([J(GOTO, 'main'), ...S, L('main'), J(JSR, 's'), NOP, L('b'), J(JSR, 's'), RETURN])).toBe(true);
    expect(verdict([J(GOTO, 'main'), ...S, L('main'), J(JSR, 's'), J(GOTO, 'c'), L('b'), J(JSR, 's'), RETURN, L('c'), J(GOTO, 'b')])).toEqual({ reason: 'recursive-jsr', at: 'b' });
  });

  it('refuses return addresses of two subroutines that meet on the stack, and makes them unusable in a local', () => {
    const fork: Item[] = [ICONST_0, J(IFEQ, 'b'), J(JSR, 's1'), L('b'), J(JSR, 's2')];
    expect(verdict([...fork, L('s1'), J(GOTO, 'x'), L('s2'), J(GOTO, 'x'), L('x'), POP, RETURN])).toEqual({ reason: 'stack-merge', at: 'x' });
    expect(verdict([...fork, L('s1'), ASTORE_1, J(GOTO, 'x'), L('s2'), ASTORE_1, J(GOTO, 'x'), L('x'), RETURN])).toBe(true);
    expect(verdict([...fork, L('s1'), ASTORE_1, J(GOTO, 'x'), L('s2'), ASTORE_1, J(GOTO, 'x'), L('x'), RET, 1])).toEqual({ reason: 'return-address', at: 'x' });
    // two activations of one subroutine are one type
    expect(verdict([ICONST_0, J(IFEQ, 'b'), J(JSR, 's'), L('b'), J(JSR, 's'), L('s'), POP, RETURN])).toBe(true);
    // an address that is dead after its return is still its subroutine's: it meets another's as one in use would
    expect(verdict([ICONST_0, J(IFEQ, 'b'), J(JSR, 's'), J(GOTO, 'x'), L('b'), J(JSR, 't'), L('x'), POP, RETURN, L('s'), DUP, ASTORE_1, RET, 1, L('t'), J(GOTO, 'x')])).toEqual({ reason: 'stack-merge', at: 'x' });
    // a branch back to a subroutine's first instruction with another subroutine's address
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, J(JSR, 't'), RETURN, L('t'), J(GOTO, 's')])).toEqual({ reason: 'stack-merge', at: 's' });
    // two addresses of two subroutines swapped on the stack: each is still its own
    expect(verdict([J(JSR, 's'), RETURN, L('s'), J(JSR, 't'), RETURN, L('t'), SWAP, ASTORE_1, ASTORE_2, RET, 1])).toBe(true);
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

  it('refuses a subroutine with two ret instructions', () => {
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_0, ICONST_0, J(IFEQ, 'b'), RET, 0, L('b'), RET, 0])).toMatchObject({ reason: 'subroutine' });
    expect(verdict([J(JSR, 's1'), RETURN, L('s1'), ASTORE_0, ICONST_0, J(IFNE, 'x'), J(JSR, 's2'), L('x'), RET, 0, L('s2'), ASTORE_1, RET, 0])).toMatchObject({ reason: 'subroutine' });
  });

  it('keeps after a return only the subroutines the ret was still inside: an outer one the subroutine is also called without is left', () => {
    // s is called from the method and from inside t: its ret is inside s alone, and after it t's address returns nowhere
    expect(verdict([J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), L('r'), RET, 2, L('s'), ASTORE_1, RET, 1])).toEqual({ reason: 'return-address', at: 'r' });
    // t may still end by return, or return on a path that does not call s
    expect(verdict([J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
    expect(verdict([J(JSR, 's'), J(JSR, 't'), RETURN, L('t'), ASTORE_2, ICONST_0, J(IFEQ, 'k'), J(JSR, 's'), RETURN, L('k'), RET, 2, L('s'), ASTORE_1, RET, 1])).toBe(true);
    // called only from inside t, s leaves t in the list
    expect(verdict([J(JSR, 't'), RETURN, L('t'), ASTORE_2, J(JSR, 's'), J(JSR, 's'), RET, 2, L('s'), ASTORE_1, RET, 1])).toBe(true);
    // three levels and two: C is entered inside [A, B] and inside [A]; after its ret B is left and A is not
    const abc = (b: Item[], a: Item[]): Item[] => [
      J(JSR, 'A'), RETURN, L('A'), ASTORE_1, ICONST_0, J(IFEQ, 'viaB'), J(JSR, 'C'), ...a, L('viaB'), J(JSR, 'B'), L('ra'), RET, 1,
      L('B'), ASTORE_2, J(JSR, 'C'), L('rb'), ...b, L('C'), ASTORE_3, RET, 3,
    ];
    expect(verdict(abc([RETURN], [J(GOTO, 'ra')]))).toBe(true);
    expect(verdict(abc([RET, 2], [J(GOTO, 'ra')]))).toEqual({ reason: 'return-address', at: 'rb' });
    // B may return through A's address, leaving both
    expect(verdict(abc([RET, 1], [RETURN]))).toBe(true);
  });

  it('never meets two subroutines in opposite orders in two lists', () => {
    // each of A and B calls the other on a path: whichever is entered first never has the other before it
    const both = (first: string, second: string): Item[] => [
      ICONST_0, J(IFEQ, 'via'), J(JSR, first), RETURN, L('via'), J(JSR, second), RETURN,
      L('A'), ASTORE_1, ICONST_0, J(IFEQ, 'X'), J(JSR, 'B'), RETURN,
      L('B'), ASTORE_2, ICONST_0, J(IFEQ, 'X'), J(JSR, 'A'), RETURN, L('X'), RETURN,
    ];
    expect(verdict(both('A', 'B'))).toBe(true);
    expect(verdict(both('B', 'A'))).toBe(true);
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

  it('hides the caller\'s objects not yet initialised from the subroutine, and gives back the ones it left alone', () => {
    const NEWO: Item[] = [NEW, C(['class', OBJ])];
    const init: Item[] = [INVOKESPECIAL, objInit];
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, ...init, RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
    // the subroutine can neither read one nor call its constructor, on any path
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, ...init, RETURN, L('s'), ASTORE_1, L('use'), ALOAD_2, POP, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, POP, RETURN, L('s'), ASTORE_1, L('use'), ALOAD_2, ...init, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, ...init, RETURN, L('s'), ASTORE_1, ICONST_0, J(IFEQ, 'r'), L('use'), ALOAD_2, POP, RETURN, L('r'), RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    // so a constructor cannot run twice through a copy the subroutine did not touch
    expect(verdict([...NEWO, DUP, ASTORE_2, ASTORE_3, J(JSR, 's'), ALOAD_3, ...init, RETURN, L('s'), ASTORE_1, L('use'), ALOAD_2, ...init, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    // an untouched local is the caller's own at each call: not yet initialised at one, initialised or another object at the next
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, ...init, J(JSR, 's'), RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, ...init, ...NEWO, ASTORE_2, J(JSR, 's'), ALOAD_2, ...init, RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
    // one overwritten by the subroutine has the subroutine's type
    expect(verdict([...NEWO, ASTORE_2, J(JSR, 's'), L('use'), ALOAD_2, ...init, RETURN, L('s'), ASTORE_1, ACONST_NULL, ASTORE_2, RET, 1])).toMatchObject({ reason: 'uninitialised' });
  });

  it('makes an object not yet initialised unusable on the stack across a jsr or a ret, and one the subroutine made after it', () => {
    const NEWO: Item[] = [NEW, C(['class', OBJ])];
    const init: Item[] = [INVOKESPECIAL, objInit];
    expect(verdict([...NEWO, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, RET, 1])).toBe(true);
    expect(verdict([...NEWO, J(JSR, 's'), L('use'), ...init, RETURN, L('s'), ASTORE_1, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([...NEWO, J(JSR, 's'), L('s'), POP, POP, RETURN])).toBe(true);
    expect(verdict([...NEWO, J(JSR, 's'), L('s'), POP, L('use'), ...init, RETURN])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, ...NEWO, RET, 1])).toBe(true);
    expect(verdict([J(JSR, 's'), L('use'), ...init, RETURN, L('s'), ASTORE_1, ...NEWO, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([J(JSR, 's'), L('use'), ALOAD_2, ...init, RETURN, L('s'), ASTORE_1, ...NEWO, ASTORE_2, RET, 1])).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([J(JSR, 's'), RETURN, L('s'), ASTORE_1, ...NEWO, ASTORE_2, RET, 1])).toBe(true);
    // made and initialised inside the subroutine, it is an object like any other after
    expect(verdict([J(JSR, 's'), ALOAD_2, INVOKEVIRTUAL, C(['method', OBJ, 'hashCode', '()I']), POP, RETURN, L('s'), ASTORE_1, ...NEWO, DUP, ...init, ASTORE_2, RET, 1])).toBe(true);
  });

  it('lets a stack with an unusable slot stay as it is, at a leader and inside a block, and never change', () => {
    const NEWO: Item[] = [NEW, C(['class', OBJ])];
    const STRING: Item[] = [LDC_W, C(['string', 'x'])];
    const S: Item[] = [L('s'), ASTORE_1, RET, 1];
    // an unusable slot takes whatever meets it later; nothing takes an unusable slot later
    expect(verdict([...NEWO, J(JSR, 's'), POP, ACONST_NULL, J(JSR, 's'), POP, RETURN, ...S])).toBe(true);
    expect(verdict([...NEWO, J(JSR, 's'), POP, ICONST_0, J(JSR, 's'), POP, RETURN, ...S])).toBe(true);
    expect(verdict([...NEWO, J(JSR, 's'), POP, ...NEWO, J(JSR, 's'), POP, RETURN, ...S])).toBe(true);
    expect(verdict([ACONST_NULL, J(JSR, 's'), POP, ...NEWO, J(JSR, 's'), POP, RETURN, ...S])).toEqual({ reason: 'stack-merge', at: 's' });
    // another slot of that stack widens at a leader: null, then a String
    expect(verdict([ACONST_NULL, ...NEWO, J(JSR, 's'), POP, POP, ...STRING, ...NEWO, J(JSR, 's'), POP, POP, RETURN, ...S])).toEqual({ reason: 'stack-merge', at: 's' });
    // a local widens and the stack does not
    expect(verdict([ACONST_NULL, ASTORE_2, L('h'), ...NEWO, J(JSR, 's'), POP, ...STRING, ASTORE_2, J(GOTO, 'h'), ...S])).toBe(true);
    // the subroutine loads that local over the unusable slot: the stack changes at the instruction after the load, inside a block
    expect(verdict([ACONST_NULL, ASTORE_2, L('h'), ...NEWO, J(JSR, 's'), POP, ...STRING, ASTORE_2, J(GOTO, 'h'), L('s'), ASTORE_1, ALOAD_2, L('after'), POP, RET, 1])).toEqual({ reason: 'stack-merge', at: 'after' });
    // the same load before the subroutine makes its own object: no unusable slot under it
    expect(verdict([ACONST_NULL, ASTORE_2, J(JSR, 's'), POP, ...STRING, ASTORE_2, J(JSR, 's'), POP, RETURN, L('s'), ASTORE_1, ALOAD_2, POP, ...NEWO, RET, 1])).toBe(true);
    // without a subroutine nothing changes: two objects not yet initialised that meet refuse, a widening slot inside a block does not
    expect(verdict([ICONST_0, J(IFEQ, 'k'), ...NEWO, J(GOTO, 'c'), L('k'), ...NEWO, L('c'), POP, RETURN])).toEqual({ reason: 'stack-merge', at: 'c' });
    expect(verdict([ACONST_NULL, ASTORE_2, L('h'), ICONST_0, ALOAD_2, POP, POP, ...STRING, ASTORE_2, J(GOTO, 'h')])).toBe(true);
  });

  it('keeps a copy of this the subroutine left alone as the call had it, unless a constructor call was made inside', () => {
    const init = { name: '<init>', access: 0x0001, maxLocals: 4 };
    const SUPER: Item[] = [INVOKESPECIAL, objInit];
    const S: Item[] = [L('s'), ASTORE_1, RET, 1];
    // one call is made with this perhaps initialised: after the other call it is not, as before it
    expect(verdict([J(JSR, 's'), ICONST_0, J(IFEQ, 'k'), ALOAD_0, ...SUPER, L('k'), J(JSR, 's'), ACONST_NULL, ATHROW, ...S], init)).toBe(true);
    // called before and after: whether the constructor call was made is the ret's frame's to say, and it cannot
    expect(verdict([J(JSR, 's'), ALOAD_0, ...SUPER, J(JSR, 's'), L('r'), RETURN, ...S], init)).toEqual({ reason: 'constructor', at: 'r' });
    // made inside through a copy, on every path or on one
    expect(verdict([ALOAD_0, ASTORE_3, J(JSR, 's'), RETURN, L('s'), ASTORE_1, ALOAD_3, ...SUPER, RET, 1], init)).toBe(true);
    expect(verdict([ALOAD_0, ASTORE_3, J(JSR, 's'), ALOAD_0, L('again'), ...SUPER, RETURN, L('s'), ASTORE_1, ALOAD_3, ...SUPER, RET, 1], init)).toEqual({ reason: 'uninitialised', at: 'again' });
    expect(verdict([ALOAD_0, ASTORE_3, J(JSR, 's'), L('use'), ALOAD_0, ...SUPER, RETURN, L('s'), ASTORE_1, ICONST_0, J(IFEQ, 'r'), ALOAD_3, ...SUPER, L('r'), RET, 1], init)).toEqual({ reason: 'wrong-type', at: 'use' });
    // made on one path of an inner subroutine: the outer one's caller cannot use its copy either
    expect(verdict([
      ALOAD_0, ASTORE_3, J(JSR, 't'), L('use'), ALOAD_0, ...SUPER, RETURN, L('t'), ASTORE_2, J(JSR, 's'), RET, 2,
      L('s'), ASTORE_1, ICONST_0, J(IFEQ, 'r'), ALOAD_3, ...SUPER, L('r'), RET, 1,
    ], init)).toEqual({ reason: 'wrong-type', at: 'use' });
  });

  it('gives a handler over a jsr the frame the subroutine is given too: the caller\'s objects not yet initialised are hidden', () => {
    const NEWO: Item[] = [NEW, C(['class', OBJ])];
    const init: Item[] = [INVOKESPECIAL, objInit];
    const S: Item[] = [L('s'), ASTORE_1, RET, 1];
    const H = { handlers: [['t0', 't1', 'h', null]] as const };
    expect(verdict([...NEWO, ASTORE_2, L('t0'), J(JSR, 's'), L('t1'), ALOAD_2, ...init, RETURN, ...S, L('h'), POP, L('use'), ALOAD_2, ...init, RETURN], H)).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([...NEWO, ASTORE_2, ...NEWO, ASTORE_3, L('t0'), J(JSR, 's'), L('t1'), RETURN, ...S, L('h'), POP, L('use'), ALOAD_3, ...init, RETURN], H)).toEqual({ reason: 'wrong-type', at: 'use' });
    // the handler leaves the object alone, or there is none, or what it covers is no jsr
    expect(verdict([...NEWO, ASTORE_2, L('t0'), J(JSR, 's'), L('t1'), ALOAD_2, ...init, RETURN, ...S, L('h'), POP, RETURN], H)).toBe(true);
    expect(verdict([ACONST_NULL, ASTORE_2, L('t0'), J(JSR, 's'), L('t1'), ALOAD_2, POP, RETURN, ...S, L('h'), POP, ALOAD_2, POP, RETURN], H)).toBe(true);
    expect(verdict([...NEWO, ASTORE_2, L('t0'), NOP, L('t1'), ALOAD_2, ...init, RETURN, L('h'), POP, ALOAD_2, ...init, RETURN], H)).toBe(true);
    expect(verdict([...NEWO, ASTORE_2, L('t0'), J(GOTO, 'c'), L('t1'), L('c'), ALOAD_2, ...init, RETURN, L('h'), POP, ALOAD_2, ...init, RETURN], H)).toBe(true);
    // this of a constructor is not hidden
    expect(verdict([L('t0'), J(JSR, 's'), L('t1'), ALOAD_0, ...init, RETURN, ...S, L('h'), POP, ALOAD_0, ...init, RETURN], { ...H, name: '<init>', access: 0x0001, maxLocals: 2 })).toBe(true);
  });

  it('carries a constructor call that throws inside a subroutine to the caller: a handler that rets leaves this unusable', () => {
    const init: Item[] = [INVOKESPECIAL, objInit];
    const H = { handlers: [['t0', 't1', 'h', null]] as const, name: '<init>', access: 0x0001, maxLocals: 2 };
    const S: Item[] = [L('s'), ASTORE_1, L('t0'), ...init, ACONST_NULL, ATHROW, L('t1'), L('h'), POP, RET, 1];
    expect(verdict([ALOAD_0, J(JSR, 's'), L('use'), ALOAD_0, ...init, RETURN, ...S], H)).toEqual({ reason: 'wrong-type', at: 'use' });
    expect(verdict([ALOAD_0, J(JSR, 's'), L('r'), RETURN, ...S], H)).toEqual({ reason: 'constructor', at: 'r' });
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
    const out = { changed: false, work: 0, inverted: false };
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
    expect(out.inverted).toBe(false);
    expect(mergeLists(ab, ba, W, out).length).toBe(W);
    // and the merge says so, since which one is kept depends on which list came first: the flow refuses
    expect(out.inverted).toBe(true);
    mergeLists(enterSubroutine(enterSubroutine(enterSubroutine(NO_SUBROUTINES, W, 10), W, 20), W, 30), enterSubroutine(enterSubroutine(NO_SUBROUTINES, W, 10), W, 30), W, out);
    expect(out.inverted).toBe(false);
  });

  it('gives the continuation of a ret the caller\'s list, with what the subroutine touched added to each level', () => {
    const out = { changed: false, work: 0, inverted: false };
    const site = enterSubroutine(NO_SUBROUTINES, W, 10);
    touchLocal(site, W, 0);
    const inside = enterSubroutine(site, W, 20);
    touchLocal(inside, W, 5);
    const after = leaveByRet(inside, site, W, 1, out);
    expect([...after]).toEqual([10, 0b100001, 0]);
    expect([...site]).toEqual([10, 1, 0]);
    expect(leaveByRet(enterSubroutine(NO_SUBROUTINES, W, 20), NO_SUBROUTINES, W, 0, out)).toBe(NO_SUBROUTINES);
  });

  it('keeps of the caller\'s list only the subroutines the ret\'s list holds before the one returned from', () => {
    const out = { changed: false, work: 0, inverted: false };
    const list = (...subs: number[]): Int32Array => subs.reduce<Int32Array>((l, sub) => enterSubroutine(l, W, sub), NO_SUBROUTINES);
    // the subroutine at 30 was entered with [10, 20] here and with [10] elsewhere: its list is [10, 30]
    expect([...leaveByRet(list(10, 30), list(10, 20), W, 1, out)]).toEqual([10, 0, 0]);
    // 20 was dropped and entered again inside 30: it is after 30 in the ret's list, and no longer the caller's
    expect([...leaveByRet(list(10, 30, 20), list(10, 20), W, 1, out)]).toEqual([10, 0, 0]);
    expect(leaveByRet(list(30), list(10, 20), W, 0, out)).toBe(NO_SUBROUTINES);
    expect([...leaveByRet(list(10, 20, 30), list(10, 20), W, 2, out)]).toEqual([10, 0, 0, 20, 0, 0]);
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
    for (const k of [200, 400, 3000]) {
      const r = verifyCodeCounted(nest(k), FACTS);
      expect(r.verdict, String(k)).toMatchObject(overBudget);
      expect(r.work, String(k)).toBeLessThan(WORK_BUDGET * 1.05);
    }
  });

  it('pays for a subroutine\'s calls once each: twice the calls, about twice the work', () => {
    const calls = (m: number, locals = 100): VerifyInput => {
      const items: Item[] = [];
      for (let i = 0; i < m; i++) items.push(J(JSR_W, 's'));
      items.push(RETURN, L('s'), WIDE, 0x3a, (locals - 1) >> 8, (locals - 1) & 255, ICONST_0, ISTORE_0, WIDE, RET, (locals - 1) >> 8, (locals - 1) & 255);
      return method(items, { maxLocals: locals, maxStack: 1 }).input;
    };
    const [a, b] = [1000, 2000].map((m) => verifyCodeCounted(calls(m), FACTS));
    expect([a!.verdict.ok, b!.verdict.ok]).toEqual([true, true]);
    expect(b!.work / a!.work).toBeLessThan(2.2);
    expect(b!.work).toBeLessThan(2000 * 100 * 12);
    // 5,000 calls in a frame of 400 locals fit the budget; 13,000 (all a method's code holds) do not, and stop at it
    const many = verifyCodeCounted(calls(5000, 400), FACTS);
    expect(many.verdict.ok).toBe(true);
    expect(many.work).toBeLessThan(WORK_BUDGET);
    const most = verifyCodeCounted(calls(13000, 400), FACTS);
    expect(most.verdict).toMatchObject(overBudget);
    expect(most.work).toBeLessThan(WORK_BUDGET * 1.05);
    expect(verifyCodeCounted(calls(13000, 4), FACTS).verdict.ok).toBe(true);
  });

  it('pays for a stack with an unusable slot by its depth at each instruction, each time a block is followed', () => {
    /** After `first`: an unusable slot under `ints` ints, a block of `nops` instructions, then `end`. */
    const under = (ints: number, nops: number, first: readonly Item[] = [], end: readonly Item[] = [RETURN]): VerifyInput => {
      const items: Item[] = [...first, L('top'), NEW, C(['class', OBJ]), J(JSR, 's'), L('s'), POP];
      for (let i = 0; i < ints; i++) items.push(ICONST_0);
      for (let i = 0; i < nops; i++) items.push(NOP);
      items.push(...end);
      return method(items, { maxStack: ints + 3, maxLocals: 6 }).input;
    };
    const deep = verifyCodeCounted(under(60, 60000), FACTS);
    expect(deep.verdict.ok).toBe(true);
    expect(deep.work).toBeGreaterThan(60000 * 60);
    expect(deep.work).toBeLessThan(60000 * (61 + 12));
    // the stacks kept for it count as frames: 1,000 slots at 5,000 instructions are more than the verifier keeps
    const wide = verifyCodeCounted(under(1000, 5000), FACTS);
    expect(wide.verdict).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(wide.work).toBeLessThan(WORK_BUDGET);
    // a block followed three times (three classes shifted down three locals, one place a pass) costs three passes
    const typed = (n: string): Item[] => [ACONST_NULL, 0xc0, C(['class', n])];
    const first: Item[] = [...typed('p/Integer'), ASTORE_2, ...typed('p/Number'), ASTORE_3, ...typed(OBJ), 0x3a, 4];
    const pops: Item[] = Array<Item>(21).fill(POP);
    const once = verifyCodeCounted(under(20, 20000, first, [...pops, RETURN]), FACTS);
    const thrice = verifyCodeCounted(under(20, 20000, first, [...pops, ALOAD_3, ASTORE_2, 0x19, 4, ASTORE_3, J(GOTO, 'top')]), FACTS);
    expect([once.verdict.ok, thrice.verdict.ok]).toEqual([true, true]);
    expect(thrice.work / once.work).toBeGreaterThan(2.5);
    expect(thrice.work / once.work).toBeLessThan(3.5);
  });

  it('counts nothing more for a method without subroutines', () => {
    const plain = verifyCodeCounted(method([ICONST_0, ISTORE_0, NOP, ILOAD_0, POP, RETURN]).input, FACTS);
    expect(plain.verdict.ok).toBe(true);
    expect(plain.work).toBeLessThan(200);
  });
});
