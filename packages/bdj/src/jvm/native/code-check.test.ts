/*
 * Original code for Seikou: the structural check of a method's code before the C loop may run it. Each rejection
 * reason is shown on a minimal method, written byte by byte; then every method of the class library and of the
 * synthetic discs' jars is checked from its class file and must pass.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseClassFile, type CpEntry, type ExceptionHandler } from '../classfile';
import { ZipArchive } from '../zip';
import { checkCode, descriptorSlots, type CodeInput } from './code-check';

/** A small constant pool: an int, a long, a String, a class, a static field of type J, methods (JJ)I and ()V. */
const CP: readonly CpEntry[] = [
  null,
  { tag: 'int', value: 7 }, // 1
  { tag: 'long', value: 9n }, // 2
  null,
  { tag: 'utf8', value: 'p/K' }, // 4
  { tag: 'class', name: 4 }, // 5
  { tag: 'string', utf8: 4 }, // 6
  { tag: 'utf8', value: 'f' }, // 7
  { tag: 'utf8', value: 'J' }, // 8
  { tag: 'nat', name: 7, desc: 8 }, // 9
  { tag: 'fieldref', cls: 5, nat: 9 }, // 10
  { tag: 'utf8', value: '(JJ)I' }, // 11
  { tag: 'nat', name: 7, desc: 11 }, // 12
  { tag: 'methodref', cls: 5, nat: 12 }, // 13
  { tag: 'utf8', value: '()V' }, // 14
  { tag: 'nat', name: 7, desc: 14 }, // 15
  { tag: 'imethodref', cls: 5, nat: 15 }, // 16
  { tag: 'utf8', value: '(J' }, // 17
  { tag: 'nat', name: 7, desc: 17 }, // 18
  { tag: 'methodref', cls: 5, nat: 18 }, // 19: a broken descriptor
];

/** A method of `code` with room to spare unless told otherwise. */
function input(code: readonly number[], o: Partial<Omit<CodeInput, 'code'>> = {}): CodeInput {
  return { code: new Uint8Array(code), maxStack: 4, maxLocals: 4, argSlots: 0, handlers: [], cp: CP, ...o };
}
const handler = (startPc: number, endPc: number, handlerPc: number): ExceptionHandler => ({ startPc, endPc, handlerPc, catchType: 0 });
const be4 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

/** The reason a method is rejected for; fails the test when it is accepted. */
function reason(i: CodeInput): string {
  const v = checkCode(i);
  if (v.ok) throw new Error('accepted');
  return v.reason;
}
const accepted = (i: CodeInput): boolean => checkCode(i).ok;

describe('a rejected method, by each rule', () => {
  it('a local past max_locals, by every form that names one', () => {
    // the memory probe: wide istore 65534 in a method with one local
    expect(reason(input([0x03, 0xc4, 0x36, 0xff, 0xfe, 0xb1], { maxLocals: 1 }))).toMatch(/pc 1: local 65534 .*max_locals 1/);
    expect(reason(input([0x1a + 3, 0xac], { maxLocals: 3 }))).toMatch(/local 3/); // iload_3
    expect(reason(input([0x15, 9, 0xac], { maxLocals: 9 }))).toMatch(/local 9/); // iload 9
    expect(reason(input([0x84, 4, 1, 0xb1], { maxLocals: 4 }))).toMatch(/local 4/); // iinc 4 1
    expect(reason(input([0xc4, 0x84, 0, 4, 0, 1, 0xb1], { maxLocals: 4 }))).toMatch(/local 4/); // wide iinc
    expect(reason(input([0xa9, 4], { maxLocals: 4 }))).toMatch(/local 4/); // ret 4
  });

  it('a two-slot load or store at the last local', () => {
    expect(reason(input([0x09, 0x37, 3, 0xb1], { maxLocals: 4 }))).toMatch(/local 3 .*two slots/); // lstore 3
    expect(reason(input([0x09, 0x3f + 3, 0xb1], { maxLocals: 4 }))).toMatch(/local 3/); // lstore_3
    expect(reason(input([0x26 + 3, 0xaf], { maxLocals: 4 }))).toMatch(/local 3/); // dload_3
    expect(reason(input([0x09, 0xc4, 0x37, 0, 3, 0xb1], { maxLocals: 4 }))).toMatch(/local 3/); // wide lstore 3
    expect(accepted(input([0x09, 0x37, 2, 0xb1], { maxLocals: 4 }))).toBe(true);
  });

  it("arguments that do not fit max_locals", () => {
    expect(reason(input([0xb1], { maxLocals: 1, argSlots: 2 }))).toMatch(/arguments take 2 slots.*max_locals 1/);
  });

  it('an operand stack that underflows', () => {
    expect(reason(input([0x57, 0xb1]))).toMatch(/pc 0: .*underflow/); // pop on an empty stack
    expect(reason(input([0x03, 0x60, 0xac]))).toMatch(/pc 1: .*underflow/); // iadd with one value
    expect(reason(input([0xac]))).toMatch(/underflow/); // ireturn with nothing
  });

  it('an operand stack that passes max_stack', () => {
    expect(reason(input([0x03, 0x03, 0x03, 0xb1], { maxStack: 2 }))).toMatch(/pc 2: .*max_stack 2/);
    expect(reason(input([0x09, 0x5c, 0xb1], { maxStack: 3 }))).toMatch(/pc 1: .*max_stack 3/); // dup2 of a long
  });

  it('a branch into the middle of an instruction, or outside the code', () => {
    // iconst_0; ifeq +2 (into its own operand); return
    expect(reason(input([0x03, 0x99, 0x00, 0x02, 0xb1]))).toMatch(/pc 1: branch to 3 .*boundary/);
    expect(reason(input([0xa7, 0x00, 0x10, 0xb1]))).toMatch(/pc 0: branch to 16 .*outside/);
    expect(reason(input([0xa7, 0xff, 0xf0]))).toMatch(/pc 0: branch to -16 .*outside/);
    expect(reason(input([0xc8, ...be4(0x7fffffff)]))).toMatch(/outside/);
  });

  it('code that falls off its end, or ends in a truncated instruction', () => {
    expect(reason(input([0x03, 0x57]))).toMatch(/falls off its end/);
    expect(reason(input([0xb1, 0x10]))).toMatch(/pc 1: .*past the code's end/); // bipush with no operand
    expect(reason(input([0xb1, 0xc4, 0x15, 0]))).toMatch(/pc 1: .*past the code's end/); // wide iload cut short
    expect(reason(input([0xa8, 0x00, 0x03]))).toMatch(/falls off its end/); // jsr cannot end the code
  });

  it('a tableswitch with high below low, a table past the code, or a target off a boundary', () => {
    // iload_0; tableswitch (pc 1, two pad bytes to 4): default, low, high, offsets; then return at the end
    const table = (low: number, high: number, offsets: number[]): number[] => [0x1a, 0xaa, 0, 0, ...be4(offsets[0]!), ...be4(low), ...be4(high), ...offsets.slice(1).flatMap(be4)];
    const ok = table(0, 1, [23, 23, 23]);
    expect(accepted(input([...ok, 0xb1], { argSlots: 1 }))).toBe(true);
    expect(reason(input([...table(1, 0, [16]), 0xb1], { argSlots: 1 }))).toMatch(/pc 1: tableswitch .*high 0 below low 1/);
    expect(reason(input([...table(0, 1_000_000, [23, 23, 23]), 0xb1], { argSlots: 1 }))).toMatch(/pc 1: .*past the code's end/);
    expect(reason(input([...table(-2147483648, 2147483647, [23]), 0xb1], { argSlots: 1 }))).toMatch(/past the code's end/);
    expect(reason(input([...table(0, 1, [23, 22, 23]), 0xb1], { argSlots: 1 }))).toMatch(/pc 1: branch to 23 .*boundary|pc 1: branch to 22/);
  });

  it('a lookupswitch whose keys are not in ascending order, or whose count is negative', () => {
    // every offset goes to the return after the table: 1 + 3 (pad and opcode) + 8 + 8 per pair, from pc 1
    const lookup = (keys: number[], count = keys.length): number[] => {
      const to = 11 + 8 * keys.length;
      return [0x1a, 0xab, 0, 0, ...be4(to), ...be4(count), ...keys.flatMap((k) => [...be4(k), ...be4(to)])];
    };
    expect(accepted(input([...lookup([1, 5]), 0xb1], { argSlots: 1 }))).toBe(true);
    expect(reason(input([...lookup([5, 1]), 0xb1], { argSlots: 1 }))).toMatch(/pc 1: lookupswitch .*ascending/);
    expect(reason(input([...lookup([5, 5]), 0xb1], { argSlots: 1 }))).toMatch(/ascending/);
    expect(reason(input([...lookup([], -1), 0xb1], { argSlots: 1 }))).toMatch(/pc 1: lookupswitch .*-1/);
  });

  it('an exception handler whose range or entry is off a boundary or outside the code', () => {
    // pc 0 iconst_0, 1 bipush 5, 3 pop, 4 pop, 5 return; a handler at 6: pop, return
    const code = [0x03, 0x10, 5, 0x57, 0x57, 0xb1, 0x57, 0xb1];
    expect(accepted(input(code, { handlers: [handler(0, 5, 6)] }))).toBe(true);
    expect(accepted(input(code, { handlers: [handler(0, 8, 6)] }))).toBe(true); // the end may be the code's length
    expect(reason(input(code, { handlers: [handler(2, 5, 6)] }))).toMatch(/handler 0: start 2 .*boundary/);
    expect(reason(input(code, { handlers: [handler(0, 2, 6)] }))).toMatch(/handler 0: end 2 .*boundary/);
    expect(reason(input(code, { handlers: [handler(0, 5, 2)] }))).toMatch(/handler 0: entry 2 .*boundary/);
    expect(reason(input(code, { handlers: [handler(0, 9, 6)] }))).toMatch(/handler 0: end 9 .*outside/);
    expect(reason(input(code, { handlers: [handler(3, 3, 6)] }))).toMatch(/handler 0: .*empty/);
    // a handler is entered with one value: it needs max_stack 1
    expect(reason(input([0x00, 0xb1, 0x57, 0xb1], { maxStack: 0, handlers: [handler(0, 1, 2)] }))).toMatch(/max_stack 0/);
  });

  it('depths that disagree where paths meet', () => {
    // iload_0; ifeq to 5 with an empty stack, else push 1 and fall into 5: two depths at 5
    expect(reason(input([0x1a, 0x99, 0, 4, 0x04, 0xb1], { argSlots: 1 }))).toMatch(/depths disagree at pc 5: 0 and 1/);
    // a handler entered with 1, fallen into with 0
    expect(reason(input([0x00, 0x00, 0xb1], { handlers: [handler(0, 1, 1)] }))).toMatch(/depths disagree at pc 1/);
  });

  it('an undefined opcode or a bad wide sub-opcode, reachable or not', () => {
    for (const op of [0xca, 0xcb, 0xd0, 0xfe, 0xff]) expect(reason(input([op, 0xb1]))).toMatch(new RegExp(`pc 0: undefined opcode 0x${op.toString(16)}`));
    expect(reason(input([0xb1, 0xfe, 0xb1]))).toMatch(/pc 1: undefined opcode/);
    expect(reason(input([0xc4, 0x60, 0, 0, 0xb1]))).toMatch(/pc 0: wide .*0x60/);
    expect(reason(input([0xc4, 0xa7, 0, 0, 0xb1]))).toMatch(/pc 0: wide .*0xa7/);
  });

  it('a ret whose depth disagrees with the depth recorded after a jsr', () => {
    // 0 iconst_0; 1 ifeq to 7 (depth 0 there); 4 jsr to 9; 7 return; 8 nop; 9 astore_1; 10 iconst_0; 11 ret 1: the
    // subroutine leaves a value behind, so its ret continues at 7 with depth 1
    const code = [0x03, 0x99, 0, 6, 0xa8, 0, 5, 0xb1, 0x00, 0x4c, 0x03, 0xa9, 1];
    expect(reason(input(code, { maxLocals: 2 }))).toMatch(/depths disagree at pc 7: [01] and [01]/);
    // the same subroutine balanced is accepted
    expect(accepted(input([0x03, 0x99, 0, 6, 0xa8, 0, 5, 0xb1, 0x00, 0x4c, 0x00, 0xa9, 1], { maxLocals: 2 }))).toBe(true);
  });

  it('a constant of the wrong kind, or a broken descriptor', () => {
    expect(reason(input([0x12, 2, 0xac]))).toMatch(/pc 0: constant 2 .*ldc/); // ldc of a long
    expect(reason(input([0x14, 0, 1, 0xad]))).toMatch(/pc 0: constant 1 .*ldc2_w/); // ldc2_w of an int
    expect(reason(input([0x12, 99, 0xac]))).toMatch(/constant 99/); // past the pool
    expect(reason(input([0xb2, 0, 13, 0xad]))).toMatch(/pc 0: constant 13 .*getstatic/); // a method as a field
    expect(reason(input([0xb8, 0, 19, 0xac]))).toMatch(/pc 0: .*descriptor/);
    expect(reason(input([0xbb, 0, 1, 0xb0]))).toMatch(/pc 0: constant 1 .*new/);
    expect(reason(input([0x03, 0xbc, 3, 0xb0]))).toMatch(/pc 1: newarray .*3/);
    expect(reason(input([0xc5, 0, 5, 0, 0xb0]))).toMatch(/pc 0: multianewarray .*0 dimensions/);
  });

  it('code of no length or of 65,536 bytes', () => {
    expect(reason(input([]))).toMatch(/code length 0/);
    expect(reason(input([...new Array<number>(65535).fill(0), 0xb1]))).toMatch(/code length 65536/);
  });
});

describe('an accepted method', () => {
  it('takes stack effects from descriptors: invokes, fields, ldc kinds, multianewarray', () => {
    // getstatic J; getstatic J; invokestatic (JJ)I; ldc int; iadd; ldc String; pop; ireturn
    const code = [0xb2, 0, 10, 0xb2, 0, 10, 0xb8, 0, 13, 0x12, 1, 0x60, 0x12, 6, 0x57, 0xac];
    expect(accepted(input(code, { maxStack: 4 }))).toBe(true);
    expect(reason(input(code, { maxStack: 3 }))).toMatch(/pc 3: .*max_stack 3/);
    // invokeinterface ()V on a receiver: pops one
    expect(accepted(input([0x01, 0xb9, 0, 16, 1, 0, 0xb1], { maxStack: 1 }))).toBe(true);
    expect(reason(input([0xb9, 0, 16, 1, 0, 0xb1]))).toMatch(/pc 0: .*underflow/);
    // multianewarray of 3 dimensions pops three ints
    expect(accepted(input([0x03, 0x03, 0x03, 0xc5, 0, 5, 3, 0xb0], { maxStack: 3 }))).toBe(true);
    expect(reason(input([0x03, 0x03, 0xc5, 0, 5, 3, 0xb0]))).toMatch(/pc 2: .*underflow/);
  });

  it('does not check unreachable code for depth, but does for boundaries', () => {
    expect(accepted(input([0xb1, 0x57, 0x57, 0xb1]))).toBe(true);
    expect(reason(input([0xb1, 0xa7, 0, 9, 0xb1]))).toMatch(/outside/);
  });

  it('jsr and ret: nested subroutines, each ret continuing after every jsr; their pcs given as the ret targets', () => {
    // 0 jsr A(7); 3 jsr A(7); 6 return; A: 7 astore_1; 8 jsr B(14); 11 ret 1; (pad) B: 14 astore_2; 15 ret 2
    const code = [0xa8, 0, 7, 0xa8, 0, 4, 0xb1, 0x4c, 0xa8, 0, 6, 0xa9, 1, 0x00, 0x4d, 0xa9, 2];
    const v = checkCode(input(code, { maxLocals: 3 }));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const set = [3, 6, 11].reduce((w, pc) => (w[pc >> 5]! |= 1 << (pc & 31), w), new Uint32Array(1));
    expect([...v.retTargets!]).toEqual([...set]);
    expect(checkCode(input([0xb1])).ok && (checkCode(input([0xb1])) as { retTargets: unknown }).retTargets).toBe(null);
  });

  it('a hooked goto (0xcb) only where the class library hooked one', () => {
    const code = [0x00, 0xcb, 0xff, 0xff];
    expect(accepted(input(code, { hookedGotos: new Set([1]) }))).toBe(true);
    expect(reason(input(code, { hookedGotos: new Set([0]) }))).toMatch(/pc 1: undefined opcode 0xcb/);
  });
});

describe('descriptors', () => {
  it('counts slots, and refuses what is not a descriptor', () => {
    expect(descriptorSlots('(IJ[DLjava/lang/String;[[J)D')).toEqual({ args: 6, ret: 2 });
    expect(descriptorSlots('()V')).toEqual({ args: 0, ret: 0 });
    for (const bad of ['(J', '(L;)V', '(Lx)V', '()', '(V)V', '()II', 'I', '([)V', '()X']) expect(descriptorSlots(bad), bad).toBeNull();
  });
});

describe('real code', () => {
  /** Every method with code in every class of `jar`, checked from its class file: the count, and each rejection. */
  function checkJar(bytes: Uint8Array): { methods: number; bytes: number; ms: number; rejected: string[] } {
    const zip = ZipArchive.open(bytes);
    const files = zip.names.filter((n) => n.endsWith('.class')).map((n) => [n, parseClassFile(zip.read(n)!)] as const);
    let methods = 0;
    let codeBytes = 0;
    const rejected: string[] = [];
    const start = performance.now();
    for (const [name, file] of files) {
      for (const m of file.methods) {
        if (m.code === null) continue;
        const slots = descriptorSlots(m.desc);
        if (slots === null) throw new Error(`${name} ${m.name}${m.desc}: no descriptor`);
        const v = checkCode({ code: m.code.code, maxStack: m.code.maxStack, maxLocals: m.code.maxLocals, handlers: m.code.handlers, cp: file.cp, argSlots: slots.args + ((m.access & 0x0008) !== 0 ? 0 : 1) });
        methods++;
        codeBytes += m.code.code.length;
        if (!v.ok) rejected.push(`${name} ${m.name}${m.desc}: ${v.reason}`);
      }
    }
    return { methods, bytes: codeBytes, ms: performance.now() - start, rejected };
  }

  it('every method of the class library and of the synthetic discs passes', () => {
    const root = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
    const jars = ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar'].map((j) => root(`../../../../bdj-classlib/${j}`));
    const fixtures = root('../../../../../fixtures/synthetic');
    for (const d of readdirSync(fixtures)) {
      try {
        for (const j of readdirSync(`${fixtures}/${d}/BDMV/JAR`)) if (j.endsWith('.jar')) jars.push(`${fixtures}/${d}/BDMV/JAR/${j}`);
      } catch {
        // not a BD-J disc
      }
    }
    let methods = 0;
    let bytes = 0;
    let ms = 0;
    const rejected: string[] = [];
    for (const jar of jars) {
      const r = checkJar(readFileSync(jar));
      methods += r.methods;
      bytes += r.bytes;
      ms += r.ms;
      rejected.push(...r.rejected);
    }
    console.log(`code check: ${methods} methods (${bytes} bytes of code) in ${jars.length} jars, ${rejected.length} rejected; ${ms.toFixed(0)} ms, ${((ms * 1000) / methods).toFixed(1)} us a method`);
    expect(rejected).toEqual([]);
    expect(methods).toBeGreaterThan(5000);
  });
});
