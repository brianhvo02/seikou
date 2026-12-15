/*
 * Original code for Seikou: where a class's or a method's record is in the block, from its id, through the directory
 * of chunks the heap's header points to (layout.h, the "tables" section). The TypeScript side
 * (packages/bdj/src/jvm/native/tables.ts, recordAt) computes the same address the same way.
 *
 * The decisions the records are written for, as tables.ts's recordIsAssignable, recordSelectVirtual and
 * recordSelectInterface make them from the records alone, each only after both ids' records are found and LIVE (a
 * record address of 0, a dead record and an unwritten one answer false or 0 at once: their tables are 0, and reading
 * through them would read the block's header):
 * - Assignability: a primitive class only to itself; to an interface, a search of the sorted interface table (an
 *   interface's depth is 0 and its display holds only itself: test the target's interface flag before the display);
 *   anything to java/lang/Object; an array only to an array, by components (equal ids when either is primitive);
 *   otherwise the display at the target's depth.
 * - invokevirtual: a method with a vtable index takes the receiver's vtable at it; an interface's method (index -1),
 *   the receiver's method table for its interface at its slot, or itself when that holds 0; any other method itself.
 * - invokeinterface: an interface's method takes the receiver's method table for its interface at its slot, which may
 *   hold an abstract method's id or 0 (both AbstractMethodError); a public method of java/lang/Object (no interface
 *   id, slot -1) takes the receiver's vtable at its vtable index.
 * - Method id 0 is no method: a method made while Java runs has no record, and its call goes to TypeScript.
 *
 * What the caller of a selection guarantees: the method id is one resolved against a class the receiver's class is
 * assignable to (a quick form's operand, a receiver from the heap). What the selection guarantees whatever it is
 * given: it never reads outside the receiver's own tables. A vtable index is used only when 0 <= index <
 * CLASS_VTABLE_LENGTH and the vtable's address is not 0; an interface slot only when 0 <= slot <
 * bdj_table_length(method table) and the table's address is not 0; otherwise the answer is 0. A method answered as
 * "itself" is answered only when the method's class (METHOD_CLASS) is the receiver's class, in its display (the
 * receiver not an interface or primitive) or in its interface table, else 0; never through the rule that
 * java/lang/Object takes any class, which would also take another virtual machine's.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_TABLES_H
#define BDJ_TABLES_H

#include "bdj.h"

/*
 * The address of record `id` (of `record_bytes` each) through the directory whose address and capacity are the header
 * words at `directory_word` and `capacity_word`; 0 when the directory has no chunk for it.
 */
static inline uint32_t bdj_record_at(uint32_t directory_word, uint32_t capacity_word, uint32_t record_bytes, uint32_t id) {
  uint32_t directory = bdj_u32(directory_word);
  uint32_t chunk = id >> BDJ_TABLE_CHUNK_SHIFT;
  if (directory == 0 || chunk >= bdj_u32(capacity_word)) return 0;
  uint32_t base = bdj_u32(directory + chunk * 4);
  if (base == 0) return 0;
  return base + (id & BDJ_TABLE_CHUNK_MASK) * record_bytes;
}

/* The address of the class record of class id `id`; 0 when it has no place yet. */
static inline uint32_t bdj_class_at(uint32_t id) {
  return bdj_record_at(BDJ_HEAP_CLASS_DIRECTORY, BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, BDJ_CLASS_RECORD_BYTES, id);
}

/* The address of the method record of method id `id`; 0 when it has no place yet. */
static inline uint32_t bdj_method_at(uint32_t id) {
  return bdj_record_at(BDJ_HEAP_METHOD_DIRECTORY, BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, BDJ_METHOD_RECORD_BYTES, id);
}

/*
 * The words of the table whose payload is at `table` (not 0): every table is a table object, whose header's
 * OBJECT_LENGTH word holds its length in words, TABLE_PAYLOAD bytes before the payload's start.
 */
static inline uint32_t bdj_table_length(uint32_t table) {
  return bdj_u32(table - BDJ_TABLE_PAYLOAD + BDJ_OBJECT_LENGTH);
}

#endif
