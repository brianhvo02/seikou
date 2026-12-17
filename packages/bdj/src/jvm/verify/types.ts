/*
 * Original code for Seikou: what the bytecode verifier is asked and what it answers. Written from the Java Virtual
 * Machine Specification, Java SE 8 edition (4.10.2, verification by type inference), only; no other virtual machine's
 * source was read, copied or paraphrased.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { CodeInput } from '../native/code-check';

/**
 * Why the verifier refused a method. The set is fixed and compared exactly:
 * - `structure`: the instructions or their targets are malformed (the structural check's text is the detail), or a
 *   constant an instruction names is;
 * - `stack-underflow`, `stack-overflow`: the operand stack would go below empty or past max_stack;
 * - `stack-merge`: two paths meet with operand stacks of different depths;
 * - `local-range`: a local variable past max_locals;
 * - `wrong-type`: a slot is not the kind of value the instruction needs (an int where a reference is used, half a
 *   long, an unusable value);
 * - `not-assignable`: a reference is not of the class the instruction needs;
 * - `uninitialised`: an object used before its `<init>`, or initialised twice;
 * - `constructor`: a constructor returns or uses `this` before it called a constructor of its class or superclass,
 *   or a constructor or class initialiser is called by an instruction that may not;
 * - `return-kind`: a return instruction of another kind than the method's descriptor returns by;
 * - `return-type`: the returned reference is not of the descriptor's return class;
 * - `handler-type`: a catch type that is no `Throwable`;
 * - `protected`: a protected member of a superclass in another package used on an object that is not of the current
 *   class (4.10.1.8);
 * - `stack-merge` also: two paths meet with a stack slot whose types have nothing in common (return addresses of
 *   two subroutines are such);
 * - `return-address`: a ret through a local that holds no return address of a subroutine the code is still inside;
 * - `recursive-jsr`: a jsr of a subroutine from inside it;
 * - `subroutine`: a subroutine with more than one ret instruction;
 * - `jsr-version`: jsr, jsr_w or ret in a class file of version 51 or later;
 * - `unsupported`: the method needs more work or more frames than the verifier spends on one.
 */
export type VerifyReason =
  | 'structure' | 'stack-underflow' | 'stack-overflow' | 'stack-merge' | 'local-range' | 'wrong-type' | 'not-assignable'
  | 'uninitialised' | 'constructor' | 'return-kind' | 'return-type' | 'handler-type' | 'protected' | 'return-address'
  | 'recursive-jsr' | 'subroutine' | 'jsr-version' | 'unsupported';

/**
 * The verifier's answer for one method: accepted, with the ret targets bitmap the structural check made (null when
 * the method has no jsr); refused, with the reason, the pc of the instruction (or of the merge or handler entry) that
 * broke the rule and a sentence of detail; or `load`: the class named must be loaded before a verdict can be reached,
 * and the method is to be verified again from its start once it is.
 */
export type VerifyVerdict =
  | { readonly ok: true; readonly retTargets: Uint32Array | null }
  | {
      readonly ok: false;
      readonly reason: VerifyReason;
      readonly pc: number;
      readonly detail: string;
      /** Set on a `structure` refusal for a rule of the Code attribute's format, which HotSpot reports as ClassFormatError. */
      readonly format?: boolean;
    }
  | { readonly ok: 'load'; readonly className: string };

/**
 * What the verifier knows of a loaded class. There is one object per class: the verifier compares classes by
 * identity, never by name, since a name means different classes to different loaders. A ClassInfo's fields never
 * change once it was answered: the verifier checks a class's shape once and walks its superclasses many times.
 */
export interface ClassInfo {
  /**
   * The internal name (`java/lang/String`). Facts may hold an array class under its descriptor (`[I`), but the
   * verifier never asks for one, and never takes one as a class or as a superclass.
   */
  readonly name: string;
  /** Whether it is an interface. An interface's superclass is `java/lang/Object`; an opaque class is never one. */
  readonly isInterface: boolean;
  /**
   * The superclass; null for `java/lang/Object` and for an opaque class, and for nothing else. A superclass is
   * never an array type, an interface or an opaque class: the chain is one of classes with classes' names, and
   * ends at Object.
   */
  readonly superclass: ClassInfo | null;
  /** An array class's component when that is a class or an array; null otherwise, so null for every class and interface. */
  readonly component: ClassInfo | null;
  /**
   * A class that cannot be loaded and is known never to be, so that it has no instances: a value of its type is
   * treated as null is (assignable to every reference type, merging with another class to that class), and only
   * null or a value of an opaque class is assignable to it. Only facts made from jars (`jarFacts`) answer one, for
   * code verified where no loader runs; the facts of a running machine never do: there a class that does not load
   * is `unloaded`, and nothing is assumed about it. An opaque class is no interface, has no superclass and is
   * not Object.
   */
  readonly opaque: boolean;
}

/**
 * The facts about classes a verification asks for, as the method's own class loader would answer them.
 *
 * The verifier does not take the shape of an answer on trust. Every class answered, by `lookup` or by
 * `protectedIn`, is held with its chain of superclasses to what ClassInfo says of a name and a superclass, and
 * `lookup`'s to the name asked; a method whose verification meets an answer that breaks it is refused as
 * `structure`. Facts made from a running machine must therefore never give a class whose superclass is an array
 * type (a class file whose super_class names one must not link) or an interface.
 *
 * Answers are stable: a ClassInfo's fields never change once it was answered, and a name is answered with the
 * same class every time within one verification. The verifier does not lean on it for an accept (a chain that
 * changed after it was checked is refused where a merge meets it, and no walk is longer than the classes
 * answered), but facts that break it get refusals that mean nothing.
 */
export interface ClassFacts {
  /**
   * The class a name means to the method's loader (an internal name; the verifier takes array types apart itself and
   * asks only for classes and interfaces), or `unloaded` when it must be loaded first. The class answered has the
   * name asked. Never loads.
   */
  lookup(name: string): ClassInfo | 'unloaded';
  /**
   * Resolves the field (`field`) or method `name` with descriptor `desc` from `owner` as the specification does
   * (5.4.3.2, 5.4.3.3) and answers the class that declares it when the member is protected; null when it is not
   * protected or is not found.
   */
  protectedIn(owner: ClassInfo, name: string, desc: string, field: boolean): ClassInfo | null;
}

/** A method as the verifier reads it: what the structural check reads, and what types need beyond it. */
export interface VerifyInput extends CodeInput {
  /** The internal name of the method's class. */
  readonly className: string;
  /** The internal name of that class's superclass; null for `java/lang/Object`. */
  readonly superName: string | null;
  readonly methodName: string;
  /** The method's access_flags (ACC_STATIC decides whether local 0 is `this`). */
  readonly access: number;
  /** The class file's major version. */
  readonly major: number;
}
