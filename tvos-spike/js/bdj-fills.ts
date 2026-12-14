// SPDX-License-Identifier: LGPL-3.0-or-later
// java.util.Arrays.fill in all its forms as one typed-array fill, beside the engine's own for (int[], int): at start-up
// on the television a sixth of Java's bytecodes were the class library's fill loops. A range out of bounds declines,
// so the bytecode throws the exceptions Java's own checks would.
import type { JArray } from '../../packages/bdj/src/jvm/values';
import { DECLINE } from '../../packages/bdj/src/jvm/natives/intrinsics/common';
import type { IntrinsicFn } from '../../packages/bdj/src/jvm/natives/intrinsics/common';

const whole: IntrinsicFn = (_jvm, _t, _m, stack, base) => {
  const a = stack[base] as JArray | null;
  if (a === null) return DECLINE;
  (a.data as any).fill(stack[base + 1]);
  return undefined;
};

const range: IntrinsicFn = (_jvm, _t, _m, stack, base) => {
  const a = stack[base] as JArray | null;
  const from = stack[base + 1] as number, to = stack[base + 2] as number;
  if (a === null || from < 0 || from > to || to > (a.data as ArrayLike<unknown>).length) return DECLINE;
  (a.data as any).fill(stack[base + 3], from, to);
  return undefined;
};

// long and double take two stack slots, and are left to the bytecode
const kinds = ['Z', 'B', 'C', 'S', 'I', 'F', 'Ljava/lang/Object;'];

/** Every Arrays.fill, whole and ranged, for NativeTable.intrinsify. */
export const fillIntrinsics: Readonly<Record<string, IntrinsicFn>> = Object.fromEntries(
  kinds.flatMap((k) => [[`java/util/Arrays.fill([${k}${k})V`, whole], [`java/util/Arrays.fill([${k}II${k})V`, range]]),
);
