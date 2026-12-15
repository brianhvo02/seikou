/*
 * Original code for Seikou: where a class's or a method's record is in the block, from its id, through the directory
 * of chunks the heap's header points to (layout.h, the "tables" section). The TypeScript side
 * (packages/bdj/src/jvm/native/tables.ts, recordAt) computes the same address the same way.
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

#endif
