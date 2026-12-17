/*
 * Original code for Seikou: the bytecode verifier's data-flow on small methods written byte by byte: one accepted and
 * one refused method for every reason, a class that must be loaded first, unreachable code, and random bytes. Written
 * from the Java Virtual Machine Specification, Java SE 8 edition (4.10.2 and chapter 6), only.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { assembleClass, type AsmMethod, type Const } from '../../../../../tests/helpers/jvm-asm';
import { handFacts, type HandFacts } from '../../../../../tests/helpers/verify-facts';
import { parseClassFile } from '../classfile';
import { checkStructure } from '../native/code-check';
import { verifyInputOf } from './facts';
import { WORK_BUDGET, verifyCode, verifyCodeCounted } from './flow';
import type { ClassFacts, ClassInfo, VerifyInput, VerifyVerdict } from './types';

const OBJ = 'java/lang/Object';
const HIERARCHY = {
  'java/lang/String': {},
  'java/lang/Class': {},
  'p/Me': {},
  'p/Number': {},
  'p/Integer': { superName: 'p/Number' },
  'p/Long': { superName: 'p/Number' },
  'p/Small': { superName: 'p/Integer' },
  'p/Text': {},
  'p/Error': { superName: 'java/lang/Throwable' },
  'p/Runnable': { isInterface: true },
  'java/lang/Cloneable': { isInterface: true },
  'java/io/Serializable': { isInterface: true },
  'p/Base': { protectedMembers: ['f:I', 'm:()V', '<init>:()V'] },
  'q/Sub': { superName: 'p/Base' },
  'p/Peer': { superName: 'p/Base' },
  'q/Stranger': {},
};
const FACTS = handFacts(HIERARCHY);

type Code = NonNullable<AsmMethod['code']>;
interface Shape {
  readonly desc?: string;
  readonly name?: string;
  readonly access?: number;
  readonly maxStack?: number;
  readonly maxLocals?: number;
  readonly handlers?: AsmMethod['handlers'];
  readonly className?: string;
  readonly superName?: string;
  readonly major?: number;
  readonly facts?: ClassFacts;
  readonly fields?: readonly [string, string][];
}

/** The verifier's input for one method assembled into a class of its own. */
function inputOf(code: Code, s: Shape = {}): VerifyInput {
  const bytes = assembleClass(
    s.className ?? 'p/Me',
    [{ name: s.name ?? 'run', desc: s.desc ?? '()V', code, access: s.access, maxStack: s.maxStack, maxLocals: s.maxLocals, handlers: s.handlers }],
    [],
    s.superName ?? OBJ,
    { major: s.major ?? 49, instanceFields: s.fields },
  );
  const cf = parseClassFile(bytes);
  return verifyInputOf(cf, cf.methods[0]!)!;
}
const verify = (code: Code, s: Shape = {}): VerifyVerdict => verifyCode(inputOf(code, s), s.facts ?? FACTS);
const refused = (v: VerifyVerdict): { reason: string; pc: number } | VerifyVerdict => (v.ok === false ? { reason: v.reason, pc: v.pc } : v);
const accepted = (v: VerifyVerdict): boolean | VerifyVerdict => (v.ok === true ? true : v);

const C = (c: Const): { c: Const } => ({ c });
const cls = (n: string): { c: Const } => C(['class', n]);
const ACC_PUBLIC = 0x0001;
// opcodes
const NOP = 0x00, ACONST_NULL = 0x01, ICONST_0 = 0x03, ICONST_1 = 0x04, LCONST_0 = 0x09, FCONST_0 = 0x0b, LDC_W = 0x13;
const ILOAD_0 = 0x1a, ILOAD_1 = 0x1b, LLOAD_0 = 0x1e, ALOAD_0 = 0x2a, ALOAD_1 = 0x2b, AALOAD = 0x32, IALOAD = 0x2e;
const ISTORE_0 = 0x3b, ISTORE_1 = 0x3c, LSTORE_0 = 0x3f, ASTORE_0 = 0x4b, ASTORE_1 = 0x4c, AASTORE = 0x53;
const POP = 0x57, POP2 = 0x58, DUP = 0x59, DUP_X1 = 0x5a, DUP2 = 0x5c, SWAP = 0x5f, IADD = 0x60;
const IFEQ = 0x99, GOTO = 0xa7, JSR = 0xa8, RET = 0xa9, IRETURN = 0xac, ARETURN = 0xb0, RETURN = 0xb1;
const PUTSTATIC = 0xb3, GETFIELD = 0xb4, PUTFIELD = 0xb5, INVOKEVIRTUAL = 0xb6, INVOKESPECIAL = 0xb7, INVOKESTATIC = 0xb8, INVOKEINTERFACE = 0xb9;
const NEW = 0xbb, NEWARRAY = 0xbc, ANEWARRAY = 0xbd, ARRAYLENGTH = 0xbe, ATHROW = 0xbf, CHECKCAST = 0xc0, MONITORENTER = 0xc2;
const str: Code = [LDC_W, C(['string', 's'])];
const nullOf = (n: string): Code => [ACONST_NULL, CHECKCAST, cls(n)];
const objInit = C(['method', OBJ, '<init>', '()V']);
const intValue = C(['method', 'p/Number', 'intValue', '()I']);

describe('verifyCode: one accepted and one refused method for each reason', () => {
  it('structure: an undefined opcode', () => {
    expect(refused(verify([NOP, 0xfe, RETURN]))).toEqual({ reason: 'structure', pc: 1 });
    const v = verify([NOP, 0xfe, RETURN]);
    expect(v.ok === false && v.detail).toBe('pc 1: undefined opcode 0xfe');
    expect(accepted(verify([NOP, RETURN]))).toBe(true);
  });

  it('stack-underflow', () => {
    expect(refused(verify([POP, RETURN]))).toEqual({ reason: 'stack-underflow', pc: 0 });
    expect(refused(verify([ICONST_0, IADD, RETURN]))).toEqual({ reason: 'stack-underflow', pc: 1 });
    expect(accepted(verify([ICONST_0, POP, RETURN]))).toBe(true);
  });

  it('stack-overflow', () => {
    expect(refused(verify([ICONST_0, ICONST_0, POP2, RETURN], { maxStack: 1 }))).toEqual({ reason: 'stack-overflow', pc: 1 });
    expect(refused(verify([LCONST_0, POP2, RETURN], { maxStack: 1 }))).toEqual({ reason: 'stack-overflow', pc: 0 });
    expect(accepted(verify([ICONST_0, ICONST_0, POP2, RETURN], { maxStack: 2 }))).toBe(true);
  });

  it('stack-merge: depths differ where paths meet', () => {
    // 0 iconst_0; 1 ifeq 6; 4 iconst_0 / nop; 5 nop; 6 return
    expect(refused(verify([ICONST_0, IFEQ, 0, 5, ICONST_0, NOP, RETURN]))).toEqual({ reason: 'stack-merge', pc: 6 });
    expect(accepted(verify([ICONST_0, IFEQ, 0, 5, NOP, NOP, RETURN]))).toBe(true);
  });

  it('local-range: the descriptor\'s arguments past max_locals, whatever the caller counted', () => {
    const input = inputOf([RETURN], { desc: '(II)V', maxLocals: 2 });
    expect(accepted(verifyCode(input, FACTS))).toBe(true);
    expect(refused(verifyCode({ ...input, maxLocals: 1, argSlots: 0 }, FACTS))).toEqual({ reason: 'local-range', pc: 0 });
  });

  it('wrong-type: a slot of another kind than the instruction needs', () => {
    expect(refused(verify([ICONST_0, FCONST_0, IADD, POP, RETURN]))).toEqual({ reason: 'wrong-type', pc: 2 });
    expect(refused(verify([ICONST_1, INVOKEVIRTUAL, intValue, POP, RETURN]))).toEqual({ reason: 'wrong-type', pc: 1 });
    expect(refused(verify([LCONST_0, POP, POP, RETURN]))).toEqual({ reason: 'wrong-type', pc: 1 });
    expect(refused(verify([LCONST_0, LSTORE_0, ICONST_0, ISTORE_1, LLOAD_0, POP2, RETURN]))).toEqual({ reason: 'wrong-type', pc: 4 });
    expect(refused(verify([ICONST_0, ISTORE_0, ALOAD_0, POP, RETURN]))).toEqual({ reason: 'wrong-type', pc: 2 });
    expect(accepted(verify([ICONST_0, ICONST_0, IADD, POP, RETURN]))).toBe(true);
  });

  it('not-assignable: a reference of another class than the instruction needs', () => {
    expect(refused(verify([...str, INVOKEVIRTUAL, intValue, POP, RETURN]))).toEqual({ reason: 'not-assignable', pc: 3 });
    expect(refused(verify([...nullOf('p/Number'), INVOKESTATIC, C(['method', 'p/Me', 'take', '(Lp/Integer;)V']), RETURN]))).toEqual({ reason: 'not-assignable', pc: 4 });
    expect(refused(verify([...str, ATHROW]))).toEqual({ reason: 'not-assignable', pc: 3 });
    expect(refused(verify([...str, ARRAYLENGTH, POP, RETURN]))).toEqual({ reason: 'not-assignable', pc: 3 });
    expect(refused(verify([ICONST_1, NEWARRAY, 6, ICONST_0, IALOAD, POP, RETURN]))).toEqual({ reason: 'not-assignable', pc: 4 });
    expect(accepted(verify([...nullOf('p/Small'), INVOKEVIRTUAL, intValue, POP, RETURN]))).toBe(true);
    expect(accepted(verify([...nullOf('p/Small'), INVOKESTATIC, C(['method', 'p/Me', 'take', '(Lp/Integer;)V']), RETURN]))).toBe(true);
    expect(accepted(verify([...nullOf('p/Error'), ATHROW]))).toBe(true);
    // an interface is Object to the verifier: anything may be passed as one, and nothing but Object is made of one
    expect(accepted(verify([...str, INVOKEINTERFACE, C(['imethod', 'p/Runnable', 'run', '()V']), 1, 0, RETURN]))).toBe(true);
    expect(accepted(verify([...str, INVOKESTATIC, C(['method', 'p/Me', 'take', '(Lp/Runnable;)V']), RETURN]))).toBe(true);
    expect(refused(verify([...nullOf('p/Runnable'), INVOKEVIRTUAL, intValue, POP, RETURN]))).toEqual({ reason: 'not-assignable', pc: 4 });
  });

  it('not-assignable: a value of a sibling class where a class is declared, at each place a value is stored, passed or returned', () => {
    // p/Long and p/Integer are both Numbers; p/Small is an Integer
    const wrong = nullOf('p/Long');
    const right = nullOf('p/Small');
    const putfield = (v: Code): Code => [...nullOf('p/Me'), ...v, PUTFIELD, C(['field', 'p/Me', 'n', 'Lp/Integer;']), RETURN];
    const putstatic = (v: Code): Code => [...v, PUTSTATIC, C(['field', 'p/Me', 's', 'Lp/Integer;']), RETURN];
    const virtualArg = (v: Code): Code => [...nullOf('p/Me'), ...v, INVOKEVIRTUAL, C(['method', 'p/Me', 'give', '(Lp/Integer;)V']), RETURN];
    const specialArg = (v: Code): Code => [NEW, cls('p/Me'), DUP, ...v, INVOKESPECIAL, C(['method', 'p/Me', '<init>', '(Lp/Integer;)V']), POP, RETURN];
    const staticArg = (v: Code): Code => [...v, INVOKESTATIC, C(['method', 'p/Me', 'take', '(Lp/Integer;)V']), RETURN];
    const interfaceArg = (v: Code): Code => [...nullOf('p/Runnable'), ...v, INVOKEINTERFACE, C(['imethod', 'p/Runnable', 'take', '(Lp/Integer;)V']), 2, 0, RETURN];
    const receiver = (v: Code): Code => [...v, INVOKEVIRTUAL, C(['method', 'p/Integer', 'peek', '()V']), RETURN];
    const getfield = (v: Code): Code => [...v, GETFIELD, C(['field', 'p/Integer', 'v', 'I']), POP, RETURN];
    for (const [name, make, pc] of [
      ['putfield', putfield, 8], ['putstatic', putstatic, 4], ['invokevirtual', virtualArg, 8], ['invokespecial', specialArg, 8],
      ['invokestatic', staticArg, 4], ['invokeinterface', interfaceArg, 8], ['a receiver', receiver, 4], ['getfield', getfield, 4],
    ] as const) {
      expect(refused(verify(make(wrong))), name).toEqual({ reason: 'not-assignable', pc });
      expect(accepted(verify(make(right))), name).toBe(true);
    }
    expect(refused(verify([...wrong, ARETURN], { desc: '()Lp/Integer;' }))).toEqual({ reason: 'return-type', pc: 4 });
    expect(accepted(verify([...right, ARETURN], { desc: '()Lp/Integer;' }))).toBe(true);
    // an interface-typed value used as a class needs a checkcast first
    expect(refused(verify(receiver(nullOf('p/Runnable'))))).toEqual({ reason: 'not-assignable', pc: 4 });
    expect(accepted(verify([...nullOf('p/Runnable'), CHECKCAST, cls('p/Integer'), INVOKEVIRTUAL, C(['method', 'p/Integer', 'peek', '()V']), RETURN]))).toBe(true);
  });

  it('uninitialised: an object used before its constructor ran, or initialised twice', () => {
    expect(refused(verify([NEW, cls('p/Number'), INVOKEVIRTUAL, intValue, POP, RETURN]))).toEqual({ reason: 'uninitialised', pc: 3 });
    expect(refused(verify([NEW, cls(OBJ), DUP, DUP, INVOKESPECIAL, objInit, INVOKESPECIAL, objInit, RETURN]))).toEqual({ reason: 'uninitialised', pc: 8 });
    expect(refused(verify([NEW, cls('p/Number'), DUP, INVOKESPECIAL, objInit, POP, RETURN]))).toEqual({ reason: 'uninitialised', pc: 4 });
    expect(refused(verify([NEW, cls(OBJ), ARETURN], { desc: '()Ljava/lang/Object;' }))).toEqual({ reason: 'uninitialised', pc: 3 });
    const numberInit = C(['method', 'p/Number', '<init>', '()V']);
    expect(accepted(verify([NEW, cls('p/Number'), DUP, INVOKESPECIAL, numberInit, INVOKEVIRTUAL, intValue, POP, RETURN]))).toBe(true);
    // every copy of the object is initialised by the one call
    expect(accepted(verify([NEW, cls('p/Number'), DUP, ASTORE_1, INVOKESPECIAL, numberInit, ALOAD_1, INVOKEVIRTUAL, intValue, POP, RETURN]))).toBe(true);
  });

  it('constructor: this before a constructor call, and a return without one', () => {
    const init = { name: '<init>', access: ACC_PUBLIC };
    expect(refused(verify([RETURN], init))).toEqual({ reason: 'constructor', pc: 0 });
    expect(refused(verify([ALOAD_0, INVOKEVIRTUAL, C(['method', OBJ, 'hashCode', '()I']), POP, ALOAD_0, INVOKESPECIAL, objInit, RETURN], init))).toEqual({ reason: 'constructor', pc: 1 });
    expect(refused(verify([ALOAD_0, INVOKESPECIAL, C(['method', 'p/Text', '<init>', '()V']), RETURN], init))).toEqual({ reason: 'constructor', pc: 1 });
    // on one path only: where the paths meet, this is not initialised
    expect(refused(verify([ICONST_0, IFEQ, 0, 7, ALOAD_0, INVOKESPECIAL, objInit, RETURN], init))).toEqual({ reason: 'constructor', pc: 8 });
    expect(refused(verify([ICONST_0, INVOKESTATIC, C(['method', 'p/Me', '<init>', '()V']), RETURN]))).toEqual({ reason: 'constructor', pc: 1 });
    expect(accepted(verify([ALOAD_0, INVOKESPECIAL, objInit, RETURN], init))).toBe(true);
    expect(accepted(verify([ALOAD_0, INVOKESPECIAL, C(['method', 'p/Me', '<init>', '(I)V']), RETURN].flatMap((x, i) => (i === 1 ? [ICONST_0, x] : [x])), init))).toBe(true);
    // a field of the class itself may be set before the call, and nothing else done with this
    const own = C(['field', 'p/Me', 'v', 'I']);
    expect(accepted(verify([ALOAD_0, ICONST_1, PUTFIELD, own, ALOAD_0, INVOKESPECIAL, objInit, RETURN], { ...init, fields: [['v', 'I']] }))).toBe(true);
    expect(refused(verify([ALOAD_0, GETFIELD, own, POP, ALOAD_0, INVOKESPECIAL, objInit, RETURN], { ...init, fields: [['v', 'I']] }))).toEqual({ reason: 'constructor', pc: 1 });
    // Object's own constructor has nothing to call
    expect(accepted(verify([RETURN], { ...init, className: OBJ }))).toBe(true);
  });

  it('constructor: a handler over the constructor call cannot return', () => {
    // 0 aload_0; 1 invokespecial; 4 return; 5 (handler) pop; 6 return
    const v = verify([ALOAD_0, INVOKESPECIAL, objInit, RETURN, POP, RETURN], { name: '<init>', access: ACC_PUBLIC, handlers: [[0, 4, 5, null]] });
    expect(refused(v)).toEqual({ reason: 'constructor', pc: 6 });
  });

  it('return-kind', () => {
    expect(refused(verify([ICONST_0, IRETURN]))).toEqual({ reason: 'return-kind', pc: 1 });
    expect(refused(verify([RETURN], { desc: '()I' }))).toEqual({ reason: 'return-kind', pc: 0 });
    expect(accepted(verify([ICONST_0, IRETURN], { desc: '()I' }))).toBe(true);
    expect(accepted(verify([ICONST_0, IRETURN], { desc: '()Z' }))).toBe(true);
  });

  it('return-type', () => {
    expect(refused(verify([...str, ARETURN], { desc: '()Lp/Integer;' }))).toEqual({ reason: 'return-type', pc: 3 });
    expect(refused(verify([ICONST_1, ANEWARRAY, cls(OBJ), ARETURN], { desc: '()[I' }))).toEqual({ reason: 'return-type', pc: 4 });
    expect(accepted(verify([...nullOf('p/Small'), ARETURN], { desc: '()Lp/Integer;' }))).toBe(true);
    expect(accepted(verify([ACONST_NULL, ARETURN], { desc: '()Lp/Integer;' }))).toBe(true);
  });

  it('handler-type: a catch type that is no Throwable', () => {
    // 0 nop; 1 return; 2 (handler) pop; 3 return
    expect(refused(verify([NOP, RETURN, POP, RETURN], { handlers: [[0, 1, 2, 'p/Text']] }))).toEqual({ reason: 'handler-type', pc: 2 });
    expect(accepted(verify([NOP, RETURN, POP, RETURN], { handlers: [[0, 1, 2, 'p/Error']] }))).toBe(true);
    expect(accepted(verify([NOP, RETURN, ATHROW], { handlers: [[0, 1, 2, null]] }))).toBe(true);
  });

  it('protected: a superclass\'s protected member in another package, on an object of another class', () => {
    const sub = { className: 'q/Sub', superName: 'p/Base' };
    const f = C(['field', 'p/Base', 'f', 'I']);
    const m = C(['method', 'p/Base', 'm', '()V']);
    expect(refused(verify([...nullOf('p/Base'), GETFIELD, f, POP, RETURN], sub))).toEqual({ reason: 'protected', pc: 4 });
    expect(refused(verify([...nullOf('p/Base'), ICONST_0, PUTFIELD, f, RETURN], sub))).toEqual({ reason: 'protected', pc: 5 });
    expect(refused(verify([...nullOf('p/Base'), INVOKEVIRTUAL, m, RETURN], sub))).toEqual({ reason: 'protected', pc: 4 });
    expect(refused(verify([NEW, cls('p/Base'), DUP, INVOKESPECIAL, C(['method', 'p/Base', '<init>', '()V']), POP, RETURN], sub))).toEqual({ reason: 'protected', pc: 4 });
    expect(accepted(verify([...nullOf('q/Sub'), GETFIELD, f, POP, RETURN], sub))).toBe(true);
    expect(accepted(verify([...nullOf('q/Sub'), INVOKEVIRTUAL, m, RETURN], sub))).toBe(true);
    // the same package, and a class that is no subclass (resolution's access check decides there)
    expect(accepted(verify([...nullOf('p/Base'), GETFIELD, f, POP, RETURN], { className: 'p/Peer', superName: 'p/Base' }))).toBe(true);
    expect(accepted(verify([...nullOf('p/Base'), GETFIELD, f, POP, RETURN], { className: 'q/Stranger' }))).toBe(true);
  });

  it('return-address, and the ret targets of a method with a jsr (the subroutine rules are in subroutines.test.ts)', () => {
    // 0 jsr 4; 3 return; 4 astore_0; 5 ret 0
    const reached = verify([JSR, 0, 4, RETURN, ASTORE_0, RET, 0]);
    expect(reached.ok === true && reached.retTargets !== null).toBe(true);
    // 0 jsr 4; 3 return; 4 pop; 5 ret 0
    expect(refused(verify([JSR, 0, 4, RETURN, POP, RET, 0]))).toEqual({ reason: 'return-address', pc: 5 });
    // 0 return; 1 jsr 5; 4 return; 5 astore_0; 6 ret 0
    const v = verify([RETURN, JSR, 0, 4, RETURN, ASTORE_0, RET, 0]);
    expect(v.ok === true && v.retTargets !== null).toBe(true);
  });
});

describe('verifyCode', () => {
  // 0 iconst_0; 1 ifeq 11; 4 aconst_null; 5 checkcast a; 8 goto 15; 11 aconst_null; 12 checkcast b; 15 pop; 16 return
  const fork = (a: string, b: string): Code => [ICONST_0, IFEQ, 0, 10, ACONST_NULL, CHECKCAST, cls(a), GOTO, 0, 7, ACONST_NULL, CHECKCAST, cls(b), POP, RETURN];

  it('asks for a class a merge needs, and accepts once it is there', () => {
    const facts: HandFacts = handFacts(HIERARCHY, ['p/Long']);
    expect(verifyCode(inputOf(fork('p/Long', 'p/Integer')), facts)).toEqual({ ok: 'load', className: 'p/Long' });
    expect(verifyCode(inputOf(fork('p/Long', 'p/Integer')), facts)).toEqual({ ok: 'load', className: 'p/Long' });
    facts.load('p/Long');
    expect(accepted(verifyCode(inputOf(fork('p/Long', 'p/Integer')), facts))).toBe(true);
  });

  it('loads nothing where the names are equal or the target is Object', () => {
    const facts: HandFacts = handFacts(HIERARCHY, ['p/Long', 'p/Integer']);
    expect(accepted(verifyCode(inputOf(fork('p/Long', 'p/Long')), facts))).toBe(true);
    expect(accepted(verifyCode(inputOf([...nullOf('p/Integer'), INVOKEVIRTUAL, C(['method', 'p/Integer', 'intValue', '()I']), POP, RETURN]), facts))).toBe(true);
    expect(accepted(verifyCode(inputOf([...nullOf('p/Integer'), INVOKESTATIC, C(['method', 'p/Me', 'take', '(Ljava/lang/Object;)V']), RETURN]), facts))).toBe(true);
    expect(facts.asked).toEqual([]);
    // a member of Object is one of a superclass: the protected rule asks for the method's own class and for Object, both loaded
    expect(accepted(verifyCode(inputOf([...nullOf('p/Integer'), INVOKEVIRTUAL, C(['method', OBJ, 'hashCode', '()I']), POP, RETURN]), facts))).toBe(true);
    expect(facts.asked).toEqual(['p/Me', OBJ]);
    // a receiver of a superclass's type needs both classes: the target is there, the value's class is not
    expect(verifyCode(inputOf([...nullOf('p/Integer'), INVOKEVIRTUAL, intValue, POP, RETURN]), facts)).toEqual({ ok: 'load', className: 'p/Integer' });
  });

  it('accepts unreachable ill-typed code after a goto', () => {
    // 0 goto 5; 3 iadd; 4 areturn; 5 return
    expect(accepted(verify([GOTO, 0, 5, IADD, ARETURN, RETURN]))).toBe(true);
  });

  it('merges two paths slot by slot: a common superclass is usable, a mixed slot is not', () => {
    const use = (tail: Code): Code => [...fork('p/Long', 'p/Integer').slice(0, -2), ...tail];
    expect(accepted(verify(use([INVOKEVIRTUAL, intValue, POP, RETURN])))).toBe(true);
    expect(refused(verify(use([INVOKEVIRTUAL, C(['method', 'p/Integer', 'intValue', '()I']), POP, RETURN])))).toEqual({ reason: 'not-assignable', pc: 15 });
    // 0 iconst_0; 1 ifeq 9; 4 iconst_0; 5 istore_1; 6 goto 11; 9 aconst_null; 10 astore_1; 11 ...
    const mixed = (tail: Code): Code => [ICONST_0, IFEQ, 0, 8, ICONST_0, ISTORE_1, GOTO, 0, 5, ACONST_NULL, ASTORE_1, ...tail];
    expect(refused(verify(mixed([ILOAD_1, POP, RETURN])))).toEqual({ reason: 'wrong-type', pc: 11 });
    expect(refused(verify(mixed([ALOAD_1, POP, RETURN])))).toEqual({ reason: 'wrong-type', pc: 11 });
    expect(accepted(verify(mixed([RETURN])))).toBe(true);
  });

  it('gives a handler the locals of every instruction it covers and one slot of its catch type', () => {
    // 0 iconst_0; 1 istore_1; 2 aconst_null; 3 astore_1; 4 return; 5 (handler) pop; 6 iload_1 ...: the return is covered
    // after local 1 became a reference, so the handler has an int there on one path and a reference on another
    expect(refused(verify([ICONST_0, ISTORE_1, ACONST_NULL, ASTORE_1, RETURN, POP, ILOAD_1, POP, RETURN], { handlers: [[2, 5, 5, null]] }))).toEqual({ reason: 'wrong-type', pc: 6 });
    expect(accepted(verify([ICONST_0, ISTORE_1, ACONST_NULL, ASTORE_0, RETURN, POP, ILOAD_1, POP, RETURN], { handlers: [[2, 5, 5, null]] }))).toBe(true);
    // a store is not covered by a range that ends at the next instruction: the handler never sees what it stored
    expect(accepted(verify([ICONST_0, ISTORE_1, ACONST_NULL, ASTORE_1, RETURN, POP, ILOAD_1, POP, RETURN], { handlers: [[2, 4, 5, null]] }))).toBe(true);
    // the handler's slot is its catch type: 0 nop; 1 return; 2 invokevirtual p/Error.m
    const m = C(['method', 'p/Error', 'm', '()V']);
    expect(accepted(verify([NOP, RETURN, INVOKEVIRTUAL, m, RETURN], { handlers: [[0, 1, 2, 'p/Error']] }))).toBe(true);
    expect(refused(verify([NOP, RETURN, INVOKEVIRTUAL, m, RETURN], { handlers: [[0, 1, 2, null]] }))).toEqual({ reason: 'not-assignable', pc: 2 });
    expect(refused(verify([NOP, RETURN, POP, RETURN], { handlers: [[0, 1, 2, null]], maxStack: 0 }))).toEqual({ reason: 'stack-overflow', pc: 2 });
  });

  it('gives a handler over a constructor call the object as unusable: the call may have thrown', () => {
    // 0 new; 3 astore_1; 4 aload_1; 5 invokespecial; 8 return; 9 (handler) pop; 10 aload_1; 11 invokespecial; 14 return
    const twice: Code = [NEW, cls(OBJ), ASTORE_1, ALOAD_1, INVOKESPECIAL, objInit, RETURN, POP, ALOAD_1, INVOKESPECIAL, objInit, RETURN];
    expect(refused(verify(twice, { handlers: [[4, 8, 9, null]] }))).toEqual({ reason: 'wrong-type', pc: 10 });
    // the call is the only instruction covered, or the handler only loads the object
    expect(refused(verify(twice, { handlers: [[5, 8, 9, null]] }))).toEqual({ reason: 'wrong-type', pc: 10 });
    expect(refused(verify([NEW, cls(OBJ), ASTORE_1, ALOAD_1, INVOKESPECIAL, objInit, RETURN, POP, ALOAD_1, POP, RETURN], { handlers: [[4, 8, 9, null]] }))).toEqual({ reason: 'wrong-type', pc: 10 });
    // not covered: the load before the call alone, and a handler that leaves the object alone
    expect(accepted(verify(twice, { handlers: [[4, 5, 9, null]] }))).toBe(true);
    expect(accepted(verify([NEW, cls(OBJ), ASTORE_1, ALOAD_1, INVOKESPECIAL, objInit, RETURN, POP, RETURN], { handlers: [[4, 8, 9, null]] }))).toBe(true);
    // another object not yet initialised is as it was: 0 new; 3 astore_1; 4 new; 7 astore_2; 8 aload_1; 9 invokespecial; 12 return; 13 pop; 14 aload_2 ...
    expect(accepted(verify([NEW, cls(OBJ), ASTORE_1, NEW, cls(OBJ), 0x4d, ALOAD_1, INVOKESPECIAL, objInit, RETURN, POP, 0x2c, INVOKESPECIAL, objInit, RETURN], { handlers: [[8, 12, 13, null]] }))).toBe(true);
    // this in a constructor: 0 aload_0; 1 invokespecial; 4 return; 5 (handler) ...: it may throw, and may not touch this
    const init = { name: '<init>', access: ACC_PUBLIC, handlers: [[0, 4, 5, null]] as const };
    expect(accepted(verify([ALOAD_0, INVOKESPECIAL, objInit, RETURN, ATHROW], init))).toBe(true);
    expect(refused(verify([ALOAD_0, INVOKESPECIAL, objInit, RETURN, POP, ALOAD_0, POP, ACONST_NULL, ATHROW], init))).toEqual({ reason: 'wrong-type', pc: 6 });
    expect(refused(verify([ALOAD_0, INVOKESPECIAL, objInit, RETURN, POP, ALOAD_0, INVOKESPECIAL, objInit, RETURN], init))).toEqual({ reason: 'wrong-type', pc: 6 });
    // a store as the last instruction covered shows the handler nothing: 0 iconst_0; 1 istore_1; 2 aconst_null; 3 astore_1; 4 return; 5 pop; 6 iload_1
    expect(accepted(verify([ICONST_0, ISTORE_1, ACONST_NULL, ASTORE_1, RETURN, POP, ILOAD_1, POP, RETURN], { handlers: [[2, 4, 5, null]] }))).toBe(true);
  });

  it('takes an array for an interface only where every array is one, or its elements are primitive', () => {
    const run = C(['imethod', 'p/Runnable', 'run', '()V']);
    // 0 iconst_0; 1 anewarray; 4 invokeinterface
    expect(refused(verify([ICONST_0, ANEWARRAY, cls('p/Text'), INVOKEINTERFACE, run, 1, 0, RETURN]))).toEqual({ reason: 'not-assignable', pc: 4 });
    expect(refused(verify([ICONST_0, ANEWARRAY, cls('[I'), INVOKEINTERFACE, run, 1, 0, RETURN]))).toEqual({ reason: 'not-assignable', pc: 4 });
    expect(accepted(verify([ICONST_0, NEWARRAY, 10, INVOKEINTERFACE, run, 1, 0, RETURN]))).toBe(true);
    expect(accepted(verify([...nullOf(OBJ), INVOKEINTERFACE, run, 1, 0, RETURN]))).toBe(true);
    // as an argument and as a return value
    const take = (t: string): { c: Const } => C(['method', 'p/Me', 'take', `(${t})V`]);
    expect(refused(verify([ICONST_0, ANEWARRAY, cls(OBJ), INVOKESTATIC, take('Lp/Runnable;'), RETURN]))).toEqual({ reason: 'not-assignable', pc: 4 });
    expect(accepted(verify([ICONST_0, ANEWARRAY, cls(OBJ), INVOKESTATIC, take('Ljava/lang/Cloneable;'), RETURN]))).toBe(true);
    expect(accepted(verify([ICONST_0, ANEWARRAY, cls(OBJ), INVOKESTATIC, take('Ljava/io/Serializable;'), RETURN]))).toBe(true);
    expect(accepted(verify([ICONST_0, NEWARRAY, 10, INVOKESTATIC, take('Lp/Runnable;'), RETURN]))).toBe(true);
    expect(refused(verify([ICONST_0, ANEWARRAY, cls(OBJ), ARETURN], { desc: '()Lp/Runnable;' }))).toMatchObject({ pc: 4 });
    // by component: an array of arrays is no array of an interface, an array of a class is
    expect(refused(verify([ICONST_0, ANEWARRAY, cls('[Lp/Text;'), ARETURN], { desc: '()[Lp/Runnable;' }))).toMatchObject({ pc: 4 });
    expect(accepted(verify([ICONST_0, ANEWARRAY, cls('p/Text'), ARETURN], { desc: '()[Lp/Runnable;' }))).toBe(true);
    expect(accepted(verify([ICONST_0, ANEWARRAY, cls('[I'), ARETURN], { desc: '()[Ljava/lang/Cloneable;' }))).toBe(true);
    // the receiver of invokeinterface is held to the class the instruction names when it names a class
    expect(refused(verify([...str, INVOKEINTERFACE, C(['imethod', 'p/Text', 'run', '()V']), 1, 0, RETURN]))).toEqual({ reason: 'not-assignable', pc: 3 });
    // where paths meet an array and an interface are Object, and that is a receiver
    expect(accepted(verify([ICONST_0, IFEQ, 0, 10, ...nullOf('p/Runnable'), GOTO, 0, 7, ICONST_0, ANEWARRAY, cls(OBJ), INVOKEINTERFACE, run, 1, 0, RETURN]))).toBe(true);
  });

  it('takes a value of a class that can never load as null, and lets nothing else be one', () => {
    const facts = handFacts({ ...HIERARCHY, 'q/Gone': { opaque: true }, 'q/GoneError': { opaque: true } });
    const gone = nullOf('q/Gone');
    const takesGone = C(['method', 'p/Me', 'take', '(Lq/Gone;)V']);
    const takesText = C(['method', 'p/Me', 'take', '(Lp/Text;)V']);
    // it is thrown, passed as a class the facts hold, returned as one, and has a member of one called on it
    expect(accepted(verify([...nullOf('q/GoneError'), ATHROW], { facts }))).toBe(true);
    expect(accepted(verify([...gone, INVOKESTATIC, takesText, RETURN], { facts }))).toBe(true);
    expect(accepted(verify([...gone, ARETURN], { facts, desc: '()Lp/Text;' }))).toBe(true);
    expect(accepted(verify([...gone, INVOKEVIRTUAL, intValue, IRETURN], { facts, desc: '()I' }))).toBe(true);
    // a handler whose catch type is one: its entry has a value that may be thrown again or used as a Throwable
    expect(accepted(verify([NOP, RETURN, ATHROW], { facts, handlers: [[0, 1, 2, 'q/GoneError']] }))).toBe(true);
    expect(accepted(verify([NOP, RETURN, POP, RETURN], { facts, handlers: [[0, 1, 2, 'q/Gone']] }))).toBe(true);
    // null and a value of its own type may be one; a value of a class that exists may not
    expect(accepted(verify([ACONST_NULL, INVOKESTATIC, takesGone, RETURN], { facts }))).toBe(true);
    expect(accepted(verify([...gone, INVOKESTATIC, takesGone, RETURN], { facts }))).toBe(true);
    expect(refused(verify([...str, INVOKESTATIC, takesGone, RETURN], { facts }))).toEqual({ reason: 'not-assignable', pc: 3 });
    expect(refused(verify([...nullOf('p/Text'), ARETURN], { facts, desc: '()Lq/Gone;' }))).toEqual({ reason: 'return-type', pc: 4 });
    // where it meets a class the facts hold, the slot is of that class: 0 iload_0; 1 ifeq 11; 4 null as Gone; 8 goto 15;
    // 11 null as Integer; 15 invokevirtual p/Number.intValue
    const meet: Code = [ILOAD_0, IFEQ, 0, 10, ...gone, GOTO, 0, 7, ...nullOf('p/Integer'), INVOKEVIRTUAL, intValue, IRETURN];
    expect(accepted(verify(meet, { facts, desc: '(I)I', access: 0x0009 }))).toBe(true);
    const meetText: Code = [ILOAD_0, IFEQ, 0, 10, ...gone, GOTO, 0, 7, ...nullOf('p/Text'), INVOKEVIRTUAL, intValue, IRETURN];
    expect(refused(verify(meetText, { facts, desc: '(I)I', access: 0x0009 }))).toEqual({ reason: 'not-assignable', pc: 15 });
  });

  it('types arrays by their component', () => {
    expect(accepted(verify([ICONST_1, ANEWARRAY, cls('p/Small'), ICONST_0, AALOAD, INVOKEVIRTUAL, intValue, POP, RETURN]))).toBe(true);
    expect(refused(verify([ICONST_1, ANEWARRAY, cls('p/Text'), ICONST_0, AALOAD, INVOKEVIRTUAL, intValue, POP, RETURN]))).toEqual({ reason: 'not-assignable', pc: 6 });
    expect(refused(verify([ICONST_1, NEWARRAY, 10, ICONST_0, ICONST_1, AASTORE, RETURN]))).toEqual({ reason: 'wrong-type', pc: 5 });
    expect(refused(verify([ICONST_1, NEWARRAY, 10, ICONST_0, ACONST_NULL, AASTORE, RETURN]))).toEqual({ reason: 'not-assignable', pc: 5 });
    expect(accepted(verify([ICONST_1, NEWARRAY, 10, ARRAYLENGTH, POP, ACONST_NULL, ARRAYLENGTH, POP, RETURN]))).toBe(true);
    expect(accepted(verify([ICONST_1, NEWARRAY, 10, INVOKEVIRTUAL, C(['method', OBJ, 'hashCode', '()I']), POP, RETURN]))).toBe(true);
  });

  it('moves stack values only whole', () => {
    expect(accepted(verify([ICONST_0, ICONST_1, SWAP, DUP_X1, POP2, POP, LCONST_0, DUP2, POP2, POP2, RETURN]))).toBe(true);
    expect(refused(verify([LCONST_0, DUP, POP, POP2, RETURN]))).toEqual({ reason: 'wrong-type', pc: 1 });
    expect(refused(verify([LCONST_0, SWAP, POP2, RETURN]))).toEqual({ reason: 'wrong-type', pc: 1 });
    expect(refused(verify([LCONST_0, ICONST_0, DUP_X1, POP, POP2, POP, RETURN], { maxStack: 4 }))).toEqual({ reason: 'wrong-type', pc: 2 });
    expect(refused(verify([ICONST_0, MONITORENTER, RETURN]))).toEqual({ reason: 'wrong-type', pc: 1 });
  });

  it('never asks for a class to verify code that names none', () => {
    const facts = handFacts(HIERARCHY);
    expect(accepted(verifyCode(inputOf([ICONST_0, ILOAD_0, IADD, IRETURN], { desc: '(I)I' }), facts))).toBe(true);
    expect(facts.asked).toEqual([]);
  });

  it('ends with a verdict and no exception on 10,000 random byte strings', () => {
    // a constant pool with something of every kind an instruction can name
    const pool = parseClassFile(assembleClass('p/Me', [{
      name: 'pool', desc: '()V', code: [
        LDC_W, C(['int', 7]), LDC_W, C(['float', 1]), LDC_W, C(['string', 's']), LDC_W, cls('p/Text'), 0x14, C(['long', 5n]), 0x14, C(['double', 2]),
        GETFIELD, C(['field', 'p/Me', 'v', 'I']), GETFIELD, C(['field', 'p/Me', 'o', 'Lp/Text;']), GETFIELD, C(['field', 'p/Me', 'j', 'J']),
        INVOKEVIRTUAL, intValue, INVOKESPECIAL, objInit, INVOKESTATIC, C(['method', 'p/Me', 'take', '(Lp/Integer;J[I)Lp/Text;']),
        INVOKEINTERFACE, C(['imethod', 'p/Runnable', 'run', '()V']), CHECKCAST, cls('[I'), CHECKCAST, cls('[[Lp/Text;'), RETURN,
      ],
    }]));
    let seed = 0x2f6e2b1;
    const next = (): number => {
      // xorshift32
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      return (seed >>>= 0);
    };
    // the second half is drawn from instructions that are likely to form a method, so that the flow runs
    const likely = [NOP, ACONST_NULL, ICONST_0, ICONST_1, LCONST_0, FCONST_0, ILOAD_0, ILOAD_1, LLOAD_0, ALOAD_0, ALOAD_1, ISTORE_0, ISTORE_1, LSTORE_0, ASTORE_0,
      ASTORE_1, POP, POP2, DUP, DUP_X1, DUP2, SWAP, IADD, AALOAD, AASTORE, IALOAD, ARRAYLENGTH, ATHROW, MONITORENTER, IRETURN, ARETURN, RETURN, 0x5b, 0x5d, 0x5e, 0x85, 0x88, 0x94];
    const reasons = new Map<string, number>();
    for (let i = 0; i < 10000; i++) {
      const length = 1 + (next() % 40);
      const code = new Uint8Array(length);
      for (let k = 0; k < length; k++) code[k] = i % 2 === 0 ? next() & 0xff : next() % 4 === 0 ? next() & 0xff : likely[next() % likely.length]!;
      if (i % 2 === 1) code[length - 1] = RETURN;
      const handlers = i % 5 === 0 ? [{ startPc: next() % length, endPc: 1 + (next() % length), handlerPc: next() % length, catchType: next() % pool.cp.length }] : [];
      const input: VerifyInput = {
        code, maxStack: next() % 6, maxLocals: next() % 6, handlers, argSlots: 0, desc: i % 3 === 0 ? '(ILp/Text;)V' : '()V', cp: pool.cp,
        className: 'p/Me', superName: OBJ, methodName: i % 7 === 0 ? '<init>' : 'run', access: i % 4 === 0 ? 0x0001 : 0x0009, major: 45 + (i % 8),
      };
      const v = verifyCode(input, FACTS);
      const key = v.ok === true ? 'accepted' : v.ok === 'load' ? 'load' : v.reason;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    // the bytes reach the flow, not only the structural check
    expect(reasons.get('accepted') ?? 0).toBeGreaterThan(0);
    expect(reasons.get('wrong-type') ?? 0).toBeGreaterThan(0);
    expect([...reasons.values()].reduce((a, b) => a + b, 0)).toBe(10000);
  });
});

describe('verifyCode: the method\'s own class', () => {
  const raw = (code: readonly number[], extra: Partial<VerifyInput>): VerifyInput => ({
    code: new Uint8Array(code), maxStack: 2, maxLocals: 2, handlers: [], argSlots: 1, desc: '()V',
    cp: [null, { tag: 'utf8', value: 'p/Text' }, { tag: 'class', name: 1 }, { tag: 'utf8', value: 'm' }, { tag: 'utf8', value: '()V' }, { tag: 'nat', name: 3, desc: 4 }, { tag: 'methodref', cls: 2, nat: 5 }],
    className: 'p/Me', superName: OBJ, methodName: 'run', access: 0x0001, major: 49, ...extra,
  });
  const structure = { ok: false, reason: 'structure', pc: 0 };

  it('refuses a method of a class named as an array type: this would be an array', () => {
    // aload_0; iconst_0; iaload; pop; return: this of a class named [I would be an int[]
    expect(verifyCode(raw([ALOAD_0, ICONST_0, IALOAD, POP, RETURN], { className: '[I' }), FACTS)).toMatchObject(structure);
    // aload_0; iconst_0; aaload; invokevirtual p/Text.m: an element of this, used as a p/Text
    expect(verifyCode(raw([ALOAD_0, ICONST_0, AALOAD, INVOKEVIRTUAL, 0, 6, RETURN], { className: '[Lp/Text;' }), FACTS)).toMatchObject(structure);
    // aload_0; arraylength; pop; return
    expect(verifyCode(raw([ALOAD_0, ARRAYLENGTH, POP, RETURN], { className: '[Lx' }), FACTS)).toMatchObject(structure);
    // the same code in a class with a class's name is refused for what it does
    expect(refused(verifyCode(raw([ALOAD_0, ARRAYLENGTH, POP, RETURN], {}), FACTS))).toEqual({ reason: 'not-assignable', pc: 1 });
    expect(accepted(verifyCode(raw([RETURN], {}), FACTS))).toBe(true);
  });

  it('refuses a class or superclass name that is no class name, whatever the code', () => {
    for (const name of ['', '[I', '[[Lp/Text;', 'p.Me', 'p/Me;', 'p/[Me', 'p//Me', '/p/Me', 'p/Me/', 'Lp/Me;']) {
      expect(verifyCode(raw([RETURN], { className: name }), FACTS), `class ${name}`).toMatchObject(structure);
      expect(verifyCode(raw([RETURN], { superName: name }), FACTS), `superclass ${name}`).toMatchObject(structure);
    }
    for (const name of ['Me', 'p/Me', 'p/q/Me$1', 'p/<Me>', 'p/M-e']) {
      expect(accepted(verifyCode(raw([RETURN], { className: name, access: 0x0009, argSlots: 0 }), FACTS)), name).toBe(true);
    }
    expect(accepted(verifyCode(raw([RETURN], { className: OBJ, superName: null }), FACTS))).toBe(true);
  });

  it('takes the structural check\'s answer from a caller that has it, and gives the same verdict', () => {
    for (const code of [[RETURN], [ALOAD_0, ARRAYLENGTH, POP, RETURN], [POP, RETURN], [0xfe]]) {
      const input = raw(code, {});
      expect(verifyCode(input, FACTS, checkStructure(input)), String(code)).toEqual(verifyCode(input, FACTS));
    }
  });

  it('does not trust the structural check\'s answer for another method', () => {
    // goto 2 jumps into its own operands; three nops and a return of the same length are well formed
    const bad = raw([GOTO, 0, 2, RETURN], {});
    const good = raw([NOP, NOP, NOP, RETURN], {});
    const own = verifyCode(bad, FACTS);
    expect(own).toMatchObject({ ok: false, reason: 'structure' });
    expect(verifyCode(bad, FACTS, checkStructure(good))).toEqual(own);
    // a refusal made for another method is not this one's verdict
    expect(accepted(verifyCode(good, FACTS, checkStructure(bad)))).toBe(true);
    // an answer of another length, and one made by hand, are not used either
    expect(verifyCode(raw([POP, RETURN], {}), FACTS, checkStructure(raw([RETURN], {})))).toEqual(verifyCode(raw([POP, RETURN], {}), FACTS));
    expect(accepted(verifyCode(good, FACTS, { ok: false, reason: 'pc 7: told so' } as never))).toBe(true);
    // the same code under another constant pool is another method: invokevirtual of constant 6, which is a method
    // reference in one pool and a name in the other
    const call = [ACONST_NULL, INVOKEVIRTUAL, 0, 6, RETURN];
    const one = raw(call, {});
    const other: VerifyInput = { ...one, cp: one.cp.map((e, i) => (i === 6 ? { tag: 'utf8', value: 'm' } : e)) as VerifyInput['cp'] };
    expect(accepted(verifyCode(one, FACTS))).toBe(true);
    expect(verifyCode(other, FACTS, checkStructure(one))).toEqual(verifyCode(other, FACTS));
    expect(verifyCode(other, FACTS)).toMatchObject({ ok: false, reason: 'structure' });
  });
});

describe('verifyCode: the work one method may cost', () => {
  const raw = (code: readonly number[], extra: Partial<VerifyInput>): VerifyInput => ({
    code: new Uint8Array(code), maxStack: 2, maxLocals: 4, handlers: [], argSlots: 0, desc: '()V', cp: [null, { tag: 'utf8', value: 'x' }],
    className: 'p/Me', superName: OBJ, methodName: 'run', access: 0x0009, major: 49, ...extra,
  });
  /** `stores` stores of an int to local 0, all under `handlers` handlers, in a method of `maxLocals` locals. */
  const storesUnderHandlers = (stores: number, handlers: number, maxLocals: number): VerifyInput => {
    const code: number[] = [];
    for (let i = 0; i < stores; i++) code.push(ICONST_0, ISTORE_0);
    const end = code.length;
    code.push(RETURN, POP, RETURN);
    return raw(code, { maxLocals, handlers: Array.from({ length: handlers }, () => ({ startPc: 0, endPc: end, handlerPc: end + 1, catchType: 0 })) });
  };
  /** A chain of `k` classes, one in each of `k` locals, and a loop that moves every local one place up each pass. */
  const shiftedChain = (k: number): { input: VerifyInput; facts: HandFacts } => {
    const hierarchy: Record<string, { superName?: string }> = {};
    const cp: VerifyInput['cp'][number][] = [null];
    const classAt: number[] = [0];
    for (let i = 1; i <= k; i++) {
      hierarchy[`p/A${i}`] = i === 1 ? {} : { superName: `p/A${i - 1}` };
      cp.push({ tag: 'utf8', value: `p/A${i}` });
      cp.push({ tag: 'class', name: cp.length - 1 });
      classAt.push(cp.length - 1);
    }
    const code: number[] = [];
    const wide = (op: number, i: number): void => void code.push(0xc4, op, i >> 8, i & 255);
    for (let i = 1; i <= k; i++) {
      code.push(ACONST_NULL, CHECKCAST, classAt[i]! >> 8, classAt[i]! & 255);
      wide(0x3a, i); // astore
    }
    const loop = code.length;
    for (let i = k; i >= 2; i--) {
      wide(0x19, i - 1); // aload
      wide(0x3a, i);
    }
    const back = loop - code.length;
    code.push(0xc8, (back >>> 24) & 255, (back >> 16) & 255, (back >> 8) & 255, back & 255); // goto_w
    return { input: raw(code, { cp, maxLocals: k + 1 }), facts: handFacts(hierarchy) };
  };
  const overBudget = { ok: false, reason: 'unsupported', detail: 'the method needs more work than the verifier does for one' };

  it('counts stores under handlers as the stores times the handlers, whatever max_locals is', () => {
    const small = verifyCodeCounted(storesUnderHandlers(200, 200, 8), FACTS);
    const wide = verifyCodeCounted(storesUnderHandlers(200, 200, 2000), FACTS);
    expect([small.verdict.ok, wide.verdict.ok]).toEqual([true, true]);
    // each store looks at every handler once and gives it one local; the wider frame is paid once a handler, not once a store
    expect(small.work).toBeLessThan(4 * 200 * 200);
    expect(wide.work - small.work).toBeLessThan(2 * 200 * 2000);
  });

  it('counts the second frame a constructor call gives each handler over it, and refuses many within the budget', () => {
    const calls = (n: number, handlers: number, maxLocals: number): VerifyInput => {
      const code: Code = [...Array.from({ length: n }, () => [NEW, cls(OBJ), INVOKESPECIAL, objInit]).flat(), RETURN, POP, RETURN];
      return inputOf(code, { maxLocals, handlers: Array.from({ length: handlers }, () => [0, n * 6, n * 6 + 1, null] as const) });
    };
    const few = verifyCodeCounted(calls(100, 20, 50), FACTS);
    expect(few.verdict.ok).toBe(true);
    // a whole frame for each handler at each call, and no more than a few times that
    expect(few.work).toBeGreaterThan(100 * 20 * 50);
    expect(few.work).toBeLessThan(4 * 100 * 20 * 50);
    const many = verifyCodeCounted(calls(5000, 200, 200), FACTS);
    expect(many.verdict).toMatchObject(overBudget);
    expect(many.work).toBeLessThan(WORK_BUDGET * 1.05);
  });

  it('refuses a method of stores under handlers at the format\'s limits, within the budget', () => {
    const r = verifyCodeCounted(storesUnderHandlers(32000, 65535, 65535), FACTS);
    expect(r.verdict).toMatchObject(overBudget);
    // the structural check's work and the flow's share the budget
    expect(r.structural).toBeGreaterThan(0);
    expect(r.work + r.structural).toBeGreaterThan(WORK_BUDGET);
    expect(r.work + r.structural).toBeLessThan(WORK_BUDGET * 1.05);
    // one covered instruction under every handler, each entry taking a whole frame, is refused inside that instruction
    const one = verifyCodeCounted(raw([NOP, RETURN, POP, RETURN], { maxLocals: 65535, handlers: Array.from({ length: 65535 }, () => ({ startPc: 0, endPc: 1, handlerPc: 2, catchType: 0 })) }), FACTS);
    expect(one.verdict).toMatchObject({ ...overBudget, pc: 0 });
    expect(one.work).toBeLessThan(WORK_BUDGET * 1.05);
  });

  it('refuses a chain of classes shifted through as many locals, within the budget, and accepts a short one', () => {
    const short = shiftedChain(40);
    const accepted = verifyCodeCounted(short.input, short.facts);
    expect(accepted.verdict.ok).toBe(true);
    // every local ends at the chain's root, a pass for each class: the work grows faster than the square of the chain
    const longer = shiftedChain(80);
    expect(verifyCodeCounted(longer.input, longer.facts).work).toBeGreaterThan(5 * accepted.work);
    for (const k of [500, 2000]) {
      const long = shiftedChain(k);
      const r = verifyCodeCounted(long.input, long.facts);
      expect(r.verdict, String(k)).toMatchObject(overBudget);
      expect(r.work, String(k)).toBeGreaterThan(WORK_BUDGET);
      expect(r.work, String(k)).toBeLessThan(WORK_BUDGET * 1.05);
    }
  });

  /** A loop whose head is followed once for each class of a chain of `k`, with `body` repeated `reps` times in it. */
  const passes = (k: number, body: (cp: VerifyInput['cp'][number][]) => number[], reps: number, extra: Partial<VerifyInput>, more: Record<string, { superName?: string }> = {}): { input: VerifyInput; facts: HandFacts } => {
    const hierarchy: Record<string, { superName?: string }> = { ...more };
    const cp: VerifyInput['cp'][number][] = [null];
    const code: number[] = [];
    for (let i = 1; i <= k; i++) {
      hierarchy[`p/A${i}`] = i === 1 ? {} : { superName: `p/A${i - 1}` };
      cp.push({ tag: 'utf8', value: `p/A${i}` }, { tag: 'class', name: cp.length });
      code.push(ACONST_NULL, CHECKCAST, (cp.length - 1) >> 8, (cp.length - 1) & 255, 0x3a, i + 1); // astore
    }
    const loop = code.length;
    for (let i = k; i >= 2; i--) code.push(0x19, i, 0x3a, i + 1); // aload, astore
    const once = body(cp);
    for (let i = 0; i < reps; i++) code.push(...once);
    const back = loop - code.length;
    code.push(0xc8, (back >>> 24) & 255, (back >> 16) & 255, (back >> 8) & 255, back & 255); // goto_w
    return { input: raw(code, { cp, maxLocals: k + 2, ...extra }), facts: handFacts(hierarchy) };
  };
  const utf8 = (cp: VerifyInput['cp'][number][], value: string): number => cp.push({ tag: 'utf8', value }) - 1;
  /** `reps` stores of the method's argument, an array of `dims` dimensions of one class, into a static field of an array of its superclass. */
  const arrayStores = (stem: string, dims: number, reps: number): { input: VerifyInput; facts: HandFacts } => {
    const from = `${'['.repeat(dims)}L${stem}b;`;
    const to = `${'['.repeat(dims)}L${stem}c;`;
    return passes(8, (cp) => {
      cp.push({ tag: 'class', name: utf8(cp, 'p/Me') });
      const nat = cp.push({ tag: 'nat', name: utf8(cp, 'f'), desc: utf8(cp, to) }) - 1;
      const field = cp.push({ tag: 'fieldref', cls: nat - 3, nat }) - 1;
      return [ALOAD_0, 0xb3, field >> 8, field & 255]; // putstatic
    }, reps, { desc: `(${from})V`, argSlots: 1 }, { [`${stem}c`]: {}, [`${stem}b`]: { superName: `${stem}c` } });
  };
  const LONG = `p/${'x'.repeat(60000)}`;

  it('counts an array type\'s dimensions and reads a name once, however long it is', () => {
    const count = (stem: string, reps: number): number => {
      const { input, facts } = arrayStores(stem, 255, reps);
      const r = verifyCodeCounted(input, facts);
      expect(r.verdict.ok, `${stem.length} ${reps}`).toBe(true);
      return r.work;
    };
    // what long names cost over short ones is the same for 50 stores a pass as for 500: they are read once
    const few = count(LONG, 50) - count('p/x', 50);
    const many = count(LONG, 500) - count('p/x', 500);
    expect(few).toBe(many);
    expect(few).toBeGreaterThan(60000);
    expect(few).toBeLessThan(12 * 60000);
    // and each store is counted by its 255 dimensions
    expect(count('p/x', 500) - count('p/x', 50)).toBeGreaterThan(450 * 8 * 255);
  });

  it('refuses stores between array types of 255 dimensions over long names, within the budget', () => {
    const { input, facts } = arrayStores(LONG, 255, 15000);
    const r = verifyCodeCounted(input, facts);
    expect(r.verdict).toMatchObject(overBudget);
    // the structural check's work and the flow's share the budget
    expect(r.structural).toBeGreaterThan(0);
    expect(r.work + r.structural).toBeGreaterThan(WORK_BUDGET);
    expect(r.work + r.structural).toBeLessThan(WORK_BUDGET * 1.05);
  });

  it('counts a merge of array types by their dimensions, not their names, and refuses many within the budget', () => {
    /** `k` locals, each an array of `dims` dimensions of its own class of a chain of `k`, shifted one place each pass. */
    const arrayChain = (k: number, dims: number, tail: string): { input: VerifyInput; facts: HandFacts } => {
      const hierarchy: Record<string, { superName?: string }> = {};
      const cp: VerifyInput['cp'][number][] = [null];
      const code: number[] = [];
      const wide = (op: number, i: number): void => void code.push(0xc4, op, i >> 8, i & 255);
      for (let i = 1; i <= k; i++) {
        hierarchy[`p/A${i}${tail}`] = i === 1 ? {} : { superName: `p/A${i - 1}${tail}` };
        cp.push({ tag: 'utf8', value: `${'['.repeat(dims)}Lp/A${i}${tail};` }, { tag: 'class', name: cp.length });
        code.push(ACONST_NULL, CHECKCAST, (cp.length - 1) >> 8, (cp.length - 1) & 255);
        wide(0x3a, i);
      }
      const loop = code.length;
      for (let i = k; i >= 2; i--) {
        wide(0x19, i - 1);
        wide(0x3a, i);
      }
      const back = loop - code.length;
      code.push(0xc8, (back >>> 24) & 255, (back >> 16) & 255, (back >> 8) & 255, back & 255);
      return { input: raw(code, { cp, maxLocals: k + 1 }), facts: handFacts(hierarchy) };
    };
    const work = (k: number, dims: number, tail: string): number => {
      const { input, facts } = arrayChain(k, dims, tail);
      const r = verifyCodeCounted(input, facts);
      expect(r.verdict.ok, `${k} ${dims} ${tail.length}`).toBe(true);
      return r.work;
    };
    // names 2,000 characters longer cost their reading and no more: the same for 255 dimensions as for 1
    const tail = 'y'.repeat(2000);
    const longer = work(30, 255, tail) - work(30, 255, '');
    expect(longer).toBe(work(30, 1, tail) - work(30, 1, ''));
    expect(longer).toBeLessThan(30 * 2000 * 12);
    // more dimensions cost more, by the merges there are
    expect(work(30, 255, '') - work(30, 1, '')).toBeGreaterThan(254 * 30 * 30);
    const { input, facts } = arrayChain(400, 255, '');
    const r = verifyCodeCounted(input, facts);
    expect(r.verdict).toMatchObject(overBudget);
    expect(r.work).toBeLessThan(WORK_BUDGET * 1.05);
  });

  it('counts the scan a new makes of the locals, and refuses many in a wide frame within the budget', () => {
    const news = (maxLocals: number, reps: number): { input: VerifyInput; facts: HandFacts } =>
      passes(8, (cp) => {
        const made = cp.push({ tag: 'utf8', value: 'p/T' }, { tag: 'class', name: cp.length }) - 1;
        return [NEW, made >> 8, made & 255, POP];
      }, reps, { maxLocals }, { 'p/T': {} });
    const narrow = news(16, 100);
    const wide = news(4016, 100);
    const a = verifyCodeCounted(narrow.input, narrow.facts);
    const b = verifyCodeCounted(wide.input, wide.facts);
    expect([a.verdict.ok, b.verdict.ok]).toEqual([true, true]);
    // 100 scans of 4,000 more locals, each pass of the loop
    expect(b.work - a.work).toBeGreaterThan(100 * 4000);
    const most = news(65535, 15000);
    const r = verifyCodeCounted(most.input, most.facts);
    expect(r.verdict).toMatchObject(overBudget);
    // the structural check's work and the flow's share the budget
    expect(r.structural).toBeGreaterThan(0);
    expect(r.work + r.structural).toBeGreaterThan(WORK_BUDGET);
    expect(r.work + r.structural).toBeLessThan(WORK_BUDGET * 1.05);
  });

  it('gives a handler the locals stored since it last had them, and no more', () => {
    // 0 iconst_0; 1 istore_1; 2 nop; 3 aconst_null; 4 astore_1; 5 nop; 6 return; 7 (handler) pop; 8 iload_1: the handler
    // covers the nop before the second store and the nop after it, so local 1 is an int on one path and null on another
    const code = [ICONST_0, ISTORE_1, NOP, ACONST_NULL, ASTORE_1, NOP, RETURN, POP, ILOAD_1, POP, RETURN];
    expect(refused(verify(code, { handlers: [[2, 6, 7, null]] }))).toEqual({ reason: 'wrong-type', pc: 8 });
    expect(accepted(verify(code, { handlers: [[2, 3, 7, null]] }))).toBe(true);
    // a store to another local between leaves local 1 an int for the handler
    expect(accepted(verify([ICONST_0, ISTORE_1, NOP, ACONST_NULL, ASTORE_0, NOP, RETURN, POP, ILOAD_1, POP, RETURN], { handlers: [[2, 6, 7, null]] }))).toBe(true);
    // a long stored over the second half of another spoils the first for the handler: 0 lconst_0; 1 lstore_0; 2 nop;
    // 3 lconst_0; 4 lstore_1; 5 nop; 6 return; 7 (handler) pop; 8 lload_0
    expect(refused(verify([LCONST_0, LSTORE_0, NOP, LCONST_0, 0x40, NOP, RETURN, POP, LLOAD_0, POP2, RETURN], { handlers: [[2, 6, 7, null]], maxLocals: 3 }))).toEqual({ reason: 'wrong-type', pc: 8 });
  });
});

describe('verifyCode: what the facts answer is held to the shape of a class', () => {
  const mk = (name: string, superclass: ClassInfo | null, extra: Partial<ClassInfo> = {}): ClassInfo => ({ name, isInterface: false, superclass, component: null, opaque: false, ...extra });
  const OBJECT_INFO = mk(OBJ, null);
  /** Facts that answer each class under its own name, or under the names `as` gives; `asked` holds every name asked. */
  const factsOf = (infos: readonly ClassInfo[], as: Readonly<Record<string, ClassInfo>> = {}, protectedIn: ClassFacts['protectedIn'] = () => null): ClassFacts & { asked: string[] } => {
    const by = new Map<string, ClassInfo>([[OBJ, OBJECT_INFO], ...infos.map((i) => [i.name, i] as const), ...Object.entries(as)]);
    const asked: string[] = [];
    return { asked, protectedIn, lookup: (name) => (asked.push(name), by.get(name) ?? 'unloaded') };
  };
  const text = (value: string): { tag: 'utf8'; value: string } => ({ tag: 'utf8', value });
  const CP: VerifyInput['cp'] = [
    null, text('p/X'), { tag: 'class', name: 1 }, text('p/W'), { tag: 'class', name: 3 }, text('[I'), { tag: 'class', name: 5 }, text('clone'), text('()Ljava/lang/Object;'),
    { tag: 'nat', name: 7, desc: 8 }, { tag: 'methodref', cls: 6, nat: 9 }, text(OBJ), { tag: 'class', name: 11 }, { tag: 'methodref', cls: 12, nat: 9 },
  ] as VerifyInput['cp'];
  const raw = (code: readonly number[], extra: Partial<VerifyInput> = {}): VerifyInput => ({
    code: new Uint8Array(code), maxStack: 2, maxLocals: 2, handlers: [], argSlots: 1, desc: '(I)V', cp: CP,
    className: 'p/Me', superName: OBJ, methodName: 'run', access: 0x0009, major: 49, ...extra,
  });
  /**
   * Local 1 is a p/W on one path and a p/X on another, and `use` runs where they meet (the merge is queued before
   * either path reaches it): 0 aconst_null; 1 astore_1; 2 iload_0; 3 ifeq 26; 6 iload_0; 7 ifeq 18; 10 aconst_null;
   * 11 checkcast p/W; 14 astore_1; 15 goto 26; 18 aconst_null; 19 checkcast p/X; 22 astore_1; 23 goto 26; 26 aload_1.
   */
  const merged = (use: readonly number[]): VerifyInput =>
    raw([ACONST_NULL, ASTORE_1, ILOAD_0, IFEQ, 0, 23, ILOAD_0, IFEQ, 0, 11, ACONST_NULL, CHECKCAST, 0, 4, ASTORE_1, GOTO, 0, 11, ACONST_NULL, CHECKCAST, 0, 2, ASTORE_1, GOTO, 0, 3, ALOAD_1, ...use, RETURN]);
  const structure = { ok: false, reason: 'structure' };
  const ME = mk('p/Me', OBJECT_INFO);

  it('accepts the merge of two classes of an honest hierarchy, usable as their superclass and no more', () => {
    const up = mk('p/Up', OBJECT_INFO);
    const facts = factsOf([ME, up, mk('p/X', up), mk('p/W', up)]);
    expect(accepted(verifyCode(merged([POP]), facts))).toBe(true);
    expect(refused(verifyCode(merged([ICONST_0, IALOAD, POP]), facts))).toEqual({ reason: 'not-assignable', pc: 28 });
  });

  it('refuses a merge over a superclass named as an array type: the merged value would be an array', () => {
    for (const [array, use] of [['[I', [ICONST_0, IALOAD, POP]], ['[Lp/Q;', [ARRAYLENGTH, POP]], ['[I', [POP]]] as const) {
      const named = mk(array, OBJECT_INFO);
      const facts = factsOf([ME, named, mk('p/X', named), mk('p/W', named)]);
      expect(verifyCode(merged(use), facts), `${array} ${String(use)}`).toMatchObject(structure);
      expect(facts.asked.filter((n) => n.startsWith('[')), array).toEqual([]);
    }
  });

  it('refuses a superclass chain that is no chain of classes ending at Object', () => {
    const iface = mk('p/I', OBJECT_INFO, { isInterface: true });
    const gone = mk('p/Gone', null, { opaque: true });
    const rootless = mk('p/Rootless', null);
    const dotted = mk('p.Up', OBJECT_INFO);
    const loop: { -readonly [K in keyof ClassInfo]: ClassInfo[K] } = mk('p/Loop', null);
    loop.superclass = mk('p/Loop2', loop);
    const second = mk(OBJ, OBJECT_INFO);
    for (const up of [iface, gone, rootless, dotted, loop, second]) {
      const facts = factsOf([ME, mk('p/X', up), mk('p/W', up)], { [up.name === OBJ ? 'p/Other' : up.name]: up });
      expect(verifyCode(merged([POP]), facts), up.name).toMatchObject(structure);
    }
    // an opaque class has no superclass
    expect(verifyCode(merged([POP]), factsOf([ME, mk('p/X', OBJECT_INFO, { opaque: true }), mk('p/W', OBJECT_INFO)]))).toMatchObject(structure);
  });

  it('refuses a class answered under another name than the one asked', () => {
    const w = mk('p/W', OBJECT_INFO);
    expect(verifyCode(merged([POP]), factsOf([ME, w], { 'p/X': w }))).toMatchObject(structure);
    const array = mk('[I', OBJECT_INFO);
    expect(verifyCode(merged([ICONST_0, IALOAD, POP]), factsOf([ME, w], { 'p/X': array }))).toMatchObject(structure);
  });

  it('refuses the protected rule\'s chain when a superclass of the method\'s class is named as an array type, and asks for no array', () => {
    const named = mk('[I', OBJECT_INFO);
    const sub = mk('q/Sub', named);
    const facts = factsOf([sub, named]);
    // aconst_null; invokevirtual [I.clone; pop; return, in a class whose superclass the facts name [I
    const v = verifyCode(raw([ACONST_NULL, INVOKEVIRTUAL, 0, 10, POP, RETURN], { className: 'q/Sub', superName: 'p/Base' }), facts);
    expect(v).toMatchObject(structure);
    expect(facts.asked.filter((n) => n.startsWith('['))).toEqual([]);
  });

  it('holds the class a protected member is declared in to the same shape, and knows Object by the class, not its name', () => {
    const base = mk('p/Base', OBJECT_INFO);
    const sub = mk('q/Sub', base);
    const input = (code: readonly number[]): VerifyInput => raw(code, { className: 'q/Sub', superName: 'p/Base' });
    // aconst_null; checkcast [I; invokevirtual Object.clone; pop; return: an array's clone is public
    const cloneArray = input([ACONST_NULL, CHECKCAST, 0, 6, INVOKEVIRTUAL, 0, 13, POP, RETURN]);
    expect(accepted(verifyCode(cloneArray, factsOf([sub, base], {}, () => OBJECT_INFO)))).toBe(true);
    // a class that only has Object's name is not Object: the rule holds, and an int[] is no q/Sub
    expect(refused(verifyCode(cloneArray, factsOf([sub, base], {}, () => mk(OBJ, null))))).toEqual({ reason: 'protected', pc: 4 });
    for (const declarer of [mk('[I', OBJECT_INFO), mk('p/Rootless', null), mk('p/D', mk('[I', OBJECT_INFO))]) {
      expect(verifyCode(cloneArray, factsOf([sub, base], {}, () => declarer)), declarer.name).toMatchObject(structure);
    }
  });

  it('refuses an opaque class that is an interface, and an interface over another class than Object: either would let any value be any class', () => {
    const text = mk('p/Text', OBJECT_INFO);
    const string = mk('java/lang/String', OBJECT_INFO);
    // aload_0; areturn
    const pass = (desc: string): VerifyInput => raw([ALOAD_0, ARETURN], { desc });
    for (const g of [mk('p/G', null, { opaque: true, isInterface: true }), mk('p/G', text, { isInterface: true })]) {
      const facts = factsOf([ME, text, string, g]);
      // anything is assignable to an interface; a value of an opaque class, or of a class under p/Text, is a p/Text
      expect(verifyCode(pass('(Ljava/lang/String;)Lp/G;'), facts)).toMatchObject(structure);
      expect(verifyCode(pass('(Lp/G;)Lp/Text;'), facts)).toMatchObject(structure);
    }
    // the honest ones: an interface takes anything and is no p/Text; an opaque class takes nothing and is anything
    const honest = factsOf([ME, text, string, mk('p/G', OBJECT_INFO, { isInterface: true }), mk('p/Gone', null, { opaque: true })]);
    expect(accepted(verifyCode(pass('(Ljava/lang/String;)Lp/G;'), honest))).toBe(true);
    expect(refused(verifyCode(pass('(Lp/G;)Lp/Text;'), honest))).toEqual({ reason: 'return-type', pc: 1 });
    expect(refused(verifyCode(pass('(Ljava/lang/String;)Lp/Gone;'), honest))).toEqual({ reason: 'return-type', pc: 1 });
    expect(accepted(verifyCode(pass('(Lp/Gone;)Lp/Text;'), honest))).toBe(true);
  });

  it('accepts nothing, and ends, when a class\'s superclass changes after it was answered', () => {
    const text = mk('p/Text', OBJECT_INFO);
    const up = mk('p/Up', OBJECT_INFO);
    const gone = mk('p/Gone', null, { opaque: true });
    const iface = mk('p/I', OBJECT_INFO, { isInterface: true });
    for (const what of ['opaque', 'interface', 'cycle', 'array'] as const) {
      for (let after = 1; after <= 16; after++) {
        let reads = 0;
        let walked = 0;
        const shifty = (name: string): ClassInfo => {
          const made = { name, isInterface: false, component: null, opaque: false } as ClassInfo;
          Object.defineProperty(made, 'superclass', {
            get: (): ClassInfo => {
              if (walked++ > 1e6) throw new Error('a walk that does not end');
              return reads++ < after ? up : what === 'opaque' ? gone : what === 'interface' ? iface : what === 'array' ? mk('[I', OBJECT_INFO) : made;
            },
          });
          return made;
        };
        const facts = factsOf([ME, text, up, gone, iface, shifty('p/X'), shifty('p/W')]);
        // the merged value returned as a p/Text, and used as an int[]: neither is what p/Up is
        expect(verifyCode({ ...merged([ARETURN]), desc: '(I)Lp/Text;' }, facts).ok, `${what} after ${after}`).not.toBe(true);
        reads = 0;
        walked = 0;
        expect(verifyCode(merged([ICONST_0, IALOAD, POP]), facts).ok, `${what} after ${after}`).not.toBe(true);
      }
    }
  });
});
