/*
 * Original code for Seikou: what the BD-J virtual machine's intrinsics (index.ts) share.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JClass, JField, JMethod } from '../../loader';
import { classOf, isObject, monitorOf } from '../../object';
import type { JThread } from '../../threads';
import type { Jvm } from '../../jvm';
import type { JArray, JObject, JValue } from '../../values';

/** An intrinsic's answer when the bytecode must run instead. */
export const DECLINE: unique symbol = Symbol('decline');

/**
 * Runs with the call's arguments still on the caller's operand stack, from `base` (the receiver first for instance
 * methods; a long or double takes two slots). Returns the method's value (undefined for void) or DECLINE, and must not
 * change anything when it declines. It never runs Java code, suspends or throws.
 */
export type IntrinsicFn = (jvm: Jvm, t: JThread, m: JMethod, stack: readonly JValue[], base: number) => JValue | undefined | typeof DECLINE;

/**
 * Runs at a loop's backward `goto` (after one iteration of the bytecode) with the frame's locals, which the operand
 * stack does not hold at that point: does the remaining iterations, leaves the locals as the bytecode would, and
 * returns the pc where the loop exits; or declines, without changing anything, and the goto runs.
 */
export type LoopHookFn = (jvm: Jvm, t: JThread, m: JMethod, locals: JValue[]) => number | typeof DECLINE;

/**
 * A loop hook on the goto at `pc` of a method whose bytecode has the given checksum (codeChecksum). `refs` names, by
 * slot, each local the hook reads as a reference that is not one of the method's parameters, with its descriptor
 * (`[B`, `[C`, `[I`, or `Lname;`): at the hook's pc the class library's code has put a reference of that type there.
 * The C loop's frames do not say which slots hold references, so the driver reads these slots as references (0 as
 * null) and every other local beyond the parameters as an int; and in every mode the hook runs only while each of them
 * is null or a live object of that class (an array of exactly that kind; guardedHook), declining otherwise.
 */
export interface LoopHook {
  readonly pc: number;
  readonly checksum: number;
  readonly fn: LoopHookFn;
  readonly refs?: Readonly<Record<number, string>>;
}

/**
 * `hook` with its function made to decline unless each of its reference locals (`refs`) holds null or a live object
 * of its descriptor's class (for an array descriptor, an array of exactly that class; for `Lname;`, any object):
 * so that what a hook reads through as an array is one, whatever a slot holds. A hook with no `refs` as it is.
 */
export function guardedHook(hook: LoopHook): LoopHook {
  const refs = hook.refs;
  if (refs === undefined) return hook;
  const slots = Object.keys(refs).map(Number);
  const arrays = slots.map((i) => (refs[i]!.startsWith('[') ? refs[i]! : null));
  const fn = hook.fn;
  return {
    ...hook,
    fn: (jvm, t, m, locals) => {
      for (let k = 0; k < slots.length; k++) {
        const v = locals[slots[k]!];
        if (v === null) continue;
        if (!isObject(v)) return DECLINE;
        const want = arrays[k];
        if (want !== null && classOf(v).name !== want) return DECLINE;
      }
      return fn(jvm, t, m, locals);
    },
  };
}

/** The opcode a hooked goto is rewritten to in the interpreter's copy of the code (one the JVM leaves unused). */
export const HOOKED_GOTO = 0xcb;

/** FNV-1a over a method's bytecode: a loop hook reads the frame's locals by slot, so it applies to that code only. */
export function codeChecksum(code: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < code.length; i++) h = Math.imul(h ^ code[i]!, 0x01000193);
  return h >>> 0;
}

/** A rectangle's x, y, width and height, as Rectangle.intersection leaves them. */
export interface Span {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Computations of the class library's code that the engine's intrinsics call but do not carry. */
export interface ClassLibraryHelpers {
  /**
   * clip.intersection(new Rectangle(x, y, w, h)) into `out` for a plain java.awt.Rectangle clip; false (nothing
   * changed) otherwise. Without it, the drawSpanN intrinsics decline.
   */
  rectangleIntersection?: (clip: JObject, x: number, y: number, w: number, h: number, out: Span) => boolean;
  /** By class-library class name: that class's getRGB(int) as a function of the pixel, or null where it could throw. */
  readonly pixelConverters: Map<string, (cm: JObject) => ((pixel: number) => number) | null>;
  /**
   * By class-library class name: for a model of that class whose getRGB(int) is a shift and a mask of 255 per
   * component, the shifts packed as the C module's pixel kernel takes them (red | green << 8 | blue << 16 | alpha << 24,
   * alpha PIXELS_NO_ALPHA without one); null for any other model of the class.
   */
  readonly pixelShifts: Map<string, (cm: JObject) => number | null>;
  /**
   * Packs `count` pixels of a defiltered PNG row in the C module (kernels.ts kernelPngRow: kind PNG_ROW_RGBA,
   * PNG_ROW_RGB or PNG_ROW_BYTES, pixel k from `row[spos + k * step]` to `out[at + k * colInc]`); true when it did,
   * false (nothing written) when C refused. Set by a JVM on the C module; absent otherwise.
   */
  packPngRow?: (kind: number, row: JArray, spos: number, out: JArray, at: number, colInc: number, count: number, transparent: number) => boolean;
}

/** The slot of an instance field found from `cls` as getfield resolves it. */
export function slotOf(cls: JClass, name: string, desc: string): number {
  const f = cls.findField(name, desc);
  if (!f || f.isStatic) throw new Error(`intrinsic: ${cls.name} has no instance field ${name} ${desc}`);
  return f.slot;
}

/**
 * The static field `name` declared by `cls` or an ancestor, as getstatic resolves it. Read it with
 * `getStatic(field.cls, field)`: the class that declares the field holds its value.
 */
export function staticFieldOf(cls: JClass, name: string, desc: string): JField {
  const f = cls.findField(name, desc);
  if (!f || !f.isStatic) throw new Error(`intrinsic: ${cls.name} has no static field ${name} ${desc}`);
  return f;
}

/** Every perClass cache's reset of its one-entry fast path. */
const fastPaths: (() => void)[] = [];

/**
 * Forgets the classes perClass's fast paths hold: a halted JVM is then held by nothing here (these caches are
 * module-wide, so in a test process that runs several JVMs the last class seen would keep its whole JVM alive).
 */
export function dropPerClassFastPaths(): void {
  for (const reset of fastPaths) reset();
}

/** Per-class data an intrinsic computes once (field slots), with a one-entry fast path. */
export function perClass<T>(make: (cls: JClass) => T): (cls: JClass) => T {
  const all = new WeakMap<JClass, T>();
  let lastCls: JClass | null = null;
  let last: T | undefined;
  fastPaths.push(() => {
    lastCls = null;
    last = undefined;
  });
  return (cls) => {
    if (cls === lastCls) return last as T;
    let v = all.get(cls);
    if (v === undefined) {
      v = make(cls);
      all.set(cls, v);
    }
    lastCls = cls;
    last = v;
    return v;
  };
}

/** True when `t` could enter and leave `o`'s monitor at once, with nothing else to see (no owner, no waiting entrants). */
export function monitorFree(t: JThread, o: JObject): boolean {
  const m = monitorOf(o);
  if (m === null) return true;
  const owner = m.ownerToken;
  return owner === t.token || (owner === 0 && m.entrySet.length === 0);
}

/** f2i (JVM §6.5): NaN is 0, out-of-range values saturate. */
export function f2i(v: number): number {
  if (v !== v) return 0;
  if (v >= 2147483647) return 2147483647;
  if (v <= -2147483648) return -2147483648;
  return Math.trunc(v) | 0;
}
