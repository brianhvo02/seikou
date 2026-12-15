/*
 * java.util.ArrayList.get(int): a list read is three calls in the bytecode (get, rangeCheck, elementData), and a
 * disc's menu code reads lists constantly.
 *
 * Derived from OpenJDK 8 (the class library in packages/bdj-classlib/rt-bdj.jar, whose source is named in
 * packages/bdj-classlib/NOTICE); see NOTICE in this directory.
 * Copyright (c) 1997, 2013, Oracle and/or its affiliates. All rights reserved.
 * Modified for bluray-web (2026).
 *
 * This code is free software; you can redistribute it and/or modify it under the terms of the GNU General Public
 * License version 2 only, as published by the Free Software Foundation, with the Classpath Exception (see LICENSE and
 * ASSEMBLY_EXCEPTION in packages/bdj-classlib/).
 *
 * SPDX-License-Identifier: GPL-2.0-only WITH Classpath-exception-2.0
 */

import type { JObject } from '@seikou/bdj/jvm/values';
import { arrayLength, getInt, getRef, refAt } from '@seikou/bdj/jvm/object';
import { DECLINE, perClass, slotOf } from '@seikou/bdj/jvm/natives/intrinsics/common';
import type { IntrinsicFn } from '@seikou/bdj/jvm/natives/intrinsics/common';

const slots = perClass((cls) => ({ size: slotOf(cls, 'size', 'I'), elementData: slotOf(cls, 'elementData', '[Ljava/lang/Object;') }));

/** ArrayList.get(int) for an index the list holds; declines where the bytecode throws (out of range, no array). */
const get: IntrinsicFn = (_jvm, _t, m, stack, base) => {
  const s = slots(m.cls);
  const list = stack[base] as JObject;
  const index = stack[base + 1] as number;
  const arr = getRef(list, s.elementData);
  if (arr === null || index < 0 || index >= getInt(list, s.size) || index >= arrayLength(arr)) return DECLINE;
  return refAt(arr, index);
};

/** The intrinsics in this file by native-table key, for NativeTable.intrinsify. */
export const arrayListIntrinsics: Readonly<Record<string, IntrinsicFn>> = {
  'java/util/ArrayList.get(I)Ljava/lang/Object;': get,
};
