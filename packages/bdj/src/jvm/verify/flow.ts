/*
 * Original code for Seikou: the bytecode verifier's data-flow: every local variable and operand stack slot of a
 * method is given a type at every instruction the method can reach, and every instruction's operands are held to the
 * types it needs. Written from the Java Virtual Machine Specification, Java SE 8 edition (4.10.2, verification by
 * type inference; chapter 6 for each instruction's operands and results; 4.10.1.2 and 4.10.1.8 for assignability and
 * the protected rule), only; no other virtual machine's source was read, copied or paraphrased.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * How it works. The structural check's first two passes run first (code-check.ts: instructions, constants' kinds,
 * locals' indices, targets). Then the flow follows the code from pc 0 with one frame: the locals, the operand stack
 * and whether a constructor has called a constructor of its class or superclass yet. A frame is kept only at the
 * places paths can meet, the leaders: pc 0, every branch and switch target, every handler's entry. From a leader the
 * frame is carried instruction by instruction, each one checking what it takes and writing what it leaves, until an
 * instruction that does not go on to the next one, or the next leader. Whatever reaches a leader is merged into the
 * frame kept there, slot by slot (state.ts mergeWord); a leader whose frame changed is followed again. Types only ever
 * move up a finite order (a class to a superclass, anything to unusable), so this ends.
 *
 * A handler's entry takes the locals of every instruction its range covers, as they are before that instruction, and
 * a stack of one slot, its catch type. Every catch type of the method is shown to be a Throwable before the flow
 * starts, reached or not. What an instruction does to the locals as its last act the handlers over it alone do not
 * see: a store (narrow, wide, of two slots), iinc and ret give them the frame before and nothing more, as HotSpot
 * does. Two instructions give them a second frame as well:
 * - a constructor call (invokespecial <init>): the frame before it with every slot of the object it is called on
 *   unusable, `this` of a constructor included, and the constructor's "has called another constructor" as it was.
 *   A constructor that throws leaves an object on which no constructor has finished; the handler may neither use
 *   it nor call a constructor on it again (4.10.1.9), and a constructor's handler there may only throw.
 * - a jsr: the frame the subroutine is given, with the caller's objects not yet initialised unusable (below).
 *
 * Interfaces. A slot, argument, field or return value of an interface type holds null or some object, and the
 * verifier shows no more: an object of any class is assignable to any interface (4.10.1.2), an array of a
 * primitive type too, and an array of references to Cloneable and java.io.Serializable only (state.ts
 * assignableWord; HotSpot 8, measured). Where two paths meet, an interface and anything else are Object, and
 * Object is a receiver for invokeinterface. So the receiver of an invokeinterface is shown to be an object or an
 * array of ints, never to implement the interface, and the interpreters must keep, for every invokeinterface, the
 * search of the receiver's own class for the method (IncompatibleClassChangeError or AbstractMethodError when it
 * has none) with no table indexed by the interface before that search has answered; checkcast, instanceof and
 * aastore's store check stay tests at run time as well. The same holds wherever the class an instruction names is an
 * interface: an interface-typed slot may hold any object, an int[] included, so an invokevirtual, getfield or
 * putfield whose named class is an interface is proven only "a reference", and its resolution must answer (an
 * IncompatibleClassChangeError) before any table or field offset is used.
 *
 * Only reachable code is typed. Code no path reaches has passed the structural check and never runs.
 *
 * What a refusal means. The first rule broken on the path the flow happened to follow is the one reported, with the
 * pc of its instruction; where a merge or a handler's entry is refused, the pc is the place the paths meet.
 *
 * Classes. A slot's class is a name; a class is looked up only where the answer depends on it (state.ts). When the
 * facts answer that one is not loaded, the flow gives up with that name: the caller loads it and verifies the method
 * again from its start. The flow never loads and never throws for bad input.
 *
 * Objects not yet initialised. `new` at a pc gives the type "made at that pc", which nothing may use but a
 * constructor call; the call turns every slot of that type into the class. No slot can hold that type when its `new`
 * runs again: the first frame to reach the leader before a `new` cannot hold it (only that `new` makes it), and a
 * later frame's slot of it merges there with something else, to unusable. So an object left over from an earlier
 * pass of a loop is never taken for the one a later constructor call initialises, and no rule about backward
 * branches is needed.
 *
 * Subroutines (jsr, jsr_w, ret; 4.10.2.5). Every frame has the list of subroutines its instruction is inside
 * (subroutines.ts), each with the locals read or written since it was entered. A return address is typed by its
 * subroutine. What makes the merge at a ret sound is that the ret goes to the instruction after the jsr that began
 * the activation it leaves; a type that names only the subroutine does not say so, so this is what is kept true of
 * every frame, and what each rule below is there for. Call the activation of a subroutine S, at a moment of a run,
 * the last jsr S executed. Then:
 *
 *   for each subroutine S of a frame's list, every slot typed "usable return address of S" holds the address after
 *   S's activation, and every local not marked in S's level holds the value it had when that jsr ran; and of two
 *   subroutines of the list, the one that comes first has the earlier activation.
 *
 * - Only jsr makes a return address. It gives the subroutine's first instruction the frame with the address pushed
 *   and S added at the end of the list with nothing marked; every older slot typed as an address of S is dead
 *   there (it may be moved, stored and thrown away, and no ret takes it), so the new activation's address is the
 *   only usable one.
 * - jsr S with S in the list is refused (recursive-jsr). So while S is in the list no jsr S runs, and the levels
 *   of the list before S keep their meaning through S.
 * - Every instruction that reads or writes a local marks it in every level of the list.
 * - Where paths meet, the list is the subroutines both paths are inside; a slot that held an address of a
 *   subroutine dropped there is dead. Dropping only forgets. So a subroutine left by a branch, or by an exception
 *   to a handler that also covers code outside it, is simply no longer in the list, and its addresses return
 *   nowhere. A frame holds a usable return address only of a subroutine in its list.
 * - ret needs a local typed as a usable address of a subroutine S of the list. Its successors are the instructions
 *   after every jsr S followed. Each takes, of that jsr's list, the subroutines the ret's list holds before S (one
 *   the ret's list has not there was dropped inside S, and may have been entered again since: its activation is
 *   no longer the jsr's); the locals not marked in S's level as that jsr's frame has them (their values are the
 *   same as when it ran, by the invariant: the run came from the jsr that is S's activation, and that is the one
 *   returned to); the marked ones and the stack as the ret's frame has them. A return address stays usable only
 *   for a subroutine of that new list, where the ret's frame and the jsr's mean the same activation by it. S's
 *   own, and those of subroutines entered inside S, are dead: an address is usable until its activation ends and
 *   never after. A ret through an outer subroutine's address from an inner one leaves both.
 *
 * Objects not yet initialised and subroutines. What must stay true is that every slot of a frame typed by one
 * `new` holds one object, and that it is not initialised. In the frame a jsr gives the subroutine, every such slot
 * is unusable: the subroutine cannot reach an object its caller has not initialised (nothing else can hold one),
 * so it can neither call a constructor on it nor use it. After the return a local the subroutine did not touch is
 * typed as the jsr's frame has it, the caller's object not yet initialised as before; a local it touched or a stack
 * slot that holds one the subroutine made is unusable, so the only slots typed by a `new` after a return are the
 * caller's own, all one object still. A constructor cannot run twice on an object through a copy the subroutine
 * left alone, because the subroutine could not run it once. `this` of a constructor is not hidden so: a subroutine
 * may make the constructor call on it. The call is marked in every level of the list, as a local touched is. An
 * untouched copy of `this` is initialised after the return when the ret's frame says the call was made on every
 * path, not initialised as before when no level mark says it was made on any, and unusable otherwise.
 *
 * Rules that are no part of that proof. They make the verdict the one HotSpot 8 gives (measured as a black box:
 * tests/bdj/verify/hotspot.json, and generated programs by the ten thousand), so that nothing it refuses is
 * accepted here and as little as can be proven is refused that it accepts:
 * - a subroutine has one ret instruction (`subroutine`);
 * - return addresses of two subroutines that meet in a stack slot refuse the method, as any two types with nothing
 *   in common do there (4.10.2.2); a dead address is still its subroutine's;
 * - a stack slot made unusable (an object not yet initialised, across a jsr or a ret) takes anything that meets it
 *   later, and a stack that holds one may not change: at any instruction reached again, leader or not, every slot
 *   must be covered by the type it first had there (`sameStack`). HotSpot keeps a frame for every instruction, and
 *   this is its rule for all of them; without an unusable slot a change inside a block refuses nothing;
 * - after a return the constructor's "has called another constructor" is the ret's frame's alone;
 * - the order leaders are followed in: the first one changed at or after the instruction that follows the last
 *   one executed, going round the code. A jsr is judged recursive by the list it has when it is followed, so the
 *   verdict depends on the order, and this is the order of a verifier that looks for the next instruction whose
 *   "changed" bit is set. For the same reason the instruction after a jsr is not given a frame when the jsr is
 *   followed: the subroutine's ret is marked changed, and gives it when its turn comes.
 *
 * Following a jsr and a ret costs frames, not paths: a jsr, the instruction after it and a ret are leaders, the
 * ret's return to one jsr is worked out from the two frames kept there, again whenever either changes, and every
 * word of it is counted. A nest of k subroutines each called twice (2^k ways down) costs about k^2.7; the budget
 * refuses it somewhere between 128 and 200 deep. A ret followed again for one jsr works out that jsr's return
 * only, so m calls of one subroutine cost m returns, not m times m.
 *
 * Cost. Each kept frame is max_locals + max_stack words; a method whose frames together would pass FRAME_BUDGET
 * words is refused as unsupported rather than run out of memory. That bounds memory only. Time is not bounded by the
 * method's size: a leader is followed again each time a slot of its frame moves up, and a slot can move as many times
 * as its class has superclasses, so a method of k locals holding a chain of k classes, shifted one place a pass,
 * costs k passes of k merges of k superclass steps; and every instruction a handler covers looks at every entry of
 * the exception table and merges into each covering handler what changed. So the flow counts its work and refuses
 * the method as unsupported once the count passes WORK_BUDGET. An instruction a handler covers merges into that
 * handler's entry only the locals stored to since it last did, so stores under handlers cost the stores times the
 * handlers, not that times max_locals.
 *
 * The count is a bound on time only while every operation costs what it counts, so nothing here does work that
 * grows with a name's length or a frame's width without counting it. A constant is read once: its class word, its
 * member and its descriptor's types are kept by the constant's index, and the reading is counted by the length of
 * what is read. Types are compared and taken apart by number (state.ts), never by name. Whatever walks the locals
 * (a merge, a constructor call's replacement, the scan at `new`) counts them. What is not counted, each done once: the
 * scan for leaders, the exception table's ranges and the arrays made for them, bounded by the method's own size.
 * The structural check reads every distinct descriptor the code names, which the method's size does not bound (a
 * constant may be 65,535 bytes long); it counts those characters, its bytes and its exception table in the same unit
 * (code-check.ts checkStructure), the flow is given what is left of WORK_BUDGET after it, and a method whose
 * structural check alone passes the budget is refused as unsupported there and then.
 *
 * The method's class and superclass must have class names (4.2.1): `this` is of the method's class, and a class
 * named `[I` would make it an array. Nothing checks the name where a class is defined, so it is checked here.
 *
 * The facts are not trusted to answer classes of a class's shape either. Every class they give, by name or as the
 * class a protected member is declared in, is held to it with its whole chain of superclasses before anything is
 * read from it (state.ts ClassTable.admit): the name asked, a class's name and never an array type's, a chain of
 * classes that ends at Object. A method whose verification meets one that is not is refused as `structure`. So no
 * superclass can become an array type at a merge, the protected rule's chain holds only classes, and nothing is
 * accepted because the facts were honest about a name.
 */

import type { CpEntry } from '../classfile';
import { OPCODE_LENGTH, checkStructure, returnOpcode } from '../native/code-check';
import {
  ClassTable, OBJECT, T_DOUBLE, T_DOUBLE2, T_FLOAT, T_INT, T_LONG, T_LONG2, T_NULL, T_TOP, T_UNINIT_THIS, assignableWord,
  deadWord, isAddressWord, isClassWord, isReturnWord, isUninitWord, legalClassName, mergeWord, returnWord, uninitWord, wordPayload,
} from './state';
import {
  NO_SUBROUTINES, enterSubroutine, leaveByRet, levelWords, mergeLists, subroutineAt, touchLocal, touched,
  type ListMerge,
} from './subroutines';
import type { ClassFacts, ClassInfo, VerifyInput, VerifyReason, VerifyVerdict } from './types';

/** The most words the frames kept for one method may take together. */
const FRAME_BUDGET = 1 << 22;

/**
 * The most work the flow does for one method before it refuses it as `unsupported`. A word merged, copied or
 * scanned, an exception table entry looked at, a superclass stepped over and a character of a name or descriptor
 * read for the first time each count one; a dimension of two array types passed counts three; an instruction
 * INSTRUCTION_WORK, and choosing the next leader to follow one. The largest count any method of the class library
 * needs is 95,784 (tests/bdj/verify-library.test.ts holds it); this is 175 times that. A method that spends all of it takes 13 to
 * 55 ms in Node on a desktop by the kind of work, the most found being stores under 65,535 handlers.
 */
export const WORK_BUDGET = 1 << 24;
/** What one instruction counts for: it costs about as much as this many words merged. */
const INSTRUCTION_WORK = 8;

const THROWABLE = 'java/lang/Throwable';
const ACC_STATIC = 0x0008;
/** The bit of a `starts` byte that marks a leader. */
const LEADER = 2;
/** A method descriptor's return type when it is void. */
const VOID = -1;
/** newarray's types 4 to 11 as array types. */
const PRIMITIVE_ARRAYS: readonly string[] = ['[Z', '[C', '[F', '[D', '[B', '[S', '[I', '[J'];
/** The array type each primitive array load (iaload 0x2e to saload 0x35) and store takes; aaload's is not one. */
const ARRAY_OF: readonly string[] = ['[I', '[J', '[F', '[D', '', '[B', '[C', '[S'];
/** The type each of those loads leaves and each store takes. */
const ARRAY_VALUE: readonly number[] = [T_INT, T_LONG, T_FLOAT, T_DOUBLE, T_TOP, T_INT, T_INT, T_INT];
/** What each conversion (i2l 0x85 to i2s 0x93) takes and leaves. */
const CONVERT_FROM: readonly number[] = [T_INT, T_INT, T_INT, T_LONG, T_LONG, T_LONG, T_FLOAT, T_FLOAT, T_FLOAT, T_DOUBLE, T_DOUBLE, T_DOUBLE, T_INT, T_INT, T_INT];
const CONVERT_TO: readonly number[] = [T_LONG, T_FLOAT, T_DOUBLE, T_INT, T_FLOAT, T_DOUBLE, T_INT, T_LONG, T_DOUBLE, T_INT, T_LONG, T_FLOAT, T_INT, T_INT, T_INT];
/** The type of each arithmetic kind, in the order the instructions come: int, long, float, double. */
const ARITHMETIC: readonly number[] = [T_INT, T_LONG, T_FLOAT, T_DOUBLE];
/** The type of each load and store kind, in the order the instructions come; the last is a reference. */
const LOCAL_KIND: readonly number[] = [T_INT, T_LONG, T_FLOAT, T_DOUBLE, T_NULL];

/** Thrown inside the flow to refuse the method. */
class Refuse {
  constructor(
    readonly reason: VerifyReason,
    readonly pc: number,
    readonly detail: string,
  ) {}
}

/** Thrown inside the flow when a class must be loaded first. */
class Load {
  constructor(readonly className: string) {}
}

/** A method descriptor's types: one word for each argument (a long's or double's first), and the return type or VOID. */
interface MethodTypes {
  readonly args: readonly number[];
  readonly ret: number;
}

/** A field or method reference of the constant pool, read once. */
interface Member {
  /** The class word of the class the reference names. */
  readonly cls: number;
  readonly name: string;
  readonly desc: string;
  /** The constant that holds the descriptor: what its types are kept under. */
  readonly descAt: number;
  /** What the protected rule found for this reference: undefined until asked; true when the rule applies to it. */
  guarded: boolean | undefined;
  /** The class that declares the protected member, when `guarded`. */
  declarer: ClassInfo | null;
}

/** Whether `w` is a value that takes one slot and may be moved alone: anything but a half of a long or double. */
const single = (w: number): boolean => w !== T_LONG && w !== T_LONG2 && w !== T_DOUBLE && w !== T_DOUBLE2;
/** Whether `w` is a reference of any kind: null, an object of a class, or one not yet initialised. */
const anyReference = (w: number): boolean => w === T_NULL || w === T_UNINIT_THIS || isClassWord(w) || isUninitWord(w);
/** Whether `name` is what a Class constant may hold: a class's internal name, or an array type's descriptor of at most 255 dimensions. */
const validClassName = (name: string): boolean => (name.charCodeAt(0) === 0x5b ? /^\[{1,255}(?:[BCDFIJSZ]|L[^;[]+;)$/.test(name) : name.length > 0);
/** The run-time package of a class by its name (everything up to the last slash). */
const packageOf = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('/')));

/**
 * Verifies a method by type inference: accepted, refused with a reason and a pc, or `load` with the name of a class
 * that must be loaded before a verdict can be reached (the method is then verified again from its start). It is a
 * pure function of the method and of what `facts` answers; it loads nothing and never throws for bad input. jsr,
 * jsr_w and ret are verified below class file version 51 and refused as `jsr-version` from it. The structural check runs first, unless
 * the caller gives its answer for this very method as `checked` (the flow writes into that answer's `starts`, so it
 * serves one verification). An answer is used only when `checkStructure` made it from this method: the same code,
 * constant pool and exception table (the very arrays), the same sizes, descriptor and hooked gotos. Any other
 * answer is passed over and the check runs here, so no method is typed on another's structural guarantees. The
 * arrays are told by identity, not by what they hold: nothing may write `code` between the check and the
 * verification, so both run after the pass that puts the class library's loop hooks into the code as it loads.
 */
export function verifyCode(input: VerifyInput, facts: ClassFacts, checked?: StructureVerdict): VerifyVerdict {
  return verifyCodeCounted(input, facts, checked).verdict;
}

/** What `checkStructure` answers: given to `verifyCode` by a caller that has run it on the same method already. */
export type StructureVerdict = ReturnType<typeof checkStructure>;

/** Whether the structural check's answer `checked` was made from the method `input` is. */
function judged(checked: StructureVerdict, input: VerifyInput): boolean {
  const of: unknown = checked.of;
  if (typeof of !== 'object' || of === null) return false;
  const m = of as Partial<VerifyInput>;
  return (
    m.code === input.code && m.cp === input.cp && m.handlers === input.handlers && m.maxStack === input.maxStack && m.maxLocals === input.maxLocals &&
    m.argSlots === input.argSlots && m.desc === input.desc && m.hookedGotos === input.hookedGotos && (!checked.ok || checked.starts.length === input.code.length)
  );
}

/**
 * `verifyCode`, with the work the flow did (WORK_BUDGET's unit; 0 for a method the structural check refused) and the
 * structural check's (`structural`; the two share the budget): what a measuring tool reads to find how near a method
 * came to it.
 */
export function verifyCodeCounted(input: VerifyInput, facts: ClassFacts, checked?: StructureVerdict): { readonly verdict: VerifyVerdict; readonly work: number; readonly structural: number } {
  // `this` is of the method's class: a class named as an array type would make it an array (the name of a class is
  // not checked where one is defined, so it is here)
  if (!legalClassName(input.className) || (input.superName !== null && !legalClassName(input.superName))) {
    const which = legalClassName(input.className) ? 'superclass' : 'class';
    return { verdict: { ok: false, reason: 'structure', pc: 0, detail: `the method's ${which} has a name that is no class name` }, work: 0, structural: 0 };
  }
  const structure = checked !== undefined && judged(checked, input) ? checked : checkStructure(input, WORK_BUDGET);
  if (!structure.ok) {
    if (structure.budget) return { verdict: { ok: false, reason: 'unsupported', pc: 0, detail: structure.reason }, work: 0, structural: WORK_BUDGET };
    const at = /\bpc (\d+)/.exec(structure.reason);
    const verdict: VerifyVerdict = { ok: false, reason: 'structure', pc: at === null ? 0 : Number(at[1]), detail: structure.reason, ...(structure.format ? { format: true } : {}) };
    return { verdict, work: 0, structural: 0 };
  }
  const classes = new ClassTable(facts);
  const spent = { work: 0 };
  let verdict: VerifyVerdict = { ok: true, retTargets: structure.retTargets };
  // the structural pass's work and the flow's share one budget
  const limit = WORK_BUDGET - structure.work;
  try {
    if (limit < 0) throw new Refuse('unsupported', 0, 'the method needs more work than the verifier does for one');
    flow(input, facts, structure.starts, classes, spent, limit);
  } catch (e) {
    if (e instanceof Refuse) verdict = { ok: false, reason: e.reason, pc: e.pc, detail: e.detail };
    else if (e instanceof Load) verdict = { ok: 'load', className: e.className };
    else throw e;
  }
  // nothing is accepted over facts that were refused, wherever the flow was when they were
  if (verdict.ok === true && classes.refused !== null) verdict = { ok: false, reason: 'structure', pc: 0, detail: classes.refused };
  return { verdict, work: spent.work + classes.steps, structural: structure.work };
}

/**
 * The data-flow over a method that passed the structural check; `starts` is that check's, and is written. The work
 * done is left in `spent.work` and `classes.steps`, however the flow ends.
 */
function flow(input: VerifyInput, facts: ClassFacts, starts: Uint8Array, classes: ClassTable, spent: { work: number }, limit: number): void {
  const { code, maxStack, maxLocals, handlers, cp, className, superName } = input;
  const n = code.length;
  const hooked = input.hookedGotos;
  const own = classes.word(className);
  const OBJECT_WORD = classes.object;
  const THROWABLE_WORD = classes.word(THROWABLE);
  /** The class word of the superclass's name; 0 for Object. */
  const above = superName === null ? 0 : classes.word(superName);
  const isConstructor = input.methodName === '<init>';

  /** The pc of the instruction being checked: where a refusal is reported. */
  let pc = 0;
  const fail = (reason: VerifyReason, detail: string): never => {
    throw new Refuse(reason, pc, detail);
  };
  /** Gives up the verification: refused when the facts gave a class that has not the shape of one, else for the class that must be loaded. */
  const load = (): never => {
    if (classes.refused !== null) fail('structure', classes.refused);
    throw new Load(classes.needed!);
  };
  /** Refuses the method once its work passes the budget. */
  const budget = (): void => {
    if (spent.work + classes.steps > limit) fail('unsupported', 'the method needs more work than the verifier does for one');
  };

  const u2 = (i: number): number => (code[i]! << 8) | code[i + 1]!;
  const s2 = (i: number): number => ((code[i]! << 24) >> 16) | code[i + 1]!;
  const s4 = (i: number): number => (code[i]! << 24) | (code[i + 1]! << 16) | (code[i + 2]! << 8) | code[i + 3]!;

  // ---- the constant pool, read without trusting it ----

  const entry = (i: number): CpEntry & object => {
    const e = cp[i];
    return e == null ? fail('structure', `constant ${i} is not there`) : e;
  };
  const utf8At = (i: number): string => {
    const e = entry(i);
    return e.tag === 'utf8' ? e.value : fail('structure', `constant ${i} is not a name`);
  };
  /*
   * Each constant is read once: its class word, its member and its descriptor's types are kept by the constant's
   * index, so an instruction that names one compares no name and parses nothing the second time. What the first
   * reading costs is counted by the length of what it reads.
   */
  const classWords = new Int32Array(cp.length);
  /** The class word of the name a Class constant holds: an internal name or an array type's descriptor. */
  const classAt = (i: number): number => {
    const had = i < classWords.length ? classWords[i]! : 0;
    if (had !== 0) return had;
    const e = entry(i);
    if (e.tag !== 'class') return fail('structure', `constant ${i} is not a class`);
    const name = utf8At(e.name);
    spent.work += name.length;
    if (!validClassName(name)) return fail('structure', `constant ${i} names no class`);
    const word = classes.word(name);
    classWords[i] = word;
    return word;
  };
  const members: (Member | undefined)[] = [];
  const memberAt = (i: number): Member => {
    let m = members[i];
    if (m === undefined) {
      const e = entry(i);
      if (e.tag !== 'fieldref' && e.tag !== 'methodref' && e.tag !== 'imethodref') return fail('structure', `constant ${i} is not a member reference`);
      const nat = entry(e.nat);
      if (nat.tag !== 'nat') return fail('structure', `constant ${e.nat} is not a name and type`);
      m = { cls: classAt(e.cls), name: utf8At(nat.name), desc: utf8At(nat.desc), descAt: nat.desc, guarded: undefined, declarer: null };
      members[i] = m;
    }
    return m;
  };

  // ---- descriptors as types ----

  let typeEnd = 0;
  /** The type of the field descriptor at `i` of `d`; `typeEnd` is left after it. */
  const typeAt = (d: string, i: number): number => {
    switch (d.charCodeAt(i)) {
      case 0x42: case 0x43: case 0x49: case 0x53: case 0x5a: // B C I S Z
        typeEnd = i + 1;
        return T_INT;
      case 0x46: // F
        typeEnd = i + 1;
        return T_FLOAT;
      case 0x4a: // J
        typeEnd = i + 1;
        return T_LONG;
      case 0x44: // D
        typeEnd = i + 1;
        return T_DOUBLE;
      case 0x4c: { // L
        const semi = d.indexOf(';', i);
        if (semi <= i + 1 || d.charCodeAt(i + 1) === 0x5b) return fail('structure', 'a descriptor names no class');
        typeEnd = semi + 1;
        return classes.word(d.slice(i + 1, semi));
      }
      case 0x5b: { // [
        let at = i;
        while (d.charCodeAt(at) === 0x5b) at++;
        const end = d.charCodeAt(at) === 0x4c ? d.indexOf(';', at) + 1 : at + 1;
        const name = d.slice(i, end === 0 ? d.length : end);
        if (!validClassName(name)) return fail('structure', 'a descriptor names no array type');
        typeEnd = i + name.length;
        return classes.word(name);
      }
      default:
        return fail('structure', 'a descriptor is malformed');
    }
  };
  /** The type of the field descriptor the constant `at` holds. */
  const fieldTypes: (number | undefined)[] = [];
  const fieldType = (at: number): number => {
    let t = fieldTypes[at];
    if (t === undefined) {
      const d = utf8At(at);
      spent.work += d.length;
      t = typeAt(d, 0);
      if (typeEnd !== d.length) fail('structure', 'a field descriptor is malformed');
      fieldTypes[at] = t;
    }
    return t;
  };
  /** The types of the method descriptor the constant `at` holds; the method's own descriptor is kept under -1. */
  const methodTypesBy: (MethodTypes | undefined)[] = [];
  let ownTypes: MethodTypes | undefined;
  const methodTypes = (at: number): MethodTypes => {
    let t = at < 0 ? ownTypes : methodTypesBy[at];
    if (t === undefined) {
      const d = at < 0 ? input.desc : utf8At(at);
      spent.work += d.length;
      if (d.charCodeAt(0) !== 0x28) fail('structure', 'a method descriptor is malformed');
      const args: number[] = [];
      let i = 1;
      while (i < d.length && d.charCodeAt(i) !== 0x29) {
        args.push(typeAt(d, i));
        i = typeEnd;
      }
      if (i >= d.length) fail('structure', 'a method descriptor is malformed');
      let ret = VOID;
      if (d.charCodeAt(i + 1) !== 0x56 || i + 2 !== d.length) {
        ret = typeAt(d, i + 1);
        if (typeEnd !== d.length) fail('structure', 'a method descriptor is malformed');
      }
      t = { args, ret };
      if (at < 0) ownTypes = t;
      else methodTypesBy[at] = t;
    }
    return t;
  };

  // ---- the frame being carried ----

  const locals = new Int32Array(maxLocals);
  const stack = new Int32Array(maxStack);
  let sp = 0;
  /** 1 once a constructor has called a constructor of its class or superclass; always 1 in any other method. */
  let thisInit = 1;
  /**
   * What a handler's entry has had of the carried frame. `epoch` changes whenever the frame changes as a whole (it is
   * taken from a leader, or a constructor call initialises an object); within one epoch, `stored` lists the locals
   * written, in order, so that an entry merged at one place of the list needs only what was written after it.
   */
  let epoch = 1;
  const stored: number[] = [];
  /** The words of one level of a subroutine list (subroutines.ts). */
  // one mark more than the locals: a constructor's call of another constructor on `this` (THIS_INITIALISED)
  const LW = levelWords(maxLocals + 1);
  const THIS_INITIALISED = maxLocals;
  /** The subroutines the carried frame is inside, outermost first: the carry's own copy, written as locals are touched. */
  let subs: Int32Array = NO_SUBROUTINES;
  /**
   * Marks local `i` as touched in every subroutine the carried frame is inside: read or written (4.10.2.5 counts
   * both). A local marked for the first time is listed in `stored` as a written one is, so that a handler's entry
   * hears of it.
   */
  const touch = (i: number): void => {
    if (subs.length === 0) return;
    spent.work += subs.length / LW;
    if (touchLocal(subs, LW, i)) stored.push(i);
  };

  const push = (w: number): void => {
    if (sp >= maxStack) fail('stack-overflow', `more than max_stack ${maxStack}`);
    stack[sp++] = w;
  };
  const push2 = (w: number, second: number): void => {
    if (sp + 2 > maxStack) fail('stack-overflow', `more than max_stack ${maxStack}`);
    stack[sp++] = w;
    stack[sp++] = second;
  };
  const pushTyped = (t: number): void => {
    if (t === T_LONG) push2(T_LONG, T_LONG2);
    else if (t === T_DOUBLE) push2(T_DOUBLE, T_DOUBLE2);
    else push(t);
  };
  const need = (slots: number): void => {
    if (sp < slots) fail('stack-underflow', `${slots} taken of ${sp}`);
  };
  const pop = (): number => {
    if (sp === 0) fail('stack-underflow', 'the stack is empty');
    return stack[--sp]!;
  };
  const popInt = (): void => {
    if (pop() !== T_INT) fail('wrong-type', 'an int is needed');
  };
  const popFloat = (): void => {
    if (pop() !== T_FLOAT) fail('wrong-type', 'a float is needed');
  };
  const popLong = (): void => {
    need(2);
    if (stack[sp - 1] !== T_LONG2 || stack[sp - 2] !== T_LONG) fail('wrong-type', 'a long is needed');
    sp -= 2;
  };
  const popDouble = (): void => {
    need(2);
    if (stack[sp - 1] !== T_DOUBLE2 || stack[sp - 2] !== T_DOUBLE) fail('wrong-type', 'a double is needed');
    sp -= 2;
  };
  /** Holds `w` to be null or an initialised object. */
  const initialised = (w: number): number => {
    if (w === T_NULL || isClassWord(w)) return w;
    if (w === T_UNINIT_THIS) return fail('constructor', 'this is used before a constructor was called on it');
    if (isUninitWord(w)) return fail('uninitialised', 'an object is used before its constructor was called');
    return fail('wrong-type', 'a reference is needed');
  };
  const popRef = (): number => initialised(pop());
  const popAnyRef = (): void => {
    if (!anyReference(pop())) fail('wrong-type', 'a reference is needed');
  };
  /** Holds the reference `w` to be usable as the type of the class word `to`. */
  const needAssignable = (w: number, to: number, reason: VerifyReason = 'not-assignable'): void => {
    if (w === T_NULL) return;
    const r = assignableWord(w, to, classes);
    if (r === 'unloaded') load();
    if (r === false) fail(reason, `${classes.nameOf(w)} is not a ${classes.nameOf(to)}`);
  };
  const popTyped = (t: number): void => {
    if (t === T_INT) popInt();
    else if (t === T_FLOAT) popFloat();
    else if (t === T_LONG) popLong();
    else if (t === T_DOUBLE) popDouble();
    else needAssignable(popRef(), t);
  };

  const local = (i: number, slots: number): void => {
    if (i + slots > maxLocals) fail('local-range', `local ${i} past max_locals ${maxLocals}`);
  };
  /** A store into local `i` spoils the long or double whose second half it was. */
  const spoilBefore = (i: number): void => {
    if (i > 0) {
      const before = locals[i - 1]!;
      if (before === T_LONG || before === T_DOUBLE) {
        locals[i - 1] = T_TOP;
        stored.push(i - 1);
        touch(i - 1);
      }
    }
  };
  const setLocal = (i: number, w: number): void => {
    local(i, 1);
    spoilBefore(i);
    locals[i] = w;
    stored.push(i);
    touch(i);
  };
  const setLocal2 = (i: number, w: number, second: number): void => {
    local(i, 2);
    spoilBefore(i);
    locals[i] = w;
    locals[i + 1] = second;
    stored.push(i, i + 1);
    touch(i);
    touch(i + 1);
  };
  const loadLocal = (kind: number, i: number): void => {
    const t = LOCAL_KIND[kind]!;
    local(i, t === T_LONG || t === T_DOUBLE ? 2 : 1);
    const w = locals[i]!;
    touch(i);
    if (t === T_INT || t === T_FLOAT) {
      if (w !== t) fail('wrong-type', `local ${i} is not ${t === T_INT ? 'an int' : 'a float'}`);
      push(t);
    } else if (t === T_LONG || t === T_DOUBLE) {
      if (w !== t || locals[i + 1] !== t + 1) fail('wrong-type', `local ${i} is not a whole ${t === T_LONG ? 'long' : 'double'}`);
      touch(i + 1);
      push2(t, t + 1);
    } else {
      if (!anyReference(w)) fail('wrong-type', `local ${i} is not a reference`);
      push(w);
    }
  };
  const storeLocal = (kind: number, i: number): void => {
    const t = LOCAL_KIND[kind]!;
    if (t === T_INT) {
      popInt();
      setLocal(i, T_INT);
    } else if (t === T_FLOAT) {
      popFloat();
      setLocal(i, T_FLOAT);
    } else if (t === T_LONG) {
      popLong();
      setLocal2(i, T_LONG, T_LONG2);
    } else if (t === T_DOUBLE) {
      popDouble();
      setLocal2(i, T_DOUBLE, T_DOUBLE2);
    } else {
      // astore takes a reference of any kind, or a return address (a dead one too: it is stored, and returns nowhere)
      const w = pop();
      if (!anyReference(w) && !isAddressWord(w)) fail('wrong-type', 'a reference is needed');
      setLocal(i, w);
    }
  };
  /** Turns every slot of type `from` into `to`: a constructor call initialises every copy of its object. */
  const replaceAll = (from: number, to: number): void => {
    for (let i = 0; i < maxLocals; i++) if (locals[i] === from) locals[i] = to;
    for (let i = 0; i < sp; i++) if (stack[i] === from) stack[i] = to;
    spent.work += maxLocals + sp;
    epoch++;
    stored.length = 0;
  };
  /** Whether stack slots `i` and `i + 1` are two single values or one long or double: what may be moved as two slots. */
  const whole2 = (i: number): boolean => {
    const a = stack[i]!;
    const b = stack[i + 1]!;
    return (single(a) && single(b)) || (a === T_LONG && b === T_LONG2) || (a === T_DOUBLE && b === T_DOUBLE2);
  };
  const room = (slots: number): void => {
    if (sp + slots > maxStack) fail('stack-overflow', `more than max_stack ${maxStack}`);
  };
  const halves = (): never => fail('wrong-type', 'a stack instruction would split a long or double');

  // ---- the method's own types, and its first frame ----

  const types = methodTypes(-1);
  const returns = returnOpcode(input.desc);
  {
    let at = 0;
    if ((input.access & ACC_STATIC) === 0) {
      local(0, 1);
      if (isConstructor && className !== OBJECT) {
        locals[0] = T_UNINIT_THIS;
        thisInit = 0;
      } else {
        locals[0] = own;
      }
      at = 1;
    }
    for (const t of types.args) {
      const two = t === T_LONG || t === T_DOUBLE;
      local(at, two ? 2 : 1);
      locals[at++] = t;
      if (two) locals[at++] = t + 1;
    }
  }

  // ---- the superclasses of the method's class, for the protected rule ----

  let chain: Map<number, ClassInfo> | null = null;
  /** The proper superclasses of the method's class, by the class word of each one's name. */
  const superclasses = (): Map<number, ClassInfo> => {
    if (chain === null) {
      chain = new Map();
      if (superName !== null) {
        const me = classes.info(own) ?? load();
        for (let c = me.superclass; c !== null; c = c.superclass) {
          // `me` was admitted with its chain: every superclass has a class's name, so no word here is an array type's
          const word = classes.wordOf(c);
          if (classes.refused !== null) load();
          if (!chain.has(word)) chain.set(word, c);
          budget();
        }
      }
    }
    return chain;
  };
  const ownPackage = packageOf(className);
  /**
   * The protected rule (4.10.1.8) for the member `ref` names, used on `target`: when the reference's class is a
   * superclass of the method's class and the member resolves to a protected one declared in another run-time
   * package, `target` must be of the method's class. Every other case is left to the access check at resolution. A
   * package is told by the class's name. Whether the rule applies to a reference is found once and kept with it.
   */
  const protectedRule = (ref: Member, field: boolean, target: number): void => {
    if (ref.guarded === undefined) {
      const cls = ref.cls;
      ref.guarded = false;
      if (cls === own || superName === null) return;
      // a class right under Object has no other superclass to name
      if (above === OBJECT_WORD && cls !== OBJECT_WORD) return;
      ref.guarded = undefined;
      const up = superclasses().get(cls);
      if (up !== undefined) {
        // the name must mean that very superclass to the method's loader
        const named = classes.info(cls) ?? load();
        if (named === up) {
          const declarer = facts.protectedIn(named, ref.name, ref.desc, field);
          if (declarer !== null) {
            // what the facts name as the declaring class is held to a class's shape before its name is read
            if (!classes.admit(declarer, null)) load();
            spent.work += declarer.name.length;
            if (packageOf(declarer.name) !== ownPackage) {
              ref.declarer = declarer;
              ref.guarded = true;
            }
          }
        }
      }
      ref.guarded ??= false;
    }
    if (!ref.guarded || target === T_NULL) return;
    const declarer = ref.declarer!;
    // an array's clone is public, though it is found as Object's protected one: Object is the class the method's
    // loader gives for the name, not any class that has the name
    if (!field && classes.isArray(target) && ref.name === 'clone' && ref.desc === '()Ljava/lang/Object;' && declarer === (classes.info(OBJECT_WORD) ?? load())) return;
    const r = assignableWord(target, own, classes);
    if (r === 'unloaded') load();
    if (r === false) fail('protected', `a protected member of ${declarer.name} is used on ${classes.nameOf(target)}, which is not a ${className}`);
  };

  // ---- the frames kept at leaders ----

  const SP = maxLocals + maxStack;
  const FLAGS = SP + 1;
  const frameWords = SP + 2;
  const frames = new Map<number, Int32Array>();
  /** The subroutine list kept with each frame of `frames`. */
  const lists = new Map<number, Int32Array>();
  /** The words the kept lists took when they were made: counted against FRAME_BUDGET with the frames. */
  let listWords = 0;
  const listMerge: ListMerge = { changed: false, work: 0, inverted: false };
  /**
   * The leaders whose frame changed since they were last followed, one bit a pc, and how many there are. The next
   * one followed is the first at or after the instruction that follows the last one executed, going round to the
   * start of the code: the order a verifier that keeps a "changed" bit on every instruction and looks for the next
   * one set takes (4.10.2.2), and the order that HotSpot's verdict on a jsr of a subroutine still in its list was
   * measured to depend on.
   */
  const changedBits = new Uint32Array((n + 31) >>> 5);
  /** One bit for each word of `changedBits` that is not zero, so that the next marked leader is found in a few steps. */
  const changedWords = new Uint32Array((changedBits.length + 31) >>> 5);
  let pending = 0;
  /** 1 for a leader whose kept frame, list included, changed since a ret there last gave it to its jsrs. */
  const fresh = new Uint8Array(n);
  const mark = (to: number): void => {
    const word = to >>> 5;
    const bit = 1 << (to & 31);
    if ((changedBits[word]! & bit) === 0) {
      changedBits[word]! |= bit;
      changedWords[word >>> 5]! |= 1 << (word & 31);
      pending++;
    }
  };
  /** The lowest set bit of `bits`, which is not zero. */
  const lowest = (bits: number): number => 31 - Math.clz32(bits & -bits);
  /** The first word of `changedBits` at or after `from` that is not zero; -1 when there is none. */
  const nextWord = (from: number): number => {
    if (from >= changedBits.length) return -1;
    let group = from >>> 5;
    let bits = changedWords[group]! & (-1 << (from & 31));
    while (bits === 0) {
      spent.work++;
      if (++group === changedWords.length) return -1;
      bits = changedWords[group]!;
    }
    return (group << 5) + lowest(bits);
  };
  /** The first marked leader at or after `from`, going round to the start of the code; unmarks it. There is one. */
  const take = (from: number): number => {
    spent.work++;
    let word = from >>> 5;
    let bits = changedBits[word]! & (-1 << (from & 31));
    if (bits === 0) {
      word = nextWord(word + 1);
      if (word < 0) word = nextWord(0);
      bits = changedBits[word]!;
    }
    const at = (word << 5) + lowest(bits);
    bits = changedBits[word]! & ~(1 << (at & 31));
    changedBits[word] = bits;
    if (bits === 0) changedWords[word >>> 5]! &= ~(1 << (word & 31));
    pending--;
    return at;
  };

  /** The stack a merge would leave, worked out before any of it is kept. */
  const mergedStack = new Int32Array(maxStack);
  /** Whether a jsr or a ret has made a stack slot unusable anywhere in the method: only then is `sameStack` needed. */
  let unusableOnStack = false;
  /** The stack each instruction inside a block first had, kept for those reached with an unusable slot on it. */
  const stacksAt = new Map<number, Int32Array>();
  /**
   * Whether a stack slot kept as `a` takes `b` without changing: the same type, anything where the slot is
   * unusable, a type whose merge with it is `a`, and whatever is assignable to `a` (an object of any class where
   * `a` is an interface).
   */
  const covers = (a: number, b: number): boolean => {
    if (a === b || a === T_TOP) return true;
    const m = mergeWord(a, b, classes);
    if (classes.needed !== null || classes.refused !== null) load();
    if (m === a) return true;
    if (!isClassWord(a) || !isClassWord(b)) return false;
    const yes = assignableWord(b, a, classes);
    if (yes === 'unloaded') load();
    return yes === true;
  };
  /**
   * Holds an instruction inside a block to the rule a leader's merge has: reached again with an unusable slot on
   * the stack, every slot must be covered by what it first had there. (A block is followed again from its leader
   * whenever the leader's frame moves; without an unusable slot nothing inside it can be refused by this.)
   */
  const sameStack = (at: number): void => {
    spent.work += sp;
    let unusable = false;
    for (let i = 0; i < sp; i++) if (stack[i] === T_TOP) unusable = true;
    if (!unusable) return;
    const first = stacksAt.get(at);
    if (first === undefined) {
      if ((frames.size + 1) * frameWords + listWords + sp > FRAME_BUDGET) throw new Refuse('unsupported', at, 'the method needs more frames than the verifier keeps');
      listWords += sp;
      stacksAt.set(at, stack.slice(0, sp));
      return;
    }
    for (let i = 0; i < sp; i++) {
      if (!covers(first[i]!, stack[i]!)) throw new Refuse('stack-merge', at, `stack slot ${i} changes on a stack with a slot that is unusable`);
    }
  };
  /**
   * Merges a frame into the one kept at leader `to`: the locals `loc`, the stack `stk` of `depth` slots, whether
   * a constructor was called (`flag`) and the subroutine list `list`.
   *
   * Stack slots must have a type in common (4.10.2.2): two classes always have, an int and a reference have not,
   * and that refuses the method. Locals that have none become unusable. A stack with an unusable slot (only a
   * jsr or a ret makes one) stays as it is or refuses: every slot must be covered by the kept one.
   *
   * The lists merge to the subroutines both are inside (subroutines.ts). A subroutine dropped from the kept list
   * is abandoned on some path here: no slot keeps a usable return address of it. So a frame holds a usable return
   * address only of a subroutine its list holds.
   */
  const mergeInto = (to: number, loc: Int32Array, stk: Int32Array, depth: number, flag: number, list: Int32Array): void => {
    spent.work += maxLocals + depth + 1 + list.length;
    // one instruction may merge into many places (a switch's targets, the handlers over it, a ret's every jsr)
    if (spent.work > limit) budget();
    let kept = frames.get(to);
    if (kept === undefined) {
      if (depth > maxStack) throw new Refuse('stack-overflow', to, `more than max_stack ${maxStack}`);
      if ((frames.size + 1) * frameWords + listWords + list.length > FRAME_BUDGET) throw new Refuse('unsupported', to, 'the method needs more frames than the verifier keeps');
      kept = new Int32Array(frameWords);
      for (let i = 0; i < maxLocals; i++) kept[i] = loc[i]!;
      for (let i = 0; i < depth; i++) kept[maxLocals + i] = stk[i]!;
      kept[SP] = depth;
      kept[FLAGS] = flag;
      frames.set(to, kept);
      lists.set(to, list.length === 0 ? NO_SUBROUTINES : list.slice());
      listWords += list.length;
      fresh[to] = 1;
      mark(to);
      return;
    }
    if (kept[SP] !== depth) throw new Refuse('stack-merge', to, `stack depths ${kept[SP]} and ${depth} meet`);
    let changed = false;
    for (let i = 0; i < maxLocals; i++) {
      const a = kept[i]!;
      const b = loc[i]!;
      if (a !== b && a !== T_TOP) {
        const m = mergeWord(a, b, classes);
        if (m !== a) {
          kept[i] = m;
          changed = true;
        }
        // a merge of two classes walks their superclasses: many of them in one frame may pass the budget alone
        if (classes.steps > limit) budget();
      }
    }
    // a stack every slot of which the kept one already covers changes nothing, and an unusable slot (an object not
    // yet initialised, across a jsr or a ret) covers anything; a stack that changes may hold no unusable slot
    let moved = false;
    for (let i = 0; i < depth; i++) {
      const a = kept[maxLocals + i]!;
      const b = stk[i]!;
      let m = a;
      if (a !== b && a !== T_TOP) {
        m = mergeWord(a, b, classes);
        if (classes.needed !== null || classes.refused !== null) load();
        if (m !== a) moved = true;
      }
      mergedStack[i] = m;
    }
    if (moved) {
      let unusable = false;
      for (let i = 0; i < depth; i++) if (mergedStack[i] === T_TOP) unusable = true;
      if (!unusable) {
        for (let i = 0; i < depth; i++) kept[maxLocals + i] = mergedStack[i]!;
        changed = true;
      } else {
        // with an unusable slot the stack may only stay as it is
        spent.work += depth;
        for (let i = 0; i < depth; i++) {
          if (!covers(kept[maxLocals + i]!, stk[i]!)) throw new Refuse('stack-merge', to, `stack slot ${i} has types with nothing in common where paths meet, or changes on a stack with a slot that is unusable`);
        }
      }
    }
    if (classes.needed !== null || classes.refused !== null) load();
    if (kept[FLAGS] === 1 && flag === 0) {
      kept[FLAGS] = 0;
      changed = true;
    }
    const keptList = lists.get(to)!;
    if (keptList.length > 0) {
      const merged = mergeLists(keptList, list, LW, listMerge);
      spent.work += listMerge.work;
      // two subroutines are in one order in every list of a method (each was first entered with or without the other in its list, and lists only shrink)
      if (listMerge.inverted) throw new Refuse('unsupported', to, 'two subroutines are in opposite orders in the lists of two paths');
      if (listMerge.changed) changed = true;
      if (merged !== keptList) {
        lists.set(to, merged);
        // a subroutine was dropped: its return addresses are dead here
        spent.work += maxLocals + depth;
        for (let i = 0, end = maxLocals + depth; i < end; i++) {
          const w = kept[i]!;
          if (isReturnWord(w)) {
            spent.work += merged.length / LW;
            if (subroutineAt(merged, LW, wordPayload(w)) < 0) kept[i] = deadWord(wordPayload(w));
          }
        }
      }
      if (spent.work > limit) budget();
    }
    if (changed) {
      fresh[to] = 1;
      mark(to);
    }
  };
  const branch = (to: number): void => mergeInto(to, locals, stack, sp, thisInit, subs);

  // ---- leaders: branch and switch targets, handlers' entries ----

  const lengthAt = (at: number): number => {
    const op = code[at]!;
    if (op === 0xaa) {
      const p = (at + 4) & ~3;
      return p + 12 + 4 * (s4(p + 8) - s4(p + 4) + 1) - at;
    }
    if (op === 0xab) {
      const p = (at + 4) & ~3;
      return p + 8 + 8 * s4(p + 4) - at;
    }
    if (op === 0xc4) return code[at + 1] === 0x84 ? 6 : 4;
    if (op === 0xcb) return 3;
    return OPCODE_LENGTH[op]!;
  };
  for (let at = 0; at < n; at += lengthAt(at)) {
    const op = code[at]!;
    if (op === 0xa8 || op === 0xc9 || op === 0xa9 || (op === 0xc4 && code[at + 1] === 0xa9)) {
      // 4.9.1: none of the three may appear from version 51, reached or not
      if (input.major >= 51) {
        pc = at;
        fail('jsr-version', 'jsr, jsr_w and ret are not allowed from class file version 51');
      }
      // a jsr, the instruction after it and a ret each keep a frame: a ret merges the two frames into the third
      starts[at]! |= LEADER;
      if ((op === 0xa8 || op === 0xc9) && at + lengthAt(at) < n) starts[at + lengthAt(at)]! |= LEADER;
    }
    if ((op >= 0x99 && op <= 0xa8) || op === 0xc6 || op === 0xc7 || op === 0xcb) starts[at + s2(at + 1)]! |= LEADER;
    else if (op === 0xc8 || op === 0xc9) starts[at + s4(at + 1)]! |= LEADER;
    else if (op === 0xaa || op === 0xab) {
      const p = (at + 4) & ~3;
      starts[at + s4(p)]! |= LEADER;
      if (op === 0xaa) for (let i = 0, k = s4(p + 8) - s4(p + 4) + 1; i < k; i++) starts[at + s4(p + 12 + 4 * i)]! |= LEADER;
      else for (let i = 0, k = s4(p + 4); i < k; i++) starts[at + s4(p + 12 + 8 * i)]! |= LEADER;
    }
  }

  // ---- handlers: each catch type a Throwable, each entry a leader, and the pcs any range covers ----

  const catches = new Int32Array(handlers.length);
  /** The epoch each handler's entry last had the carried frame in, and how much of `stored` it has had since. */
  const mergedEpoch = new Int32Array(handlers.length);
  const mergedStored = new Int32Array(handlers.length);
  const covered = new Uint8Array(n);
  if (handlers.length > 0) {
    const edges = new Int32Array(n + 1);
    for (let i = 0; i < handlers.length; i++) {
      const h = handlers[i]!;
      pc = h.handlerPc;
      let caughtWord = THROWABLE_WORD;
      if (h.catchType !== 0) {
        caughtWord = classAt(h.catchType);
        const r = assignableWord(caughtWord, THROWABLE_WORD, classes);
        if (r === 'unloaded') load();
        if (r === false) fail('handler-type', `the catch type ${classes.nameOf(caughtWord)} is not a Throwable`);
        budget();
      }
      catches[i] = caughtWord;
      starts[h.handlerPc]! |= LEADER;
      edges[h.startPc]!++;
      edges[h.endPc]!--;
    }
    for (let at = 0, depth = 0; at < n; at++) {
      depth += edges[at]!;
      if (depth > 0) covered[at] = 1;
    }
  }
  const caught = new Int32Array(1);
  /** Merges the locals `loc`, with the carried flag and list, into the entry of every handler over the instruction at `at`. */
  const handlersTake = (at: number, loc: Int32Array): void => {
    spent.work += handlers.length;
    for (let i = 0; i < handlers.length; i++) {
      const h = handlers[i]!;
      if (h.startPc > at || at >= h.endPc) continue;
      caught[0] = catches[i]!;
      mergeInto(h.handlerPc, loc, caught, 1, thisInit, subs);
    }
  };
  /**
   * Merges the carried locals into the entry of every handler covering `at` that has not had them yet: the whole
   * frame the first time in an epoch, and after that only the locals stored to since.
   */
  const enterHandlers = (at: number): void => {
    spent.work += handlers.length;
    const end = stored.length;
    for (let i = 0; i < handlers.length; i++) {
      const h = handlers[i]!;
      if (h.startPc > at || at >= h.endPc) continue;
      if (mergedEpoch[i] !== epoch) {
        mergedEpoch[i] = epoch;
        mergedStored[i] = end;
        caught[0] = catches[i]!;
        mergeInto(h.handlerPc, locals, caught, 1, thisInit, subs);
        continue;
      }
      const from = mergedStored[i]!;
      if (from === end) continue;
      mergedStored[i] = end;
      spent.work += end - from;
      if (spent.work > limit) budget();
      // the entry exists, with a stack of one slot and this handler's flag already merged in this epoch
      const kept = frames.get(h.handlerPc)!;
      let changed = false;
      for (let j = from; j < end; j++) {
        const l = stored[j]!;
        const a = kept[l]!;
        const b = locals[l]!;
        if (a !== b && a !== T_TOP) {
          const m = mergeWord(a, b, classes);
          if (m !== a) {
            kept[l] = m;
            changed = true;
          }
        }
      }
      if (classes.needed !== null || classes.refused !== null) load();
      // what was touched since is touched in every subroutine the entry is still inside (each is one of the carried frame's)
      const inside = lists.get(h.handlerPc)!;
      if (inside.length > 0) {
        spent.work += (end - from) * (inside.length / LW);
        for (let j = from; j < end; j++) if (touchLocal(inside, LW, stored[j]!)) changed = true;
      }
      if (changed) {
        fresh[h.handlerPc] = 1;
        mark(h.handlerPc);
      }
    }
  };

  // ---- each instruction: what it takes and what it leaves ----

  /** Checks the instruction at `at` against the carried frame and applies it; the next pc, or -1 when control does not go on to it. */
  const step = (at: number): number => {
    const op = code[at]!;
    if (op >= 0x1a && op <= 0x2d) {
      loadLocal((op - 0x1a) >> 2, (op - 0x1a) & 3);
      return at + 1;
    }
    if (op >= 0x3b && op <= 0x4e) {
      storeLocal((op - 0x3b) >> 2, (op - 0x3b) & 3);
      return at + 1;
    }
    if (op >= 0x15 && op <= 0x19) {
      loadLocal(op - 0x15, code[at + 1]!);
      return at + 2;
    }
    if (op >= 0x36 && op <= 0x3a) {
      storeLocal(op - 0x36, code[at + 1]!);
      return at + 2;
    }
    if (op <= 0x14) {
      if (op === 0x00) return at + 1; // nop
      if (op === 0x01) push(T_NULL);
      else if (op <= 0x08 || op === 0x10 || op === 0x11) push(T_INT);
      else if (op <= 0x0a) push2(T_LONG, T_LONG2);
      else if (op <= 0x0d) push(T_FLOAT);
      else if (op <= 0x0f) push2(T_DOUBLE, T_DOUBLE2);
      else {
        // ldc, ldc_w, ldc2_w
        const e = entry(op === 0x12 ? code[at + 1]! : u2(at + 1));
        switch (e.tag) {
          case 'int': push(T_INT); break;
          case 'float': push(T_FLOAT); break;
          case 'long': push2(T_LONG, T_LONG2); break;
          case 'double': push2(T_DOUBLE, T_DOUBLE2); break;
          case 'string': push(classes.word('java/lang/String')); break;
          case 'class': push(classes.word('java/lang/Class')); break;
          case 'mtype': push(classes.word('java/lang/invoke/MethodType')); break;
          case 'mhandle': push(classes.word('java/lang/invoke/MethodHandle')); break;
          default: fail('structure', 'a constant that cannot be loaded');
        }
      }
      return at + OPCODE_LENGTH[op]!;
    }
    if (op >= 0x2e && op <= 0x35) {
      // array loads
      popInt();
      const array = popRef();
      if (op === 0x32) {
        if (array === T_NULL) push(T_NULL);
        else {
          const component = classes.component(array);
          if (component === 0) fail('not-assignable', `${classes.nameOf(array)} is not an array of references`);
          push(component);
        }
      } else {
        arrayOf(array, op - 0x2e);
        pushTyped(ARRAY_VALUE[op - 0x2e]!);
      }
      return at + 1;
    }
    if (op >= 0x4f && op <= 0x56) {
      // array stores
      if (op === 0x53) {
        popRef();
        popInt();
        const array = popRef();
        if (array !== T_NULL && classes.component(array) === 0) fail('not-assignable', `${classes.nameOf(array)} is not an array of references`);
      } else {
        popTyped(ARRAY_VALUE[op - 0x4f]!);
        popInt();
        arrayOf(popRef(), op - 0x4f);
      }
      return at + 1;
    }
    if (op >= 0x57 && op <= 0x5f) {
      stackInstruction(op);
      return at + 1;
    }
    if (op >= 0x60 && op <= 0x83) {
      if (op <= 0x73) {
        // add, sub, mul, div, rem: two of a type give one
        const t = ARITHMETIC[(op - 0x60) & 3]!;
        popTyped(t);
        popTyped(t);
        pushTyped(t);
      } else if (op <= 0x77) {
        const t = ARITHMETIC[op - 0x74]!;
        popTyped(t);
        pushTyped(t);
      } else if (op <= 0x7d) {
        // shifts: the distance is an int
        const t = ARITHMETIC[(op - 0x78) & 1]!;
        popInt();
        popTyped(t);
        pushTyped(t);
      } else {
        const t = ARITHMETIC[(op - 0x7e) & 1]!;
        popTyped(t);
        popTyped(t);
        pushTyped(t);
      }
      return at + 1;
    }
    if (op === 0x84) {
      const i = code[at + 1]!;
      local(i, 1);
      if (locals[i] !== T_INT) fail('wrong-type', `local ${i} is not an int`);
      touch(i);
      return at + 3;
    }
    if (op >= 0x85 && op <= 0x93) {
      popTyped(CONVERT_FROM[op - 0x85]!);
      pushTyped(CONVERT_TO[op - 0x85]!);
      return at + 1;
    }
    if (op >= 0x94 && op <= 0x98) {
      const t = op === 0x94 ? T_LONG : op <= 0x96 ? T_FLOAT : T_DOUBLE;
      popTyped(t);
      popTyped(t);
      push(T_INT);
      return at + 1;
    }
    if (op >= 0x99 && op <= 0xa6) {
      if (op <= 0x9e) popInt();
      else if (op <= 0xa4) {
        popInt();
        popInt();
      } else {
        popAnyRef();
        popAnyRef();
      }
      branch(at + s2(at + 1));
      return at + 3;
    }
    switch (op) {
      case 0xa7: // goto
        branch(at + s2(at + 1));
        return -1;
      case 0xc8: // goto_w
        branch(at + s4(at + 1));
        return -1;
      case 0xcb: // a goto the class library's loop hooks replaced
        if (hooked?.has(at) !== true) fail('structure', 'an undefined opcode');
        branch(at + s2(at + 1));
        return -1;
      case 0xa8: // jsr
        return jsr(at, at + s2(at + 1));
      case 0xc9: // jsr_w
        return jsr(at, at + s4(at + 1));
      case 0xa9: // ret
        return ret(at, code[at + 1]!);
      case 0xaa: { // tableswitch
        popInt();
        const p = (at + 4) & ~3;
        branch(at + s4(p));
        for (let i = 0, k = s4(p + 8) - s4(p + 4) + 1; i < k; i++) branch(at + s4(p + 12 + 4 * i));
        return -1;
      }
      case 0xab: { // lookupswitch
        popInt();
        const p = (at + 4) & ~3;
        branch(at + s4(p));
        for (let i = 0, k = s4(p + 4); i < k; i++) branch(at + s4(p + 12 + 8 * i));
        return -1;
      }
      case 0xac: case 0xad: case 0xae: case 0xaf: case 0xb0: case 0xb1: { // the returns
        if (op !== returns) fail('return-kind', 'a return of another kind than the method\'s descriptor');
        if (op === 0xb0) needAssignable(popRef(), types.ret, 'return-type');
        else if (op !== 0xb1) popTyped(types.ret);
        if (thisInit === 0) fail('constructor', 'a constructor returns before it called a constructor of its class or superclass');
        return -1;
      }
      case 0xb2: // getstatic
        pushTyped(fieldType(memberAt(u2(at + 1)).descAt));
        return at + 3;
      case 0xb3: // putstatic
        popTyped(fieldType(memberAt(u2(at + 1)).descAt));
        return at + 3;
      case 0xb4: { // getfield
        const ref = memberAt(u2(at + 1));
        const t = fieldType(ref.descAt);
        const target = popRef();
        needAssignable(target, ref.cls);
        protectedRule(ref, true, target);
        pushTyped(t);
        return at + 3;
      }
      case 0xb5: { // putfield
        const ref = memberAt(u2(at + 1));
        popTyped(fieldType(ref.descAt));
        const target = pop();
        if (target === T_UNINIT_THIS) {
          // a constructor may set a field of its own class before it calls another constructor
          if (ref.cls !== own) fail('constructor', 'a field of another class is set on this before a constructor was called on it');
        } else {
          initialised(target);
          needAssignable(target, ref.cls);
          protectedRule(ref, true, target);
        }
        return at + 3;
      }
      case 0xb6: case 0xb7: case 0xb8: case 0xb9: // the invokes
        invoke(op, memberAt(u2(at + 1)));
        return at + (op === 0xb9 ? 5 : 3);
      case 0xba: { // invokedynamic
        const e = entry(u2(at + 1));
        if (e.tag !== 'indy') return fail('structure', 'invokedynamic names no call site');
        const nat = entry(e.nat);
        if (nat.tag !== 'nat') return fail('structure', 'invokedynamic names no name and type');
        const sig = methodTypes(nat.desc);
        spent.work += sig.args.length;
        for (let i = sig.args.length - 1; i >= 0; i--) popTyped(sig.args[i]!);
        if (sig.ret !== VOID) pushTyped(sig.ret);
        return at + 5;
      }
      case 0xbb: { // new
        if (classes.isArray(classAt(u2(at + 1)))) fail('wrong-type', 'new of an array type');
        const made = uninitWord(at);
        spent.work += maxLocals + sp;
        // no slot can hold this type here (see the top of the file); kept so that the proof is not all that stands
        for (let i = 0; i < sp; i++) if (stack[i] === made) fail('uninitialised', 'an object of this new is still on the stack');
        for (let i = 0; i < maxLocals; i++) if (locals[i] === made) setLocal(i, T_TOP);
        push(made);
        return at + 3;
      }
      case 0xbc: // newarray
        popInt();
        push(classes.word(PRIMITIVE_ARRAYS[code[at + 1]! - 4] ?? fail('structure', 'newarray of no primitive type')));
        return at + 2;
      case 0xbd: { // anewarray
        popInt();
        const array = classes.arrayOf(classAt(u2(at + 1)));
        if (classes.dimensions(array) > 255) fail('structure', 'an array type of more than 255 dimensions');
        push(array);
        return at + 3;
      }
      case 0xbe: { // arraylength
        const array = popRef();
        if (array !== T_NULL && !classes.isArray(array)) fail('not-assignable', `${classes.nameOf(array)} is not an array`);
        push(T_INT);
        return at + 1;
      }
      case 0xbf: // athrow
        needAssignable(popRef(), THROWABLE_WORD);
        return -1;
      case 0xc0: // checkcast
        popRef();
        push(classAt(u2(at + 1)));
        return at + 3;
      case 0xc1: // instanceof
        popRef();
        classAt(u2(at + 1));
        push(T_INT);
        return at + 3;
      case 0xc2: case 0xc3: // monitorenter, monitorexit
        popRef();
        return at + 1;
      case 0xc4: { // wide
        const sub = code[at + 1]!;
        const i = u2(at + 2);
        if (sub === 0x84) {
          local(i, 1);
          if (locals[i] !== T_INT) fail('wrong-type', `local ${i} is not an int`);
          touch(i);
          return at + 6;
        }
        if (sub === 0xa9) return ret(at, i);
        if (sub >= 0x15 && sub <= 0x19) loadLocal(sub - 0x15, i);
        else if (sub >= 0x36 && sub <= 0x3a) storeLocal(sub - 0x36, i);
        else fail('structure', 'wide of an instruction it does not widen');
        return at + 4;
      }
      case 0xc5: { // multianewarray
        const array = classAt(u2(at + 1));
        const count = code[at + 3]!;
        if (count === 0 || classes.dimensions(array) < count) fail('wrong-type', `multianewarray of ${count} dimensions of ${classes.nameOf(array)}`);
        spent.work += count;
        for (let i = 0; i < count; i++) popInt();
        push(array);
        return at + 4;
      }
      case 0xc6: case 0xc7: // ifnull, ifnonnull
        popAnyRef();
        branch(at + s2(at + 1));
        return at + 3;
      default:
        return fail('structure', `an undefined opcode 0x${op.toString(16)}`);
    }
  };

  /** Holds the reference `array` to be null or the primitive array type of load or store `kind`. */
  const arrayOf = (array: number, kind: number): void => {
    if (array === T_NULL) return;
    // baload and bastore take a boolean array too
    if (array !== classes.word(ARRAY_OF[kind]!) && !(kind === 5 && array === classes.word('[Z'))) fail('not-assignable', `${classes.nameOf(array)} is not ${ARRAY_OF[kind]}`);
  };

  /** pop (0x57) to swap (0x5f): values are moved whole, whatever they are. */
  const stackInstruction = (op: number): void => {
    switch (op) {
      case 0x57: // pop
        need(1);
        if (!single(stack[sp - 1]!)) halves();
        sp--;
        break;
      case 0x58: // pop2
        need(2);
        if (!whole2(sp - 2)) halves();
        sp -= 2;
        break;
      case 0x59: // dup
        need(1);
        if (!single(stack[sp - 1]!)) halves();
        push(stack[sp - 1]!);
        break;
      case 0x5a: { // dup_x1
        need(2);
        const v1 = stack[sp - 1]!;
        const v2 = stack[sp - 2]!;
        if (!single(v1) || !single(v2)) halves();
        room(1);
        stack[sp - 2] = v1;
        stack[sp - 1] = v2;
        stack[sp++] = v1;
        break;
      }
      case 0x5b: { // dup_x2
        need(3);
        const v1 = stack[sp - 1]!;
        if (!single(v1) || !whole2(sp - 3)) halves();
        room(1);
        stack[sp] = v1;
        stack[sp - 1] = stack[sp - 2]!;
        stack[sp - 2] = stack[sp - 3]!;
        stack[sp - 3] = v1;
        sp++;
        break;
      }
      case 0x5c: // dup2
        need(2);
        if (!whole2(sp - 2)) halves();
        room(2);
        stack[sp] = stack[sp - 2]!;
        stack[sp + 1] = stack[sp - 1]!;
        sp += 2;
        break;
      case 0x5d: { // dup2_x1
        need(3);
        if (!whole2(sp - 2) || !single(stack[sp - 3]!)) halves();
        room(2);
        const v1 = stack[sp - 1]!;
        const v2 = stack[sp - 2]!;
        const v3 = stack[sp - 3]!;
        stack[sp - 3] = v2;
        stack[sp - 2] = v1;
        stack[sp - 1] = v3;
        stack[sp] = v2;
        stack[sp + 1] = v1;
        sp += 2;
        break;
      }
      case 0x5e: { // dup2_x2
        need(4);
        if (!whole2(sp - 2) || !whole2(sp - 4)) halves();
        room(2);
        const v1 = stack[sp - 1]!;
        const v2 = stack[sp - 2]!;
        const v3 = stack[sp - 3]!;
        const v4 = stack[sp - 4]!;
        stack[sp - 4] = v2;
        stack[sp - 3] = v1;
        stack[sp - 2] = v4;
        stack[sp - 1] = v3;
        stack[sp] = v2;
        stack[sp + 1] = v1;
        sp += 2;
        break;
      }
      default: { // swap
        need(2);
        const v1 = stack[sp - 1]!;
        const v2 = stack[sp - 2]!;
        if (!single(v1) || !single(v2)) halves();
        stack[sp - 1] = v2;
        stack[sp - 2] = v1;
      }
    }
  };

  /**
   * What the handlers over a constructor call are given beside the frame before it: the locals with every slot of
   * the object the constructor is called on (`target`) unusable. A constructor that throws leaves an object that
   * is neither initialised nor fit for another constructor call (4.10.1.9); in a constructor, `this` is still
   * not initialised there.
   */
  const thrownFrom = (target: number): void => {
    if (covered[pc] !== 1) return;
    spent.work += maxLocals;
    for (let i = 0; i < maxLocals; i++) contLocals[i] = locals[i] === target ? T_TOP : locals[i]!;
    handlersTake(pc, contLocals);
  };
  /** invokevirtual (0xb6), invokespecial, invokestatic and invokeinterface (0xb9) of the method `ref` names. */
  const invoke = (op: number, ref: Member): void => {
    const sig = methodTypes(ref.descAt);
    const init = ref.name === '<init>';
    // only invokespecial calls a constructor, and nothing calls a class initialiser (4.9.1)
    if (ref.name.charCodeAt(0) === 0x3c && !(op === 0xb7 && init)) fail('constructor', `${ref.name} is called by an instruction that may not`);
    spent.work += sig.args.length;
    for (let i = sig.args.length - 1; i >= 0; i--) popTyped(sig.args[i]!);
    if (op === 0xb6) {
      const target = popRef();
      needAssignable(target, ref.cls);
      protectedRule(ref, false, target);
    } else if (op === 0xb9) {
      // an interface takes any object of a class as its receiver, and not every array (state.ts assignableWord)
      needAssignable(popRef(), ref.cls);
    } else if (op === 0xb7) {
      if (init) {
        if (sig.ret !== VOID) fail('constructor', 'a constructor that returns a value');
        const target = pop();
        if (target === T_UNINIT_THIS) {
          if (ref.cls !== own && ref.cls !== above) fail('constructor', `this is initialised by a constructor of ${classes.nameOf(ref.cls)}`);
          thrownFrom(T_UNINIT_THIS);
          replaceAll(T_UNINIT_THIS, own);
          thisInit = 1;
          spent.work += subs.length / LW;
          touchLocal(subs, LW, THIS_INITIALISED);
        } else if (isUninitWord(target)) {
          const word = classAt(u2(wordPayload(target) + 1));
          if (word !== ref.cls) fail('uninitialised', `a new ${classes.nameOf(word)} is initialised by a constructor of ${classes.nameOf(ref.cls)}`);
          thrownFrom(target);
          replaceAll(target, word);
          protectedRule(ref, false, word);
        } else if (target === T_NULL || isClassWord(target)) {
          fail('uninitialised', 'a constructor is called on an object that is already initialised');
        } else {
          fail('wrong-type', 'a reference is needed');
        }
      } else {
        // a method of the class itself or of a superclass, on an object of the class itself (4.10.1.9)
        needAssignable(popRef(), own);
        needAssignable(own, ref.cls);
      }
    }
    if (sig.ret !== VOID) pushTyped(sig.ret);
  };

  // ---- subroutines: jsr, ret, and what the instruction after a jsr is given ----

  /** For each subroutine (by the pc it starts at), the pc of the one ret that returns from it, plus 1; 0 while none was met. */
  const retOf = new Int32Array(n);
  /** 1 for a jsr followed since the ret of its subroutine last gave the instruction after it a frame. */
  const called = new Uint8Array(n);
  /** For each subroutine, its jsrs with `called` set, each once. */
  const calledOf = new Map<number, number[]>();
  /** 1 for a jsr that was followed at least once, and for each subroutine those jsrs: the ones a ret returns to. */
  const followed = new Uint8Array(n);
  const followedOf = new Map<number, number[]>();
  const contLocals = new Int32Array(maxLocals);
  const contStack = new Int32Array(maxStack);

  /**
   * jsr and jsr_w at `at`, calling the subroutine that starts at `sub`. A jsr with its own subroutine in the list is
   * refused. The subroutine's first instruction takes the frame with the return address pushed and the subroutine
   * added to the list, and in it:
   * - any slot that already held a return address of this subroutine is dead: an earlier activation's address does
   *   not become this one's;
   * - any slot that holds an object made by `new` and not yet initialised is unusable. The subroutine cannot reach
   *   the caller's uninitialised objects at all, so it can neither call a constructor on one nor use one, and the
   *   caller's own types for them hold again after the return.
   * The instruction after the jsr is given its frame by the subroutine's ret, which is followed again for it.
   */
  const jsr = (at: number, sub: number): number => {
    spent.work += subs.length / LW + maxLocals + sp;
    if (subroutineAt(subs, LW, sub) >= 0) return fail('recursive-jsr', `jsr of the subroutine at pc ${sub} from inside it`);
    const address = returnWord(sub);
    for (let i = 0; i < sp; i++) {
      const w = stack[i]!;
      if (w === address) stack[i] = deadWord(sub);
      else if (isUninitWord(w)) {
        stack[i] = T_TOP;
        unusableOnStack = true;
      }
    }
    for (let i = 0; i < maxLocals; i++) {
      const w = locals[i]!;
      if (w === address) locals[i] = deadWord(sub);
      else if (isUninitWord(w)) locals[i] = T_TOP;
    }
    // a handler over the jsr has the frame before it, and this one too: the hidden objects are unusable there
    if (covered[at] === 1) handlersTake(at, locals);
    push(address);
    const entered = enterSubroutine(subs, LW, sub);
    spent.work += entered.length;
    mergeInto(sub, locals, stack, sp, thisInit, entered);
    if (called[at] === 0) {
      called[at] = 1;
      const list = calledOf.get(sub);
      if (list === undefined) calledOf.set(sub, [at]);
      else list.push(at);
    }
    if (followed[at] === 0) {
      followed[at] = 1;
      const list = followedOf.get(sub);
      if (list === undefined) followedOf.set(sub, [at]);
      else list.push(at);
    }
    const back = retOf[sub]!;
    if (back !== 0) mark(back - 1);
    return -1;
  };

  /**
   * ret at `at` through local `i`: the local holds a usable return address of a subroutine of the list, and the
   * instruction after every jsr of that subroutine the flow has followed is a successor (one it has not followed yet
   * marks this ret to be followed again when it is). A subroutine has one ret:
   * a second ret instruction that returns from it is refused. A return is worked out again only for a jsr followed
   * since the last one, unless the frame here changed: then for every jsr of the subroutine.
   */
  const ret = (at: number, i: number): number => {
    local(i, 1);
    const w = locals[i]!;
    if (!isReturnWord(w)) return fail('return-address', `local ${i} holds no return address a ret may go through`);
    const sub = wordPayload(w);
    spent.work += subs.length / LW;
    // a second guard, never met: every usable return address in a frame names a subroutine of that frame's list. A
    // jsr adds its subroutine to the list as it pushes the address; a return by ret, and a merge that drops a
    // subroutine from the list, make that subroutine's addresses dead; a merge of lists in opposite orders is refused;
    // and the list does not change between a frame and the ret. So the test above refuses first
    if (subroutineAt(subs, LW, sub) < 0) return fail('return-address', `local ${i} holds the return address of a subroutine this code is not inside`);
    const had = retOf[sub]!;
    if (had !== 0 && had !== at + 1) return fail('subroutine', `the subroutine at pc ${sub} has more than one ret (pc ${had - 1} and pc ${at})`);
    retOf[sub] = at + 1;
    const all = fresh[at] === 1;
    fresh[at] = 0;
    const waiting = calledOf.get(sub);
    if (all) {
      const sites = followedOf.get(sub);
      if (sites !== undefined) {
        for (const site of sites) {
          spent.work++;
          returnTo(at, site);
        }
      }
    } else if (waiting !== undefined) {
      for (const site of waiting) {
        spent.work++;
        returnTo(at, site);
      }
    }
    if (waiting !== undefined) {
      for (const site of waiting) called[site] = 0;
      waiting.length = 0;
    }
    return -1;
  };

  /**
   * Gives the instruction after the jsr at `site` the frame a return by the ret at `back` leaves, from the two
   * frames kept at those instructions. Nothing is given while the two do not fit (the ret's frame no longer holds
   * an address of the jsr's subroutine, or the jsr's list holds its own subroutine): whichever is wrong is followed
   * again, or the method is refused.
   *
   * The frame: the levels of the jsr's list that the ret's list holds before the subroutine returned from, each
   * with what the subroutine touched added. A local the subroutine did not touch has the type it had at the jsr,
   * since its value is the same; one it touched, and the stack, the type at the ret. A return address stays usable
   * only for a subroutine of the new list: this subroutine's, those of subroutines entered inside it and those of
   * subroutines the list dropped are dead. An object not yet initialised is one only in an untouched local, as the
   * jsr's frame has it: the subroutine could not reach it. One the subroutine made, in a local or on the stack,
   * is unusable, so that every slot of a frame typed by one `new` holds one object. `this` of a constructor is
   * initialised when it is at the ret.
   */
  const returnTo = (back: number, site: number): void => {
    const from = frames.get(back)!;
    const call = frames.get(site)!;
    const wide = code[site] === 0xc9;
    const sub = site + (wide ? s4(site + 1) : s2(site + 1));
    const to = site + (wide ? 5 : 3);
    const fromList = lists.get(back)!;
    const callList = lists.get(site)!;
    const depth = from[SP]!;
    spent.work += maxLocals + depth + fromList.length / LW + callList.length / LW;
    if (spent.work > limit) budget();
    if (from[code[back] === 0xc4 ? u2(back + 2) : code[back + 1]!] !== returnWord(sub)) return;
    const level = subroutineAt(fromList, LW, sub);
    if (level < 0 || subroutineAt(callList, LW, sub) >= 0) return;
    if (to >= n) {
      pc = site;
      fail('structure', 'the code falls off its end');
    }
    const list = leaveByRet(fromList, callList, LW, level, listMerge);
    spent.work += listMerge.work + list.length;
    /** A return address as the instruction after the jsr has it. */
    const address = (w: number): number => {
      spent.work += list.length / LW;
      return subroutineAt(list, LW, wordPayload(w)) >= 0 ? w : deadWord(wordPayload(w));
    };
    const initialised = from[FLAGS] === 1;
    for (let i = 0; i < maxLocals; i++) {
      let w: number;
      if (touched(fromList, LW, level, i)) {
        w = from[i]!;
        if (isReturnWord(w)) w = address(w);
        else if (isUninitWord(w)) w = T_TOP;
      } else {
        w = call[i]!;
        if (w === T_UNINIT_THIS) w = initialised ? own : touched(fromList, LW, level, THIS_INITIALISED) ? T_TOP : w;
        else if (isReturnWord(w)) w = address(w);
      }
      contLocals[i] = w;
    }
    for (let i = 0; i < depth; i++) {
      const w = from[maxLocals + i]!;
      contStack[i] = isReturnWord(w) ? address(w) : isUninitWord(w) ? T_TOP : w;
      if (isUninitWord(w)) unusableOnStack = true;
    }
    mergeInto(to, contLocals, contStack, depth, from[FLAGS]!, list);
  };

  // ---- the flow ----

  pc = 0;
  mergeInto(0, locals, stack, 0, thisInit, subs);
  let cursor = 0;
  while (pending > 0) {
    let at = take(cursor);
    const kept = frames.get(at)!;
    for (let i = 0; i < maxLocals; i++) locals[i] = kept[i]!;
    sp = kept[SP]!;
    for (let i = 0; i < sp; i++) stack[i] = kept[maxLocals + i]!;
    thisInit = kept[FLAGS]!;
    const inside = lists.get(at)!;
    subs = inside.length === 0 ? NO_SUBROUTINES : inside.slice();
    spent.work += maxLocals + sp + inside.length;
    epoch++;
    stored.length = 0;
    for (;;) {
      pc = at;
      spent.work += INSTRUCTION_WORK;
      budget();
      if (covered[at] === 1) enterHandlers(at);
      const next = step(at);
      if (next < 0) {
        cursor = at + lengthAt(at);
        if (cursor >= n) cursor = 0;
        break;
      }
      if (next >= n) fail('structure', 'the code falls off its end');
      if ((starts[next]! & LEADER) !== 0) {
        mergeInto(next, locals, stack, sp, thisInit, subs);
        cursor = next;
        break;
      }
      at = next;
      if (unusableOnStack) sameStack(at);
    }
  }
}
