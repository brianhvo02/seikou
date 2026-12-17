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
import { OPCODE_LENGTH, OPCODE_POPS, OPCODE_PUSHES, KIND_SLOTS, checkCode, checkStructure, descriptorSlots, fieldSlots, isEnd, isWideSub, returnOpcode, type CodeInput, type CodeVerdict } from './code-check';
import { THREAD_MAX_SLOTS } from './layout';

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
  { tag: 'indy', bsm: 0, nat: 15 }, // 20: ()V
];

/** A descriptor that returns by the code's last byte when that is a return instruction, else ()V. */
const descFor = (code: readonly number[]): string => ['()I', '()J', '()F', '()D', '()Ljava/lang/Object;', '()V'][code[code.length - 1]! - 0xac] ?? '()V';

/** A method of `code` with room to spare unless told otherwise, of a descriptor its last return instruction fits. */
function input(code: readonly number[], o: Partial<Omit<CodeInput, 'code'>> = {}): CodeInput {
  return { code: new Uint8Array(code), maxStack: 4, maxLocals: 4, argSlots: 0, desc: descFor(code), handlers: [], cp: CP, ...o };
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
/** The pcs of the return instructions of another kind than the descriptor's; fails the test when the method is rejected. */
function wrongReturns(i: CodeInput): number[] {
  const v = checkCode(i);
  if (!v.ok) throw new Error(`rejected: ${v.reason}`);
  return [...v.wrongReturns];
}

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

  it('an invokeinterface whose count byte is not its argument slots plus one, or whose last byte is not 0', () => {
    expect(accepted(input([0x01, 0xb9, 0, 16, 1, 0, 0xb1]))).toBe(true);
    expect(reason(input([0x01, 0xb9, 0, 16, 2, 0, 0xb1]))).toMatch(/pc 1: invokeinterface with count 2 and 0 for 1 argument slots/);
    expect(reason(input([0x01, 0xb9, 0, 16, 0, 0, 0xb1]))).toMatch(/pc 1: invokeinterface with count 0/);
    expect(reason(input([0x01, 0xb9, 0, 16, 1, 1, 0xb1]))).toMatch(/pc 1: invokeinterface with count 1 and 1/);
  });

  it('an invokedynamic whose two last bytes are not zeros', () => {
    expect(accepted(input([0xba, 0, 20, 0, 0, 0xb1]))).toBe(true);
    expect(reason(input([0xba, 0, 20, 1, 0, 0xb1]))).toMatch(/pc 0: invokedynamic with 1 and 0/);
    expect(reason(input([0xba, 0, 20, 0, 9, 0xb1]))).toMatch(/pc 0: invokedynamic with 0 and 9/);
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

describe('return instructions', () => {
  it("of another kind than the method's descriptor's pass, each listed by its pc", () => {
    const ops: Record<string, number> = { V: 0xb1, Z: 0xac, B: 0xac, C: 0xac, S: 0xac, I: 0xac, J: 0xad, F: 0xae, D: 0xaf, 'Ljava/lang/String;': 0xb0, '[I': 0xb0, '[[Ljava/lang/Object;': 0xb0 };
    // a value of each kind to return: nothing, an int, a long, a float, a double, null
    const pushFor: Record<number, number[]> = { 0xb1: [], 0xac: [0x03], 0xad: [0x09], 0xae: [0x0b], 0xaf: [0x0e], 0xb0: [0x01] };
    for (const [type, op] of Object.entries(ops)) {
      expect(returnOpcode(`(IJ)${type}`)).toBe(op);
      for (const other of [0xac, 0xad, 0xae, 0xaf, 0xb0, 0xb1]) {
        const i = input([...pushFor[other]!, other], { desc: `()${type}` });
        expect(wrongReturns(i), `${type} by 0x${other.toString(16)}`).toEqual(other === op ? [] : [pushFor[other]!.length]);
      }
    }
  });

  it('lists a return of the wrong kind wherever it is, checked by its own stack effect; a malformed descriptor is rejected', () => {
    // bad()I { lconst_0; lreturn }: passes, its lreturn listed, which the block makes a VerifyError when it runs
    expect(wrongReturns(input([0x09, 0xad], { desc: '()I' }))).toEqual([1]);
    // a void method with an ireturn behind a branch, reachable or not
    expect(wrongReturns(input([0x03, 0x99, 0, 4, 0xb1, 0x03, 0xac], { desc: '()V' }))).toEqual([6]);
    expect(wrongReturns(input([0xb1, 0x03, 0xac], { desc: '()V' }))).toEqual([2]);
    // a reference method with a reachable return and an areturn
    expect(wrongReturns(input([0x03, 0x99, 0, 4, 0xb1, 0x01, 0xb0], { desc: '()[I' }))).toEqual([4]);
    // the wrong return still pops its own slots: an lreturn with one slot on the stack is rejected
    expect(reason(input([0x03, 0xad], { desc: '()I' }))).toMatch(/pc 1: .*stack/);
    expect(reason(input([0xb1], { desc: '(I' }))).toMatch(/descriptor \(I is not one/);
  });
});

describe('real code', () => {
  /** Every method with code in every class of `jar`, checked from its class file: the count, and each rejection. */
  function checkJar(bytes: Uint8Array): { methods: number; bytes: number; ms: number; rejected: string[]; wrongReturns: number } {
    const zip = ZipArchive.open(bytes);
    const files = zip.names.filter((n) => n.endsWith('.class')).map((n) => [n, parseClassFile(zip.read(n)!)] as const);
    let methods = 0;
    let codeBytes = 0;
    const rejected: string[] = [];
    let wrongReturns = 0;
    const start = performance.now();
    for (const [name, file] of files) {
      for (const m of file.methods) {
        if (m.code === null) continue;
        const slots = descriptorSlots(m.desc);
        if (slots === null) throw new Error(`${name} ${m.name}${m.desc}: no descriptor`);
        const v = checkCode({ code: m.code.code, maxStack: m.code.maxStack, maxLocals: m.code.maxLocals, handlers: m.code.handlers, cp: file.cp, argSlots: slots.args + ((m.access & 0x0008) !== 0 ? 0 : 1), desc: m.desc });
        methods++;
        codeBytes += m.code.code.length;
        if (!v.ok) rejected.push(`${name} ${m.name}${m.desc}: ${v.reason}`);
        else if (v.wrongReturns.length > 0) wrongReturns++;
      }
    }
    return { methods, bytes: codeBytes, ms: performance.now() - start, rejected, wrongReturns };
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
    let wrongReturns = 0;
    const rejected: string[] = [];
    for (const jar of jars) {
      const r = checkJar(readFileSync(jar));
      methods += r.methods;
      bytes += r.bytes;
      ms += r.ms;
      rejected.push(...r.rejected);
      wrongReturns += r.wrongReturns;
    }
    console.log(`code check: ${methods} methods (${bytes} bytes of code) in ${jars.length} jars, ${rejected.length} rejected, ${wrongReturns} with a return of the wrong kind; ${ms.toFixed(0)} ms, ${((ms * 1000) / methods).toFixed(1)} us a method`);
    expect(rejected).toEqual([]);
    expect(methods).toBeGreaterThan(5000);
  });
});

/** Raised by the reference routine with the reason. */
class ReferenceReject extends Error {}

/**
 * The check as first written, kept as a reference: the same rules and the same order of work, but every reachable
 * instruction looks through the whole exception table (instructions times handlers). The check must give the same
 * verdict, the same reason and the same ret targets.
 */
function reference(input: CodeInput): CodeVerdict {
  try {
    const wrongReturns: number[] = [];
    return { ok: true, retTargets: referenceCheck(input, wrongReturns), wrongReturns };
  } catch (e) {
    if (e instanceof ReferenceReject) return { ok: false, reason: e.message };
    throw e;
  }
}

function referenceCheck(input: CodeInput, wrongReturns: number[]): Uint32Array | null {
  const { code, maxStack, maxLocals, handlers, cp } = input;
  const n = code.length;
  const fail = (why: string): never => {
    throw new ReferenceReject(why);
  };
  if (n === 0 || n > 65535) fail(`code length ${n}: a method's code is 1 to 65535 bytes`);
  if (input.argSlots > maxLocals) fail(`arguments take ${input.argSlots} slots, past max_locals ${maxLocals}`);
  if (maxLocals + maxStack > THREAD_MAX_SLOTS) fail(`a frame of ${maxLocals + maxStack} slots passes a thread's ${THREAD_MAX_SLOTS}`);
  const returns = returnOpcode(input.desc);
  if (returns === null) fail(`the method's descriptor ${input.desc} is not one`);

  const u1 = (i: number): number => code[i]!;
  const u2 = (i: number): number => (code[i]! << 8) | code[i + 1]!;
  const s2 = (i: number): number => ((code[i]! << 24) >> 16) | code[i + 1]!;
  const s4 = (i: number): number => (code[i]! << 24) | (code[i + 1]! << 16) | (code[i + 2]! << 8) | code[i + 3]!;
  const hooked = input.hookedGotos;

  // pass 1: instructions, their operands, locals and constants; each start's pops and pushes
  const start = new Uint8Array(n);
  const pops = new Int32Array(n);
  const pushes = new Int32Array(n);
  const afterJsr: number[] = [];
  const local = (pc: number, index: number, slots: number): void => {
    if (index + slots > maxLocals) fail(`pc ${pc}: local ${index}${slots === 2 ? ' (two slots)' : ''} past max_locals ${maxLocals}`);
  };
  const constant = (pc: number, index: number, what: string, tags: readonly string[]): CpEntry & object => {
    const e = index > 0 && index < cp.length ? cp[index] : null;
    if (e == null || !tags.includes(e.tag)) fail(`pc ${pc}: constant ${index} is not ${what}`);
    return e!;
  };
  const utf8 = (pc: number, index: number): string => {
    const e = index > 0 && index < cp.length ? cp[index] : null;
    if (e == null || e.tag !== 'utf8') fail(`pc ${pc}: constant ${index} is not a name`);
    return (e as { value: string }).value;
  };
  /** The descriptor a member reference's NameAndType names. */
  const natDesc = (pc: number, natIndex: number): string => {
    const nat = natIndex > 0 && natIndex < cp.length ? cp[natIndex] : null;
    if (nat == null || nat.tag !== 'nat') fail(`pc ${pc}: constant ${natIndex} is not a name and type`);
    return utf8(pc, (nat as { desc: number }).desc);
  };
  let pc = 0;
  let last = 0;
  while (pc < n) {
    const op = u1(pc);
    let length = OPCODE_LENGTH[op]!;
    if (op === 0xcb && hooked?.has(pc) === true) length = 3;
    if (length === 0) fail(`pc ${pc}: undefined opcode 0x${op.toString(16)}`);
    let pop = OPCODE_POPS[op]!;
    let push = OPCODE_PUSHES[op]!;
    if (op === 0xaa || op === 0xab) {
      const p = (pc + 4) & ~3;
      const head = op === 0xaa ? 12 : 8;
      if (p + head > n) fail(`pc ${pc}: switch runs past the code's end`);
      if (op === 0xaa) {
        const low = s4(p + 4);
        const high = s4(p + 8);
        if (high < low) fail(`pc ${pc}: tableswitch with high ${high} below low ${low}`);
        if (p + 12 + 4 * (high - low + 1) > n) fail(`pc ${pc}: tableswitch's table runs past the code's end`);
        length = p + 12 + 4 * (high - low + 1) - pc;
      } else {
        const count = s4(p + 4);
        if (count < 0) fail(`pc ${pc}: lookupswitch with ${count} pairs`);
        if (p + 8 + 8 * count > n) fail(`pc ${pc}: lookupswitch's table runs past the code's end`);
        for (let i = 1; i < count; i++) if (s4(p + 8 + 8 * i) <= s4(p + 8 * i)) fail(`pc ${pc}: lookupswitch keys not in ascending order`);
        length = p + 8 + 8 * count - pc;
      }
    } else if (op === 0xc4) {
      if (pc + 2 > n) fail(`pc ${pc}: wide runs past the code's end`);
      const sub = u1(pc + 1);
      if (!isWideSub(sub)) fail(`pc ${pc}: wide with sub-opcode 0x${sub.toString(16)}`);
      length = sub === 0x84 ? 6 : 4;
      if (pc + length > n) fail(`pc ${pc}: wide ${sub === 0x84 ? 'iinc' : 'instruction'} runs past the code's end`);
      const index = u2(pc + 2);
      if (sub === 0x84 || sub === 0xa9) {
        local(pc, index, 1);
        pop = 0;
        push = 0;
      } else {
        const k = sub <= 0x19 ? sub - 0x15 : sub - 0x36;
        local(pc, index, KIND_SLOTS[k]!);
        pop = OPCODE_POPS[sub]!;
        push = OPCODE_PUSHES[sub]!;
      }
    }
    if (pc + length > n) fail(`pc ${pc}: instruction runs past the code's end`);
    // locals and constants of the fixed-length instructions
    if ((op >= 0x15 && op <= 0x19) || (op >= 0x36 && op <= 0x3a)) local(pc, u1(pc + 1), KIND_SLOTS[op <= 0x19 ? op - 0x15 : op - 0x36]!);
    else if (op >= 0x1a && op <= 0x2d) local(pc, (op - 0x1a) & 3, KIND_SLOTS[(op - 0x1a) >> 2]!);
    else if (op >= 0x3b && op <= 0x4e) local(pc, (op - 0x3b) & 3, KIND_SLOTS[(op - 0x3b) >> 2]!);
    else if (op === 0x84 || op === 0xa9) local(pc, u1(pc + 1), 1);
    else if (op >= 0xac && op <= 0xb1) {
      if (op !== returns) wrongReturns.push(pc);
    } else if (op === 0x12 || op === 0x13) {
      constant(pc, op === 0x12 ? u1(pc + 1) : u2(pc + 1), 'one ldc loads', ['int', 'float', 'string', 'class', 'mtype', 'mhandle']);
      pop = 0;
      push = 1;
    } else if (op === 0x14) {
      constant(pc, u2(pc + 1), 'one ldc2_w loads', ['long', 'double']);
      pop = 0;
      push = 2;
    } else if (op >= 0xb2 && op <= 0xb5) {
      const names = ['getstatic', 'putstatic', 'getfield', 'putfield'];
      const ref = constant(pc, u2(pc + 1), `a field for ${names[op - 0xb2]}`, ['fieldref']) as { nat: number };
      const slots = fieldSlots(natDesc(pc, ref.nat));
      if (slots === null) fail(`pc ${pc}: bad descriptor for ${names[op - 0xb2]}`);
      const receiver = op >= 0xb4 ? 1 : 0;
      const value = slots!;
      pop = receiver + (op === 0xb3 || op === 0xb5 ? value : 0);
      push = op === 0xb2 || op === 0xb4 ? value : 0;
    } else if (op >= 0xb6 && op <= 0xba) {
      const names = ['invokevirtual', 'invokespecial', 'invokestatic', 'invokeinterface', 'invokedynamic'];
      const tags = [['methodref'], ['methodref', 'imethodref'], ['methodref', 'imethodref'], ['imethodref'], ['indy']][op - 0xb6]!;
      const ref = constant(pc, u2(pc + 1), `a method for ${names[op - 0xb6]}`, tags) as { nat: number };
      const slots = descriptorSlots(natDesc(pc, ref.nat));
      if (slots === null) fail(`pc ${pc}: bad descriptor for ${names[op - 0xb6]}`);
      pop = slots!.args + (op === 0xb8 || op === 0xba ? 0 : 1);
      push = slots!.ret;
      if (op === 0xb9 && (u1(pc + 3) !== pop || u1(pc + 4) !== 0)) fail(`pc ${pc}: invokeinterface with count ${u1(pc + 3)} and ${u1(pc + 4)} for ${pop} argument slots`);
      if (op === 0xba && (u1(pc + 3) !== 0 || u1(pc + 4) !== 0)) fail(`pc ${pc}: invokedynamic with ${u1(pc + 3)} and ${u1(pc + 4)} where the format has zeros`);
    } else if (op === 0xbb || op === 0xbd || op === 0xc0 || op === 0xc1) {
      constant(pc, u2(pc + 1), `a class for ${op === 0xbb ? 'new' : op === 0xbd ? 'anewarray' : op === 0xc0 ? 'checkcast' : 'instanceof'}`, ['class']);
    } else if (op === 0xbc) {
      const type = u1(pc + 1);
      if (type < 4 || type > 11) fail(`pc ${pc}: newarray of type ${type}`);
    } else if (op === 0xc5) {
      constant(pc, u2(pc + 1), 'a class for multianewarray', ['class']);
      const dims = u1(pc + 3);
      if (dims === 0) fail(`pc ${pc}: multianewarray of 0 dimensions`);
      pop = dims;
      push = 1;
    } else if (op === 0xa8 || op === 0xc9) {
      afterJsr.push(pc + length);
    }
    start[pc] = 1;
    pops[pc] = pop;
    pushes[pc] = push;
    last = pc;
    pc += length;
  }
  const lastOp = u1(last) === 0xc4 ? u1(last + 1) : u1(last);
  if (!isEnd(lastOp) || (u1(last) === 0xc4 && lastOp !== 0xa9)) fail(`code falls off its end at pc ${last}`);

  // pass 2: targets
  const target = (from: number, to: number): number => {
    if (to < 0 || to >= n) fail(`pc ${from}: branch to ${to} outside the code`);
    if (start[to] === 0) fail(`pc ${from}: branch to ${to} not on an instruction boundary`);
    return to;
  };
  /** Calls `visit` with each pc control goes to from the instruction at `at` other than the next one. */
  const branches = (at: number, visit: (to: number) => void): void => {
    const op = u1(at);
    if ((op >= 0x99 && op <= 0xa8) || op === 0xc6 || op === 0xc7 || op === 0xcb) visit(target(at, at + s2(at + 1)));
    else if (op === 0xc8 || op === 0xc9) visit(target(at, at + s4(at + 1)));
    else if (op === 0xaa) {
      const p = (at + 4) & ~3;
      visit(target(at, at + s4(p)));
      for (let i = 0, k = s4(p + 8) - s4(p + 4) + 1; i < k; i++) visit(target(at, at + s4(p + 12 + 4 * i)));
    } else if (op === 0xab) {
      const p = (at + 4) & ~3;
      visit(target(at, at + s4(p)));
      for (let i = 0, k = s4(p + 4); i < k; i++) visit(target(at, at + s4(p + 12 + 8 * i)));
    }
  };
  for (let at = 0; at < n; at++) if (start[at] === 1) branches(at, () => {});
  handlers.forEach((h, i) => {
    const onStart = (pcAt: number): boolean => pcAt >= 0 && pcAt < n && start[pcAt] === 1;
    const where = (what: string, v: number): string => `handler ${i}: ${what} ${v} ${v < 0 || v > n || (what !== 'end' && v === n) ? 'outside the code' : 'not on an instruction boundary'}`;
    if (!onStart(h.startPc)) fail(where('start', h.startPc));
    if (h.endPc !== n && !onStart(h.endPc)) fail(where('end', h.endPc));
    if (!onStart(h.handlerPc)) fail(where('entry', h.handlerPc));
    if (h.endPc <= h.startPc) fail(`handler ${i}: empty range ${h.startPc} to ${h.endPc}`);
  });

  // pass 3: depths over reachable code
  const depth = new Int32Array(n).fill(-1);
  const work: number[] = [];
  const reach = (to: number, d: number): void => {
    if (d > maxStack) fail(`pc ${to}: depth ${d} past max_stack ${maxStack}`);
    const had = depth[to]!;
    if (had === -1) {
      depth[to] = d;
      work.push(to);
    } else if (had !== d) {
      fail(`depths disagree at pc ${to}: ${had} and ${d}`);
    }
  };
  reach(0, 0);
  while (work.length > 0) {
    const at = work.pop()!;
    const d = depth[at]!;
    const after = d - pops[at]!;
    if (after < 0) fail(`pc ${at}: operand stack underflow (depth ${d}, ${pops[at]} taken)`);
    const out = after + pushes[at]!;
    if (out > maxStack) fail(`pc ${at}: depth ${out} past max_stack ${maxStack}`);
    for (const h of handlers) if (at >= h.startPc && at < h.endPc) reach(h.handlerPc, 1);
    const op = u1(at);
    branches(at, (to) => reach(to, out));
    if (op === 0xa9 || (op === 0xc4 && u1(at + 1) === 0xa9)) {
      for (const to of afterJsr) reach(to, out);
    } else if (!isEnd(op) && op !== 0xa8 && op !== 0xc9) {
      let next = at + 1;
      while (next < n && start[next] === 0) next++;
      reach(next, out);
    }
  }

  if (afterJsr.length === 0) return null;
  const bits = new Uint32Array((n + 31) >>> 5);
  for (const to of afterJsr) bits[to >>> 5]! |= 1 << (to & 31);
  return bits;
}

/** Every method with code in the class library's jars, as check inputs. */
function libraryInputs(): CodeInput[] {
  const out: CodeInput[] = [];
  for (const j of ['libbluray-j2se.jar', 'libbluray-awt-j2se.jar', 'rt-bdj.jar']) {
    const zip = ZipArchive.open(readFileSync(fileURLToPath(new URL(`../../../../bdj-classlib/${j}`, import.meta.url))));
    for (const n of zip.names) {
      if (!n.endsWith('.class')) continue;
      const file = parseClassFile(zip.read(n)!);
      for (const m of file.methods) {
        if (m.code === null) continue;
        const argSlots = descriptorSlots(m.desc)!.args + ((m.access & 0x0008) !== 0 ? 0 : 1);
        out.push({ code: m.code.code, maxStack: m.code.maxStack, maxLocals: m.code.maxLocals, handlers: m.code.handlers, cp: file.cp, argSlots, desc: m.desc });
      }
    }
  }
  return out;
}

const same = (a: CodeVerdict, b: CodeVerdict): boolean =>
  a.ok === b.ok &&
  (a.ok
    ? JSON.stringify([...(a.retTargets ?? [])]) === JSON.stringify([...((b as typeof a).retTargets ?? [])]) &&
      (a.retTargets === null) === ((b as typeof a).retTargets === null) &&
      JSON.stringify(a.wrongReturns) === JSON.stringify((b as typeof a).wrongReturns)
    : a.reason === (b as { reason: string }).reason);

describe('exception tables of any size', () => {
  it('checks a method of 65,535 instructions and 65,535 handlers covering all of it in well under a second', () => {
    // nops, then return; the handler: pop, return
    const code = new Uint8Array(65535);
    code[65532] = 0xb1;
    code[65533] = 0x57;
    code[65534] = 0xb1;
    const handlers = new Array<ExceptionHandler>(65535).fill(handler(0, 65535, 65533));
    const start = performance.now();
    const v = checkCode({ code, maxStack: 1, maxLocals: 0, argSlots: 0, desc: '()V', handlers, cp: CP });
    const ms = performance.now() - start;
    console.log(`code check: 65,535 instructions under 65,535 handlers in ${ms.toFixed(1)} ms`);
    expect(v.ok).toBe(true);
    expect(ms).toBeLessThan(200);
  });

  it("gives the reference routine's verdicts and reasons on every method of the class library", () => {
    const inputs = libraryInputs();
    const wrong = inputs.filter((i) => !same(checkCode(i), reference(i)));
    expect(wrong.length, `${wrong.length} of ${inputs.length}`).toBe(0);
    expect(inputs.length).toBeGreaterThan(30000);
  });

  it("gives the reference routine's verdicts and reasons on small methods with random exception tables", () => {
    let seed = 20261214;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    // small methods: branches, a jsr, unreachable code, handler code reachable only through handlers
    const bodies: { code: number[]; maxStack: number; maxLocals: number; argSlots: number }[] = [
      { code: [0x03, 0x57, 0xb1, 0x57, 0xb1, 0x57, 0x03, 0x57, 0xb1], maxStack: 1, maxLocals: 0, argSlots: 0 },
      { code: [0x1a, 0x99, 0, 7, 0x03, 0x57, 0x00, 0xb1, 0x57, 0xb1, 0x00, 0x57, 0xa7, 0xff, 0xfe], maxStack: 2, maxLocals: 1, argSlots: 1 },
      { code: [0x03, 0x99, 0, 6, 0xa8, 0, 5, 0xb1, 0x00, 0x4c, 0x00, 0xa9, 1, 0x57, 0xb1], maxStack: 2, maxLocals: 2, argSlots: 0 },
      { code: [0x04, 0x05, 0x60, 0x57, 0xa7, 0, 5, 0x00, 0x57, 0xb1, 0x57, 0x04, 0x57, 0xb1], maxStack: 2, maxLocals: 0, argSlots: 0 },
      { code: [0x00, 0x00, 0x00, 0xb1], maxStack: 0, maxLocals: 0, argSlots: 0 },
    ];
    let accepted = 0;
    let n = 0;
    const wrong: string[] = [];
    for (let round = 0; round < 4000; round++) {
      const b = bodies[rnd(bodies.length)]!;
      const len = b.code.length;
      // pcs near and off instruction starts, the end, and beyond it; empty, nested, overlapping and unreachable ranges
      const pcAt = (): number => (rnd(10) === 0 ? len + rnd(3) - 1 : rnd(len));
      const handlers: ExceptionHandler[] = [];
      for (let k = rnd(6); k > 0; k--) {
        const a = pcAt();
        const kind = rnd(4);
        const e = kind === 0 ? a : kind === 1 ? len : Math.min(len + 1, a + 1 + rnd(4));
        handlers.push(handler(a, e, rnd(3) === 0 ? pcAt() : [3, 5, 8, 10, 11, 13][rnd(6)]! % len));
        if (rnd(3) === 0) handlers.push(handlers[rnd(handlers.length)]!);
      }
      const i: CodeInput = { code: new Uint8Array(b.code), maxStack: b.maxStack + rnd(2), maxLocals: b.maxLocals, argSlots: b.argSlots, desc: '()V', handlers, cp: CP };
      const got = checkCode(i);
      const want = reference(i);
      n++;
      if (got.ok) accepted++;
      if (!same(got, want)) wrong.push(`${JSON.stringify(handlers)} on ${JSON.stringify(b.code)}: ${JSON.stringify(got)} against ${JSON.stringify(want)}`);
    }
    expect(wrong.slice(0, 5), `${wrong.length} of ${n}`).toEqual([]);
    // both verdicts are well represented
    expect(accepted).toBeGreaterThan(n / 10);
    expect(accepted).toBeLessThan(n - n / 10);
  });
});

describe('checkStructure: the first two passes alone', () => {
  it('marks every instruction\'s start and gives the ret targets, with no check of depths', () => {
    // 0 jsr 5; 3 return; 4 nop; 5 astore_1; 6 sipush 7; 9 pop; 10 ret 1
    const code = [0xa8, 0x00, 0x05, 0xb1, 0x00, 0x4c, 0x11, 0x00, 0x07, 0x57, 0xa9, 0x01];
    const v = checkStructure(input(code));
    if (!v.ok) throw new Error(v.reason);
    expect([...v.starts]).toEqual([1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1, 0]);
    expect([...v.retTargets!]).toEqual([1 << 3]);
    expect(checkStructure(input([0xb1])).ok && (checkStructure(input([0xb1])) as { retTargets: unknown }).retTargets).toBe(null);
    // an underflow, an overflow and depths that disagree are the third pass's: refused by checkCode, passed here
    for (const depths of [[0x57, 0xb1], [0x03, 0x03, 0x03, 0x03, 0x03, 0xb1], [0x03, 0x99, 0, 4, 0x03, 0xb1]]) {
      expect(checkCode(input(depths)).ok, String(depths)).toBe(false);
      expect(checkStructure(input(depths)).ok, String(depths)).toBe(true);
    }
    // a return of another kind passes, as in checkCode
    expect(checkStructure(input([0x03, 0xac], { desc: '()V' })).ok).toBe(true);
  });

  it('refuses what the first two passes refuse, with checkCode\'s reason', () => {
    for (const bad of [input([0xfe, 0xb1]), input([0xa7, 0x00, 0x02, 0xb1]), input([0x1a + 3, 0xac], { maxLocals: 3 }), input([0x00, 0xb1], { handlers: [handler(0, 0, 1)] }), input([])]) {
      const v = checkStructure(bad);
      if (v.ok) throw new Error('accepted');
      expect({ ok: v.ok, reason: v.reason, of: v.of }).toEqual({ ...checkCode(bad), of: bad });
      expect(v.of).toBe(bad);
      expect(v.budget).toBe(false);
    }
  });

  it('marks as format the rules HotSpot reports as ClassFormatError, and no other', () => {
    const format = (i: CodeInput): boolean | string => {
      const v = checkStructure(i);
      return v.ok ? 'accepted' : v.format;
    };
    expect(format(input([]))).toBe(true);
    expect(format(input([0x1a, 0xac], { argSlots: 2, maxLocals: 1 }))).toBe(true);
    expect(format(input([0x00, 0xb1], { handlers: [handler(0, 0, 1)] }))).toBe(true);
    expect(format(input([0x11, 0x00, 0x07, 0x57, 0xb1], { handlers: [handler(0, 3, 2)] }))).toBe(true);
    expect(format(input([0xfe, 0xb1]))).toBe(false);
    expect(format(input([0xa7, 0x00, 0x02, 0xb1]))).toBe(false);
  });

  it('refuses a handler whose entry is pc 0 as format, which checkCode leaves alone', () => {
    // pc 0 return; pc 1 nop over which the handler runs, its entry pc 0
    const at0 = input([0xb1, 0x00, 0xb1], { handlers: [handler(1, 2, 0)] });
    expect(checkStructure(at0)).toMatchObject({ ok: false, format: true, reason: 'handler 0: entry at pc 0' });
    expect(checkCode(at0).ok).toBe(true);
    expect(checkStructure(input([0xb1, 0x00, 0xb1], { handlers: [handler(1, 2, 2)] })).ok).toBe(true);
  });

  it('counts its work, each distinct descriptor the code names once, and stops at the budget', () => {
    const plain = checkStructure(input([0x00, 0x00, 0xb1]));
    if (!plain.ok) throw new Error(plain.reason);
    // three bytes and the descriptor ()V
    expect(plain.work).toBe(3 + 3);
    expect(checkStructure(input([0x00, 0x00, 0xb1]), 5)).toMatchObject({ ok: false, budget: true, format: false });
    // a field named twice: its descriptor counted once, the second naming costs only its bytes
    const work = (code: number[]): number => {
      const v = checkStructure(input(code));
      if (!v.ok) throw new Error(v.reason);
      return v.work;
    };
    const once = work([0xb2, 0, 10, 0x57, 0xb1]);
    expect(once).toBeGreaterThan(5 + 3);
    expect(work([0xb2, 0, 10, 0x57, 0xb2, 0, 10, 0x57, 0xb1])).toBe(once + 4);
  });

  it('gives a copy of the starts: a later check does not change it', () => {
    const v = checkStructure(input([0x11, 0x00, 0x07, 0x57, 0xb1]));
    if (!v.ok) throw new Error(v.reason);
    checkCode(input([0x00, 0x00, 0x00, 0x00, 0xb1]));
    expect([...v.starts]).toEqual([1, 0, 0, 1, 1]);
  });
});
