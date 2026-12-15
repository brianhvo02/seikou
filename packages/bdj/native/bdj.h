/*
 * Original code for Seikou: what the BD-J C module's files share: how they reach the block of memory, and the
 * functions the hosts call.
 *
 * What the module may link. Nothing from Emscripten's libc or from compiler-rt is linked, and nothing may be without
 * being recorded in native/NOTICE under its own licence. memcpy and memset (and the loops the compiler turns into them)
 * lower to WebAssembly's bulk-memory instructions, so they need no library. Floating-point remainder (fmod, for Java's
 * frem and drem) has no instruction: the module has its own original one (fmod.c), not libc's.
 * long double and __int128 are not to be used: on wasm32 they call compiler-rt.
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
 * Little-endian targets only (WebAssembly is; so are the native builds' hosts): a slot keeps an int, a float or a
 * reference in its low 4 bytes, read at the slot's own address, and the block is shared with TypeScript's typed
 * arrays, which use the host's byte order.
 */
_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "the module's code assumes a little-endian target");

/*
 * The block's address. In WebAssembly the block is the module's linear memory from byte 0, so an offset in the block
 * is its address. In a native build the block is wherever the host put it: bdj_attach records its address in
 * bdj_base, the one piece of the module's state that is not in the block, defined once in exports.c and declared here
 * for every file that reads the block.
 */
#ifdef __wasm__
static inline void *bdj_addr(uint32_t at) {
  return (void *)(uintptr_t)at;
}
#else
extern uint8_t *bdj_base;
static inline void *bdj_addr(uint32_t at) {
  return bdj_base + at;
}
#endif

/* Reading and writing the block at offset `at`: every access the C code makes goes through these. */
static inline uint8_t bdj_u8(uint32_t at) { return *(const uint8_t *)bdj_addr(at); }
static inline void bdj_set_u8(uint32_t at, uint8_t v) { *(uint8_t *)bdj_addr(at) = v; }
static inline uint32_t bdj_u32(uint32_t at) { return *(const uint32_t *)bdj_addr(at); }
static inline void bdj_set_u32(uint32_t at, uint32_t v) { *(uint32_t *)bdj_addr(at) = v; }
static inline int32_t bdj_i32(uint32_t at) { return *(const int32_t *)bdj_addr(at); }
static inline void bdj_set_i32(uint32_t at, int32_t v) { *(int32_t *)bdj_addr(at) = v; }
static inline int64_t bdj_i64(uint32_t at) { return *(const int64_t *)bdj_addr(at); }
static inline void bdj_set_i64(uint32_t at, int64_t v) { *(int64_t *)bdj_addr(at) = v; }
static inline float bdj_f32(uint32_t at) { return *(const float *)bdj_addr(at); }
static inline void bdj_set_f32(uint32_t at, float v) { *(float *)bdj_addr(at) = v; }
static inline double bdj_f64(uint32_t at) { return *(const double *)bdj_addr(at); }
static inline void bdj_set_f64(uint32_t at, double v) { *(double *)bdj_addr(at) = v; }

/*
 * Bits as other types, without arithmetic on the value (a NaN's payload is kept): a float's or a double's IEEE bits
 * and back, and an unsigned word as the signed word with the same bits (which C's own conversion leaves to the
 * implementation for a value over the signed maximum).
 */
static inline uint32_t float_bits(float f) {
  uint32_t u;
  __builtin_memcpy(&u, &f, 4);
  return u;
}
static inline float bits_float(uint32_t u) {
  float f;
  __builtin_memcpy(&f, &u, 4);
  return f;
}
static inline uint64_t double_bits(double d) {
  uint64_t u;
  __builtin_memcpy(&u, &d, 8);
  return u;
}
static inline double bits_double(uint64_t u) {
  double d;
  __builtin_memcpy(&d, &u, 8);
  return d;
}
static inline int32_t as_i32(uint32_t u) {
  int32_t v;
  __builtin_memcpy(&v, &u, 4);
  return v;
}
static inline int64_t as_i64(uint64_t u) {
  int64_t v;
  __builtin_memcpy(&v, &u, 8);
  return v;
}

/*
 * Allocates `bytes` (rounded up to 8, at least 8) from the block: a span from the size class's free list (zeroed),
 * or from the never-used end of the block. Returns the offset, or 0 having changed nothing when TypeScript's
 * allocator must do it: the room would go below 0, the block would have to grow, or a span over 256 bytes might come
 * from the large free list. It writes no class id: the caller writes the object's header before anything can run a
 * collection, which would otherwise find a start bit on an object of class 0.
 */
uint32_t bdj_alloc(uint32_t bytes);

/* The layout's identity the module was built from (BDJ_LAYOUT_VERSION), so that a host can refuse another layout's. */
uint32_t bdj_layout_version(void);

/*
 * A check of the build, kept in the module: a value computed through a constant table (static data) and a local
 * array whose address is taken (the stack), so that a test can see both work where the build put them.
 */
uint32_t bdj_selftest(uint32_t x);

/* The address of the class record of class id `id` (tables.h); 0 when it has no place yet. A check of the tables. */
uint32_t bdj_class_record(uint32_t id);

/* The address of the method record of method id `id` (tables.h); 0 when it has no place yet. A check of the tables. */
uint32_t bdj_method_record(uint32_t id);

/*
 * A check of the slot layout (threads.h), for tests only, over thread record `thread` (its values area must hold
 * at + n + 12 slots). With `mode` 0 it first writes, through the slot setters, `n` ints from slot `at` (INT32_MIN,
 * INT32_MAX, then k * 2654435761 truncated to 32 bits for the k-th), then from slot at + n: a long INT64_MIN, a long
 * INT64_MAX, a double -0.0 and a double NaN with bits 0x7ff80000deadbeef (each in the first of two slots), a float NaN
 * with bits 0x7fa00001, a float -0.0, the reference `ref` and null. With any `mode` it then reads them all back
 * through the slot getters, and the high words of the 4-byte kinds' slots, and returns how many differ; with `mode`
 * other than 0 (values TypeScript wrote) the two NaNs need only be NaNs, since a JavaScript number need not keep a
 * NaN's payload.
 */
uint32_t bdj_slot_check(uint32_t thread, uint32_t at, uint32_t n, uint32_t ref, uint32_t mode);

/*
 * Runs the Java thread whose record is at `thread` (threads.h) from its top frame's pc for at most `budget`
 * instructions, and answers why it stopped: an EXIT_ value, also stored in the record with its two details, after the
 * top frame's pc and sp and the budget left are stored (loop.c).
 */
int32_t bdj_run(uint32_t thread, int32_t budget);

/*
 * The remainder of x / y with the quotient truncated to an integer, exactly, as Java's drem and frem and C's fmod
 * define it (fmod.c): the module's own, since no library is linked.
 */
double bdj_fmod(double x, double y);
float bdj_fmodf(float x, float y);

#ifndef __wasm__
/*
 * A native build: the block is at `base` from now on. Returns 0; or, for a base that is not 8-aligned (every 8-byte
 * value in the block is read in place, aligned), non-zero with nothing changed.
 */
int bdj_attach(uint8_t *base);
#endif

#endif
