/*
 * Original code for Seikou: what the BD-J C module's files share: how they reach the block of memory, and the
 * functions the hosts call.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_H
#define BDJ_H

#include <stdint.h>

#include "layout.h"

/*
 * The block's address. In WebAssembly the block is the module's linear memory from byte 0, so an offset in the block
 * is its address; a native host that links the C files defines BDJ_BASE as the block's address instead.
 */
#ifndef BDJ_BASE
#define BDJ_BASE ((uintptr_t)0)
#endif

/* The 32-bit word, the unsigned 32-bit word, the byte and the 64-bit word at offset `at` of the block. */
#define BDJ_I32(at) (*(int32_t *)(BDJ_BASE + (uint32_t)(at)))
#define BDJ_U32(at) (*(uint32_t *)(BDJ_BASE + (uint32_t)(at)))
#define BDJ_U8(at) (*(uint8_t *)(BDJ_BASE + (uint32_t)(at)))
#define BDJ_U64(at) (*(uint64_t *)(BDJ_BASE + (uint32_t)(at)))

/*
 * Allocates `bytes` (rounded up to 8, at least 8) from the block: a span from the size class's free list (zeroed),
 * or from the never-used end of the block. Returns the offset, or 0 having changed nothing when TypeScript's
 * allocator must do it: the room would go below 0, the block would have to grow, or a span over 256 bytes might come
 * from the large free list. It writes no class id: the caller writes the object's header before anything can run a
 * collection, which would otherwise find a start bit on an object of class 0.
 */
uint32_t bdj_alloc(uint32_t bytes);

/* The layout version the module was built from (BDJ_LAYOUT_VERSION), so that a host can refuse another layout's. */
uint32_t bdj_layout_version(void);

#endif
