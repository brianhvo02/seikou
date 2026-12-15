// SPDX-License-Identifier: LGPL-3.0-or-later
// java.util.Arrays.fill in all its forms as one typed-array fill, beside the engine's own for (int[], int): at start-up
// on the television a sixth of Java's bytecodes were the class library's fill loops. A range out of bounds declines,
// so the bytecode throws the exceptions Java's own checks would.
import type { JArray, JValue, Ref } from '../../packages/bdj/src/jvm/values';
import { arrayLength, classOf, elements, isRefArray, setRefAt } from '../../packages/bdj/src/jvm/object';
import { DECLINE } from '../../packages/bdj/src/jvm/natives/intrinsics/common';
import type { IntrinsicFn } from '../../packages/bdj/src/jvm/natives/intrinsics/common';

/**
 * Fills a[from, to) with `v`: a primitive array through its view (taken here, nothing allocates after it), an array
 * of references element by element. A reference array whose component is not Object declines for a non-null value,
 * so the bytecode makes the store check Java's aastore does.
 */
function fill(a: JArray, from: number, to: number, v: JValue): boolean {
  if (isRefArray(a)) {
    if (v !== null && classOf(a).componentType!.name !== 'java/lang/Object') return false;
    for (let i = from; i < to; i++) setRefAt(a, i, v as Ref | null);
    return true;
  }
  (elements(a) as Int32Array).fill(v as number, from, to);
  return true;
}

const whole: IntrinsicFn = (_jvm, _t, _m, stack, base) => {
  const a = stack[base] as JArray | null;
  if (a === null) return DECLINE;
  return fill(a, 0, arrayLength(a), stack[base + 1]!) ? undefined : DECLINE;
};

const range: IntrinsicFn = (_jvm, _t, _m, stack, base) => {
  const a = stack[base] as JArray | null;
  const from = stack[base + 1] as number, to = stack[base + 2] as number;
  if (a === null || from < 0 || from > to || to > arrayLength(a)) return DECLINE;
  return fill(a, from, to, stack[base + 3]!) ? undefined : DECLINE;
};

// long and double take two stack slots, and are left to the bytecode
const kinds = ['Z', 'B', 'C', 'S', 'I', 'F', 'Ljava/lang/Object;'];

/** Every Arrays.fill, whole and ranged, for NativeTable.intrinsify. */
export const fillIntrinsics: Readonly<Record<string, IntrinsicFn>> = Object.fromEntries(
  kinds.flatMap((k) => [[`java/util/Arrays.fill([${k}${k})V`, whole], [`java/util/Arrays.fill([${k}II${k})V`, range]]),
);
