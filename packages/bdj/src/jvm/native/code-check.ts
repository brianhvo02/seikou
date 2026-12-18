/*
 * Original code for Seikou: the structural check a method's code passes, once, before it is written into the block
 * for the C loop to run (tables.ts codeFor). Written from the class-file format's own rules (the JVM Specification,
 * Java SE 8, chapter 4, and chapter 6 for each instruction's operands and stack effect).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * Why. The C loop trusts the code it runs: it does not test a local's index against the frame, nor the operand stack's
 * depth, nor that a branch lands on an instruction. Class files come from discs, and the loader verifies nothing, so
 * a method whose code would break one of those is refused here instead, before any of its code is written.
 *
 * What is checked, in three linear passes over the method's original bytecode:
 *   1. Instructions, walked from pc 0 by each one's length: every opcode is defined (a hooked goto, 0xcb, only where
 *      the class library's loop hooks put one), a wide names a load, a store, iinc or ret, every instruction lies
 *      wholly inside the code, a tableswitch has high >= low and a lookupswitch a count >= 0 with keys strictly
 *      ascending (C binary-searches them), both tables inside the code; every local an instruction names (and the
 *      second slot of a long or double) is below max_locals; every constant-pool operand is of the kind its
 *      instruction needs, with a well-formed descriptor; newarray names a primitive type and multianewarray at least
 *      one dimension; invokeinterface's count byte is its argument slots plus one and its last byte 0, and
 *      invokedynamic's two last bytes are 0, as the format requires. A return instruction of another kind than the
 *      one the method's descriptor returns by (return for V; ireturn for Z, B, C, S and I; lreturn for J; freturn
 *      for F; dreturn for D; areturn for a reference) passes, checked by its own stack effect, and its pc is listed
 *      in the verdict (wrongReturns): codeFor writes it as QUICK_WRONG_RETURN, a VerifyError when it runs, as the
 *      TypeScript interpreter runs such a method until that path is taken. The last instruction cannot fall through (a
 *      return, athrow, goto, goto_w, ret, or a switch). The code is 1 to 65,535 bytes, the arguments fit max_locals,
 *      and the frame fits a thread's values area; the
 *      method's descriptor is well formed.
 *   2. Targets: every branch, switch target and default lands inside the code on an instruction's start; every
 *      exception handler's start and entry do too, its end does or is the code's length, and its range is not empty.
 *   3. Operand stack depths, in slots, over the code reachable from pc 0: each instruction's pops and pushes (from the
 *      constant pool's descriptor for invokes, field access and ldc), never below 0 nor above max_stack, and the same
 *      depth wherever paths meet (a branch target, a fall-through into one, a handler's entry, which has depth 1).
 *      jsr and jsr_w push one slot (the return address) and continue at their target; a ret continues at every pc that
 *      follows a jsr or jsr_w of the method, each with the depth the ret has. Code no path reaches is checked by the
 *      first two passes only.
 *
 * Why reachable code is enough. A frame starts at pc 0, and the loop moves only from an instruction to its
 * successors: the next instruction, a branch's or a switch's targets, a jsr's target, a handler's entry (from an
 * instruction its range covers, itself reached), or a ret's target. The pass follows every one of those from pc 0. A
 * ret's target is a value in a local, which a check of depths alone cannot follow: the method's ret targets (the pcs
 * that follow its jsr and jsr_w instructions) are written beside its code, and C's ret and wide ret take only those,
 * throwing VerifyError otherwise; every one of them is a successor of every ret here, so whichever one a ret takes,
 * the pass has been there with that depth.
 *
 * The contract for whoever resumes the C loop. The loop is safe only while the frames it runs keep the depths this
 * check proved, so code that changes a frame between runs keeps them:
 *   - On resuming after an exit, the frame's sp is exactly what the instruction's effect as checked here gives: for a
 *     call, the arguments its call site's descriptor names popped and the result that descriptor names pushed (a
 *     method run for the call has the call site's argument and result slots, and a return leaves the caller's sp by
 *     the call site's result slots, whatever the return instruction); for field access and ldc, the slots their constant's descriptor or kind
 *     gives; at an exception handler's entry, the locals' end plus one (depth 1, the exception), whatever the depth
 *     was where it was thrown.
 *   - A return instruction the loop carries out is always the one its method's descriptor returns by: every other
 *     one is written into the block as QUICK_WRONG_RETURN, which throws. TypeScript reads a returned value by the
 *     method's descriptor, and the loop moves the slots its return instruction names.
 *   - A call site whose resolved method's descriptor differs from the site's own (a signature-polymorphic call such as
 *     MethodHandle.invoke) still leaves the site's descriptor's effect: the site's descriptor is what was checked.
 *   - A pc the loop resumes at is one the check reached: the instruction after the one that exited, a branch target,
 *     a handler's entry, or a ret target from the bitmap; or the instruction that exited itself, with the frame as the
 *     exit left it, after its operand is resolved, its class initialised or a collection made room.
 *   - An instruction in the block is rewritten only to a quick form of itself (driver.ts quickenInBlock): the same
 *     length, the same branches and, for field access and ldc, the same slots its constant gives.
 *   - A method record whose code address (METHOD_CODE) is 0 has no code the loop may run: never set one but through
 *     codeFor, which writes it only after the method passes.
 *
 * What it does not prove: types. A slot holding an int where a reference is used, or a ret's local holding something
 * other than a return address, passes; where C reads a reference it does so on its own terms.
 *
 * Cost: the first two passes are linear in the code's bytes and the exception table; the third enters each handler
 * once, at the first reachable instruction its range covers, finding the handlers covering a pc through a tree
 * (Handlers below), so it costs O((instructions + handlers) log handlers) even for a table of 65,535 entries that all
 * cover all of a method of 65,535 instructions. A descriptor is parsed once per instruction that names one.
 */

import type { CpEntry, ExceptionHandler } from '../classfile';
import type { JMethod } from '../loader';
import { THREAD_MAX_SLOTS } from './layout';

/** What the check reads of a method. */
export interface CodeInput {
  /** The bytecode as the class file has it (a hooked goto, 0xcb, where the class library's loop hooks put one). */
  readonly code: Uint8Array;
  readonly maxStack: number;
  readonly maxLocals: number;
  readonly handlers: readonly ExceptionHandler[];
  /** The local variable slots the arguments take, this included. */
  readonly argSlots: number;
  /** The method's descriptor: its return type names the one return instruction the code may use. */
  readonly desc: string;
  /** The class's constant pool, as parsed. */
  readonly cp: readonly CpEntry[];
  /** The pcs of the gotos the class library's loop hooks replaced with 0xcb; none when absent. */
  readonly hookedGotos?: { has(pc: number): boolean } | undefined;
}

/**
 * The check's answer: accepted, with the ret targets bitmap (null when the method has no jsr) and the pcs of the
 * return instructions of another kind than the descriptor's, ascending; or rejected, with the reason.
 */
export type CodeVerdict =
  | { readonly ok: true; readonly retTargets: Uint32Array | null; readonly wrongReturns: readonly number[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Raised inside the check with the reason; `format` when the class file breaks a rule of the Code attribute's format
 * that HotSpot reports as ClassFormatError (measured: tests/bdj/verify/hotspot.json), and `budget` when the check
 * stopped at its work budget.
 */
class Reject extends Error {
  constructor(
    message: string,
    readonly format = false,
    readonly budget = false,
  ) {
    super(message);
  }
}

/**
 * Each opcode's length in bytes: 0 for an undefined one (0xcb too: the hooked goto is defined only where a hook is), -1
 * for the switches and wide, which depend on their operands.
 */
export const OPCODE_LENGTH = new Int8Array(256);
/** Each opcode's pops in slots, where they do not depend on the constant pool or the operands (-1 where they do). */
export const OPCODE_POPS = new Int8Array(256).fill(-1);
/** Each opcode's pushes in slots, where they do not depend on the constant pool or the operands (-1 where they do). */
export const OPCODE_PUSHES = new Int8Array(256).fill(-1);
const LENGTH = OPCODE_LENGTH;
const POP = OPCODE_POPS;
const PUSH = OPCODE_PUSHES;
/** The slots a value of each load and store kind takes: int, long, float, double, reference. */
export const KIND_SLOTS: readonly number[] = [1, 2, 1, 2, 1];

{
  const len = (from: number, to: number, n: number): void => void LENGTH.fill(n, from, to + 1);
  const eff = (op: number, pop: number, push: number): void => {
    POP[op] = pop;
    PUSH[op] = push;
  };
  len(0x00, 0x0f, 1);
  len(0x10, 0x10, 2);
  len(0x11, 0x11, 3);
  len(0x12, 0x12, 2);
  len(0x13, 0x14, 3);
  len(0x15, 0x19, 2);
  len(0x1a, 0x35, 1);
  len(0x36, 0x3a, 2);
  len(0x3b, 0x83, 1);
  len(0x84, 0x84, 3);
  len(0x85, 0x98, 1);
  len(0x99, 0xa8, 3);
  len(0xa9, 0xa9, 2);
  len(0xaa, 0xab, -1);
  len(0xac, 0xb1, 1);
  len(0xb2, 0xb8, 3);
  len(0xb9, 0xba, 5);
  len(0xbb, 0xbb, 3);
  len(0xbc, 0xbc, 2);
  len(0xbd, 0xbd, 3);
  len(0xbe, 0xbf, 1);
  len(0xc0, 0xc1, 3);
  len(0xc2, 0xc3, 1);
  len(0xc4, 0xc4, -1);
  len(0xc5, 0xc5, 4);
  len(0xc6, 0xc7, 3);
  len(0xc8, 0xc9, 5);
  // 0xcb, the hooked goto, is defined only where a hook is: see instructionLength

  eff(0x00, 0, 0);
  for (let op = 0x01; op <= 0x08; op++) eff(op, 0, 1);
  eff(0x09, 0, 2);
  eff(0x0a, 0, 2);
  for (let op = 0x0b; op <= 0x0d; op++) eff(op, 0, 1);
  eff(0x0e, 0, 2);
  eff(0x0f, 0, 2);
  eff(0x10, 0, 1);
  eff(0x11, 0, 1);
  for (let k = 0; k < 5; k++) {
    eff(0x15 + k, 0, KIND_SLOTS[k]!);
    eff(0x36 + k, KIND_SLOTS[k]!, 0);
    for (let n = 0; n < 4; n++) {
      eff(0x1a + 4 * k + n, 0, KIND_SLOTS[k]!);
      eff(0x3b + 4 * k + n, KIND_SLOTS[k]!, 0);
    }
  }
  [1, 2, 1, 2, 1, 1, 1, 1].forEach((push, i) => eff(0x2e + i, 2, push)); // array loads
  [3, 4, 3, 4, 3, 3, 3, 3].forEach((pop, i) => eff(0x4f + i, pop, 0)); // array stores
  [[1, 0], [2, 0], [1, 2], [2, 3], [3, 4], [2, 4], [3, 5], [4, 6], [2, 2]].forEach(([pop, push], i) => eff(0x57 + i, pop!, push!));
  for (let op = 0x60; op <= 0x73; op++) eff(op, (op - 0x60) % 2 === 0 ? 2 : 4, (op - 0x60) % 2 === 0 ? 1 : 2); // i, l, f, d by turns
  [[1, 1], [2, 2], [1, 1], [2, 2]].forEach(([pop, push], i) => eff(0x74 + i, pop!, push!)); // negations
  for (let op = 0x78; op <= 0x7d; op++) eff(op, (op - 0x78) % 2 === 0 ? 2 : 3, (op - 0x78) % 2 === 0 ? 1 : 2); // shifts
  for (let op = 0x7e; op <= 0x83; op++) eff(op, (op - 0x7e) % 2 === 0 ? 2 : 4, (op - 0x7e) % 2 === 0 ? 1 : 2); // and, or, xor
  eff(0x84, 0, 0);
  [[1, 2], [1, 1], [1, 2], [2, 1], [2, 1], [2, 2], [1, 1], [1, 2], [1, 2], [2, 1], [2, 2], [2, 1], [1, 1], [1, 1], [1, 1]].forEach(([pop, push], i) => eff(0x85 + i, pop!, push!));
  eff(0x94, 4, 1);
  eff(0x95, 2, 1);
  eff(0x96, 2, 1);
  eff(0x97, 4, 1);
  eff(0x98, 4, 1);
  for (let op = 0x99; op <= 0x9e; op++) eff(op, 1, 0);
  for (let op = 0x9f; op <= 0xa6; op++) eff(op, 2, 0);
  eff(0xa7, 0, 0);
  eff(0xa8, 0, 1);
  eff(0xa9, 0, 0);
  eff(0xaa, 1, 0);
  eff(0xab, 1, 0);
  [1, 2, 1, 2, 1, 0].forEach((pop, i) => eff(0xac + i, pop, 0)); // returns
  eff(0xbb, 0, 1);
  eff(0xbc, 1, 1);
  eff(0xbd, 1, 1);
  eff(0xbe, 1, 1);
  eff(0xbf, 1, 0);
  eff(0xc0, 1, 1);
  eff(0xc1, 1, 1);
  eff(0xc2, 1, 0);
  eff(0xc3, 1, 0);
  eff(0xc6, 1, 0);
  eff(0xc7, 1, 0);
  eff(0xc8, 0, 0);
  eff(0xc9, 0, 1);
  eff(0xcb, 0, 0);
}

/** Whether `op` is one wide may modify: a load, a store, iinc or ret. */
export const isWideSub = (op: number): boolean => (op >= 0x15 && op <= 0x19) || (op >= 0x36 && op <= 0x3a) || op === 0x84 || op === 0xa9;

/** Whether control never goes on from instruction `op` to the next one (a return, athrow, an unconditional branch, ret, a switch). */
export const isEnd = (op: number): boolean => op === 0xa7 || op === 0xc8 || op === 0xcb || op === 0xa9 || op === 0xaa || op === 0xab || (op >= 0xac && op <= 0xb1) || op === 0xbf;

/** The slots of the field descriptor starting at `i` of `d`, and where it ends; null when there is none there. */
function fieldAt(d: string, i: number): { slots: number; end: number } | null {
  let at = i;
  while (d.charCodeAt(at) === 0x5b) at++; // [
  const array = at > i;
  if (at - i > 255) return null;
  switch (d[at]) {
    case 'B': case 'C': case 'F': case 'I': case 'S': case 'Z':
      return { slots: 1, end: at + 1 };
    case 'J': case 'D':
      return { slots: array ? 1 : 2, end: at + 1 };
    case 'L': {
      const semi = d.indexOf(';', at + 1);
      if (semi <= at + 1) return null;
      return { slots: 1, end: semi + 1 };
    }
    default:
      return null;
  }
}

/** A field descriptor's slots (1 or 2); null when `d` is not one. */
export function fieldSlots(d: string): number | null {
  const f = fieldAt(d, 0);
  return f !== null && f.end === d.length ? f.slots : null;
}

/** descriptorSlots' answers by descriptor: a class's methods name the same few descriptors many times over. */
const slotsByDescriptor = new Map<string, { readonly args: number; readonly ret: number } | null>();

/** A method descriptor's argument slots (no receiver) and return slots (0 for V); null when `d` is not one. */
export function descriptorSlots(d: string): { readonly args: number; readonly ret: number } | null {
  let slots = slotsByDescriptor.get(d);
  if (slots === undefined) {
    slots = parseDescriptorSlots(d);
    // bounded, so that a disc's made-up descriptors cannot grow it for ever
    if (slotsByDescriptor.size >= 16384) slotsByDescriptor.clear();
    slotsByDescriptor.set(d, slots);
  }
  return slots;
}

function parseDescriptorSlots(d: string): { args: number; ret: number } | null {
  if (d.charCodeAt(0) !== 0x28) return null; // (
  let i = 1;
  let args = 0;
  while (i < d.length && d.charCodeAt(i) !== 0x29) {
    const f = fieldAt(d, i);
    if (f === null) return null;
    args += f.slots;
    i = f.end;
  }
  if (i >= d.length) return null;
  i++;
  if (d[i] === 'V' && i + 1 === d.length) return { args, ret: 0 };
  const r = fieldAt(d, i);
  return r !== null && r.end === d.length ? { args, ret: r.slots } : null;
}

/**
 * The return instruction a method of descriptor `d` returns by (0xac ireturn to 0xb1 return); null when `d` is not a
 * method descriptor.
 */
export function returnOpcode(d: string): number | null {
  if (descriptorSlots(d) === null) return null;
  const r = d.charCodeAt(d.indexOf(')') + 1);
  switch (r) {
    case 0x56: return 0xb1; // V
    case 0x4a: return 0xad; // J
    case 0x46: return 0xae; // F
    case 0x44: return 0xaf; // D
    case 0x4c: // L
    case 0x5b: return 0xb0; // [
    default: return 0xac; // Z B C S I
  }
}

/** The return instructions' names, from ireturn (0xac). */
export const RETURN_NAMES: readonly string[] = ['ireturn', 'lreturn', 'freturn', 'dreturn', 'areturn', 'return'];

/** Checks `input`'s code: see the comment at the top of the file. Never throws. */
export function checkCode(input: CodeInput): CodeVerdict {
  try {
    const wrongReturns: number[] = [];
    return { ok: true, retTargets: check(input, wrongReturns, true, false, Infinity).retTargets, wrongReturns };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.message };
    throw e;
  }
}

/**
 * The first two passes of the check alone, instructions and targets, for a caller that computes the operand stack's
 * depths itself (the bytecode verifier, which types every slot as it goes). Accepted: `starts` has a 1 at every pc an
 * instruction starts at (a copy the caller may keep and write), and `retTargets` is the ret targets bitmap (null when
 * the method has no jsr). A return instruction of another kind than the descriptor's passes here, as it does in
 * checkCode. Either answer keeps the method it judged as `of`, so that whoever is handed the answer can tell it is
 * for the method in hand and not another's. Never throws.
 *
 * Beyond checkCode's rules it refuses an exception handler whose entry is pc 0 (HotSpot 8 answers ClassFormatError
 * for one, reached or not; measured). Its work is counted in the verifier's unit (`work`: a byte of code, an exception
 * table entry, and every character of each distinct descriptor the code names), so that what it costs
 * is bounded by `budget`: past it the method is refused with `budget` set. A refusal whose rule HotSpot reports as
 * ClassFormatError has `format` set: the code's length, arguments past max_locals, an empty handler range, a handler's
 * entry not on an instruction or at pc 0.
 */
export function checkStructure(
  input: CodeInput,
  budget = Infinity,
): (
  | { readonly ok: true; readonly starts: Uint8Array; readonly retTargets: Uint32Array | null; readonly work: number }
  | { readonly ok: false; readonly reason: string; readonly format: boolean; readonly budget: boolean }
) & { readonly of: CodeInput } {
  try {
    const { retTargets, work } = check(input, [], false, true, budget);
    return { ok: true, starts: scratch.start.slice(0, input.code.length), retTargets, work, of: input };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.message, format: e.format, budget: e.budget, of: input };
    throw e;
  }
}

/** Checks a method of a linked class: its code as its class file has it, with the class's hooked gotos. */
export function checkMethodCode(m: JMethod): CodeVerdict {
  const code = m.code;
  if (code === null) return { ok: false, reason: 'no code' };
  return checkCode({
    code: code.code,
    maxStack: code.maxStack,
    maxLocals: code.maxLocals,
    handlers: code.handlers,
    argSlots: m.argSlots,
    desc: m.desc,
    cp: m.cls.file?.cp ?? [],
    hookedGotos: m.loopHooks,
  });
}

/**
 * The handlers of an exception table not yet entered, found by pc. A handler's entry has depth 1 whichever
 * instruction of its range throws, so it is entered once, at the first reachable instruction its range covers. The
 * handlers are kept sorted by start in a tree of the largest end among those not yet entered, so that the ones
 * covering a pc are found in O(log n) each and a pc covered by none costs O(log n): with every handler entered at most
 * once, the whole pass costs O((instructions + handlers) log handlers) however large the table is.
 */
class Handlers {
  private readonly handlers: readonly ExceptionHandler[];
  /** Handler indices sorted by start (then by index). */
  private readonly order: Int32Array;
  /** The starts in that order. */
  private readonly starts: Int32Array;
  /** Leaves from `size`: each handler's end in that order, -1 once entered; above them, each node's larger child. */
  private readonly tree: Int32Array;
  private readonly size: number;
  private readonly found: number[] = [];
  private readonly stack: number[] = [];

  constructor(handlers: readonly ExceptionHandler[]) {
    this.handlers = handlers;
    const n = handlers.length;
    this.order = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => handlers[a]!.startPc - handlers[b]!.startPc || a - b);
    this.starts = Int32Array.from(this.order, (i) => handlers[i]!.startPc);
    let size = 1;
    while (size < n) size <<= 1;
    this.size = size;
    const tree = (this.tree = new Int32Array(2 * size).fill(-1));
    this.order.forEach((h, k) => (tree[size + k] = handlers[h]!.endPc));
    for (let k = size - 1; k >= 1; k--) tree[k] = Math.max(tree[2 * k]!, tree[2 * k + 1]!);
  }

  /** Enters, in exception-table order, every handler not entered yet whose range covers `at`. */
  enter(at: number, reach: (to: number, depth: number) => void): void {
    const { tree, size, starts, found, stack } = this;
    // every handler entered, or none not entered covering `at`: nothing to search
    if (tree[1]! <= at) return;
    // the handlers that start at or before `at`: the first `limit` in start order
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid]! <= at) lo = mid + 1;
      else hi = mid;
    }
    const limit = lo;
    if (limit === 0 || tree[1]! <= at) return;
    // the leaves below `limit` whose end is past `at`: those not entered yet that cover it
    found.length = 0;
    stack.length = 0;
    stack.push(1, 0, size);
    while (stack.length > 0) {
      const width = stack.pop()!;
      const first = stack.pop()!;
      const node = stack.pop()!;
      if (first >= limit || tree[node]! <= at) continue;
      if (node >= size) {
        found.push(node - size);
        continue;
      }
      const half = width >>> 1;
      stack.push(2 * node + 1, first + half, half, 2 * node, first, half);
    }
    if (found.length === 0) return;
    const entered = found.map((k) => this.order[k]!).sort((a, b) => a - b);
    for (const k of found) {
      let node = size + k;
      tree[node] = -1;
      for (node >>>= 1; node >= 1; node >>>= 1) tree[node] = Math.max(tree[2 * node]!, tree[2 * node + 1]!);
    }
    for (const h of entered) reach(this.handlers[h]!.handlerPc, 1);
  }
}

/* The constant kinds each instruction takes, and the names its rejections give. */
const LDC_TAGS: readonly string[] = ['int', 'float', 'string', 'class', 'mtype', 'mhandle'];
const LDC2_TAGS: readonly string[] = ['long', 'double'];
const CLASS_TAGS: readonly string[] = ['class'];
const FIELD_TAGS: readonly string[] = ['fieldref'];
const FIELD_NAMES: readonly string[] = ['getstatic', 'putstatic', 'getfield', 'putfield'];
const INVOKE_NAMES: readonly string[] = ['invokevirtual', 'invokespecial', 'invokestatic', 'invokeinterface', 'invokedynamic'];
const FIELD_WHAT: readonly string[] = FIELD_NAMES.map((n) => `a field for ${n}`);
const INVOKE_WHAT: readonly string[] = INVOKE_NAMES.map((n) => `a method for ${n}`);
const INVOKE_TAGS: readonly (readonly string[])[] = [['methodref'], ['methodref', 'imethodref'], ['methodref', 'imethodref'], ['imethodref'], ['indy']];

/** The per-pc arrays of a check, kept for the next one (a check never runs inside another): grown, never shrunk. */
const scratch = { start: new Uint8Array(0), pops: new Int32Array(0), pushes: new Int32Array(0), lengths: new Int32Array(0), depth: new Int32Array(0) };

/** Whether instruction `op` may go somewhere other than the next instruction by a branch, a jsr or a switch (branches' cases). */
const branchesFrom = (op: number): boolean => (op >= 0x99 && op <= 0xab) || (op >= 0xc6 && op <= 0xcb);

/** Makes the scratch arrays room for code of `n` bytes. */
function grow(n: number): void {
  const size = Math.max(n, 2 * scratch.start.length, 1024);
  scratch.start = new Uint8Array(size);
  scratch.pops = new Int32Array(size);
  scratch.pushes = new Int32Array(size);
  scratch.lengths = new Int32Array(size);
  scratch.depth = new Int32Array(size);
}

/**
 * The check's passes over `input`: the first two always, the third (depths) when `depths` is set; `verifier` adds the
 * rules only the bytecode verifier's structural pass keeps (checkStructure). The work done, counted as checkStructure
 * says, is refused past `budget`.
 */
function check(input: CodeInput, wrongReturns: number[], depths: boolean, verifier: boolean, budget: number): { retTargets: Uint32Array | null; work: number } {
  const { code, maxStack, maxLocals, handlers, cp } = input;
  const n = code.length;
  const fail = (why: string, format = false): never => {
    throw new Reject(why, format);
  };
  let spent = n + handlers.length + input.desc.length;
  /** The descriptors' constants counted so far. */
  const named = new Set<number>();
  const spend = (w: number): void => {
    spent += w;
    if (spent > budget) throw new Reject('the method needs more work than the verifier does for one', false, true);
  };
  if (n === 0 || n > 65535) fail(`code length ${n}: a method's code is 1 to 65535 bytes`, true);
  if (input.argSlots > maxLocals) fail(`arguments take ${input.argSlots} slots, past max_locals ${maxLocals}`, true);
  spend(0);
  if (maxLocals + maxStack > THREAD_MAX_SLOTS) fail(`a frame of ${maxLocals + maxStack} slots passes a thread's ${THREAD_MAX_SLOTS}`);
  const returns = returnOpcode(input.desc);
  if (returns === null) fail(`the method's descriptor ${input.desc} is not one`);

  const u1 = (i: number): number => code[i]!;
  const u2 = (i: number): number => (code[i]! << 8) | code[i + 1]!;
  const s2 = (i: number): number => ((code[i]! << 24) >> 16) | code[i + 1]!;
  const s4 = (i: number): number => (code[i]! << 24) | (code[i + 1]! << 16) | (code[i + 2]! << 8) | code[i + 3]!;
  const hooked = input.hookedGotos;

  // pass 1: instructions, their operands, locals and constants; each start's pops and pushes
  if (scratch.start.length < n) grow(n);
  // scratch kept between checks: start cleared here; pops, pushes and lengths are read only at starts, each written first
  const start = scratch.start;
  start.fill(0, 0, n);
  const pops = scratch.pops;
  const pushes = scratch.pushes;
  const lengths = scratch.lengths;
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
    const descIndex = (nat as { desc: number }).desc;
    const d = utf8(pc, descIndex);
    // a descriptor is read once for each constant (later namings find the same string, whose hash is kept, in the
    // cache), so its characters are counted the first time the method names it
    if (!named.has(descIndex)) {
      named.add(descIndex);
      spend(d.length);
    }
    return d;
  };
  let pc = 0;
  let last = 0;
  while (pc < n) {
    const op = u1(pc);
    let length = LENGTH[op]!;
    if (op === 0xcb && hooked?.has(pc) === true) length = 3;
    if (length === 0) fail(`pc ${pc}: undefined opcode 0x${op.toString(16)}`);
    let pop = POP[op]!;
    let push = PUSH[op]!;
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
        pop = POP[sub]!;
        push = PUSH[sub]!;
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
      constant(pc, op === 0x12 ? u1(pc + 1) : u2(pc + 1), 'one ldc loads', LDC_TAGS);
      pop = 0;
      push = 1;
    } else if (op === 0x14) {
      constant(pc, u2(pc + 1), 'one ldc2_w loads', LDC2_TAGS);
      pop = 0;
      push = 2;
    } else if (op >= 0xb2 && op <= 0xb5) {
      const names = FIELD_NAMES;
      const ref = constant(pc, u2(pc + 1), FIELD_WHAT[op - 0xb2]!, FIELD_TAGS) as { nat: number };
      const slots = fieldSlots(natDesc(pc, ref.nat));
      if (slots === null) fail(`pc ${pc}: bad descriptor for ${names[op - 0xb2]}`);
      const receiver = op >= 0xb4 ? 1 : 0;
      const value = slots!;
      pop = receiver + (op === 0xb3 || op === 0xb5 ? value : 0);
      push = op === 0xb2 || op === 0xb4 ? value : 0;
    } else if (op >= 0xb6 && op <= 0xba) {
      const names = INVOKE_NAMES;
      const tags = INVOKE_TAGS[op - 0xb6]!;
      const ref = constant(pc, u2(pc + 1), INVOKE_WHAT[op - 0xb6]!, tags) as { nat: number };
      const slots = descriptorSlots(natDesc(pc, ref.nat));
      if (slots === null) fail(`pc ${pc}: bad descriptor for ${names[op - 0xb6]}`);
      pop = slots!.args + (op === 0xb8 || op === 0xba ? 0 : 1);
      push = slots!.ret;
      if (op === 0xb9 && (u1(pc + 3) !== pop || u1(pc + 4) !== 0)) fail(`pc ${pc}: invokeinterface with count ${u1(pc + 3)} and ${u1(pc + 4)} for ${pop} argument slots`);
      if (op === 0xba && (u1(pc + 3) !== 0 || u1(pc + 4) !== 0)) fail(`pc ${pc}: invokedynamic with ${u1(pc + 3)} and ${u1(pc + 4)} where the format has zeros`);
    } else if (op === 0xbb || op === 0xbd || op === 0xc0 || op === 0xc1) {
      constant(pc, u2(pc + 1), op === 0xbb ? 'a class for new' : op === 0xbd ? 'a class for anewarray' : op === 0xc0 ? 'a class for checkcast' : 'a class for instanceof', CLASS_TAGS);
    } else if (op === 0xbc) {
      const type = u1(pc + 1);
      if (type < 4 || type > 11) fail(`pc ${pc}: newarray of type ${type}`);
    } else if (op === 0xc5) {
      constant(pc, u2(pc + 1), 'a class for multianewarray', CLASS_TAGS);
      const dims = u1(pc + 3);
      if (dims === 0) fail(`pc ${pc}: multianewarray of 0 dimensions`);
      pop = dims;
      push = 1;
    } else if (op === 0xa8 || op === 0xc9) {
      afterJsr.push(pc + length);
    }
    start[pc] = 1;
    lengths[pc] = length;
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
  const none = (): void => {};
  for (let at = 0; at < n; at += lengths[at]!) if (branchesFrom(u1(at))) branches(at, none);
  handlers.forEach((h, i) => {
    const onStart = (pcAt: number): boolean => pcAt >= 0 && pcAt < n && start[pcAt] === 1;
    const where = (what: string, v: number): string => `handler ${i}: ${what} ${v} ${v < 0 || v > n || (what !== 'end' && v === n) ? 'outside the code' : 'not on an instruction boundary'}`;
    if (!onStart(h.startPc)) fail(where('start', h.startPc));
    if (h.endPc !== n && !onStart(h.endPc)) fail(where('end', h.endPc));
    if (!onStart(h.handlerPc)) fail(where('entry', h.handlerPc), true);
    if (h.endPc <= h.startPc) fail(`handler ${i}: empty range ${h.startPc} to ${h.endPc}`, true);
    if (verifier && h.handlerPc === 0) fail(`handler ${i}: entry at pc 0`, true);
  });

  let retTargets: Uint32Array | null = null;
  if (afterJsr.length > 0) {
    retTargets = new Uint32Array((n + 31) >>> 5);
    for (const to of afterJsr) retTargets[to >>> 5]! |= 1 << (to & 31);
  }
  if (!depths) return { retTargets, work: spent };

  // pass 3: depths over reachable code
  const enterable = handlers.length === 0 ? null : new Handlers(handlers);
  const depth = scratch.depth;
  depth.fill(-1, 0, n);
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
  let outDepth = 0;
  const reachOut = (to: number): void => reach(to, outDepth);
  reach(0, 0);
  while (work.length > 0) {
    const at = work.pop()!;
    const d = depth[at]!;
    const after = d - pops[at]!;
    if (after < 0) fail(`pc ${at}: operand stack underflow (depth ${d}, ${pops[at]} taken)`);
    const out = after + pushes[at]!;
    if (out > maxStack) fail(`pc ${at}: depth ${out} past max_stack ${maxStack}`);
    if (enterable !== null) enterable.enter(at, reach);
    const op = u1(at);
    if (branchesFrom(op)) {
      outDepth = out;
      branches(at, reachOut);
    }
    if (op === 0xa9 || (op === 0xc4 && u1(at + 1) === 0xa9)) {
      for (const to of afterJsr) reach(to, out);
    } else if (!isEnd(op) && op !== 0xa8 && op !== 0xc9) {
      reach(at + lengths[at]!, out);
    }
  }

  return { retTargets, work: spent };
}
