/*
 * Original code for Seikou: the fast path of the block's allocator in C, over the allocator's state in the block's
 * header (layout.h), making the same decisions and leaving the same bytes as the TypeScript allocator's fast path
 * (packages/bdj/src/jvm/store.ts, allocateObject, and block.ts) for every case it takes. The cases it leaves to
 * TypeScript (growing the block, the large free list, splitting a span, allocating from the reserve) it refuses with
 * 0 before writing anything.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "bdj.h"

uint32_t bdj_alloc(uint32_t bytes) {
  /* 64-bit arithmetic, so that rounding a size near 4 GiB cannot wrap */
  uint64_t n = bytes <= 8 ? 8 : ((uint64_t)bytes + 7) & ~(uint64_t)7;
  /* the room left before a collection is due may not go below 0 here: only TypeScript opens the reserve */
  int64_t room = (int64_t)bdj_i32(BDJ_HEAP_ROOM) - (int64_t)n;
  if (room < 0) return 0;
  uint32_t at = 0;
  if (n <= BDJ_SIZE_CLASS_MAX_BYTES) {
    uint32_t head = BDJ_HEAP_HEADS + (uint32_t)(n >> 3) * 4;
    at = bdj_u32(head);
    if (at != 0) {
      /* a free span's first word is the next one's offset */
      bdj_set_u32(head, bdj_u32(at));
      for (uint32_t p = at, end = at + (uint32_t)n; p < end; p += 8) bdj_set_i64(p, 0);
    }
  } else if (bdj_u32(BDJ_HEAP_LARGE_HEAD) != 0) {
    /* TypeScript would try the large list first, and might split a span from it */
    return 0;
  }
  if (at == 0) {
    uint32_t top = bdj_u32(BDJ_HEAP_TOP);
    /* past the block's size now: TypeScript grows it */
    if ((uint64_t)top + n > bdj_u32(BDJ_HEAP_SIZE)) return 0;
    /* never handed out before, so still zero */
    at = top;
    bdj_set_u32(BDJ_HEAP_TOP, top + (uint32_t)n);
  }
  uint32_t bits = BDJ_HEAP_HEADER_BYTES + (at >> 6);
  bdj_set_u8(bits, (uint8_t)(bdj_u8(bits) | (1u << ((at >> 3) & 7))));
  bdj_set_i32(BDJ_HEAP_USED, bdj_i32(BDJ_HEAP_USED) + (int32_t)n);
  bdj_set_i32(BDJ_HEAP_ROOM, (int32_t)room);
  bdj_set_i32(BDJ_HEAP_ALLOCATIONS, bdj_i32(BDJ_HEAP_ALLOCATIONS) + 1);
  return at;
}
