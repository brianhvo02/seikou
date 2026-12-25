/*
 * Original code for Seikou: the BD-J C module as one translation unit: the functions it exports to its host, and the
 * files that define them, included here so that the compiler sees them whole (draw.c last: its float pragma holds to
 * the end of the unit). zlib (zlib/) is the one part compiled apart, as its own translation units; this file and
 * zlib's are compiled with Z_SOLO and NO_GZIP.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "bdj.h"

/* The exports, by name; in a native build these are plain external functions. */
#ifdef __wasm__
#define BDJ_EXPORT(name) __attribute__((export_name(name)))
#else
#define BDJ_EXPORT(name)
#endif

BDJ_EXPORT("bdj_alloc") uint32_t bdj_alloc(uint32_t bytes);
BDJ_EXPORT("bdj_layout_version") uint32_t bdj_layout_version(void);
BDJ_EXPORT("bdj_selftest") uint32_t bdj_selftest(uint32_t x);
BDJ_EXPORT("bdj_assignable") uint32_t bdj_assignable(uint32_t from, uint32_t to);
BDJ_EXPORT("bdj_select") uint32_t bdj_select(uint32_t receiver, uint32_t method, uint32_t interface);
BDJ_EXPORT("bdj_class_record") uint32_t bdj_class_record(uint32_t id);
BDJ_EXPORT("bdj_method_record") uint32_t bdj_method_record(uint32_t id);
BDJ_EXPORT("bdj_slot_check") uint32_t bdj_slot_check(uint32_t thread, uint32_t at, uint32_t n, uint32_t ref, uint32_t mode);
BDJ_EXPORT("bdj_run") int32_t bdj_run(uint32_t thread, int32_t budget);
BDJ_EXPORT("bdj_native_done") uint32_t bdj_native_done(uint32_t thread, uint32_t slots, uint32_t lo, uint32_t hi);
BDJ_EXPORT("bdj_c_call_count") uint32_t bdj_c_call_count(uint32_t which, uint32_t answer);
BDJ_EXPORT("bdj_fmod") double bdj_fmod(double x, double y);
BDJ_EXPORT("bdj_fmodf") float bdj_fmodf(float x, float y);
BDJ_EXPORT("bdj_collect") uint32_t bdj_collect(uint32_t roots_at, uint32_t exact_count, uint32_t maybe_count);
BDJ_EXPORT("bdj_crc32") int32_t bdj_crc32(uint32_t crc, uint32_t arr, int32_t off, int32_t len);
BDJ_EXPORT("bdj_adler32") int32_t bdj_adler32(uint32_t adler, uint32_t arr, int32_t off, int32_t len);
BDJ_EXPORT("bdj_fnv64") int32_t bdj_fnv64(uint32_t arr, int32_t off, int32_t len);
BDJ_EXPORT("bdj_inflate_open") int32_t bdj_inflate_open(uint32_t handle, uint32_t window, uint32_t nowrap);
BDJ_EXPORT("bdj_inflate") int32_t bdj_inflate(uint32_t handle, uint32_t in, int32_t in_off, int32_t in_len, uint32_t out, int32_t out_off, int32_t out_len);
BDJ_EXPORT("bdj_inflate_reset") int32_t bdj_inflate_reset(uint32_t handle);
BDJ_EXPORT("bdj_inflate_adler") int32_t bdj_inflate_adler(uint32_t handle);
BDJ_EXPORT("bdj_inflate_close") int32_t bdj_inflate_close(uint32_t handle);
BDJ_EXPORT("bdj_blend") int32_t bdj_blend(uint32_t dst, int32_t dst_at, int32_t dst_step, uint32_t src, int32_t src_at, int32_t src_step,
                                          int32_t width, int32_t height, uint32_t op, uint32_t extra_alpha_bits, int32_t xor_value);
BDJ_EXPORT("bdj_fill") int32_t bdj_fill(uint32_t dst, int32_t at, int32_t length, uint32_t op, int32_t colour);
BDJ_EXPORT("bdj_pixels_direct") int32_t bdj_pixels_direct(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t shifts, uint32_t flags);
BDJ_EXPORT("bdj_pixels_indexed") int32_t bdj_pixels_indexed(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t table, int32_t mask,
                                                            uint32_t flags);
BDJ_EXPORT("bdj_png_row") int32_t bdj_png_row(uint32_t kind, uint32_t row, int32_t spos, uint32_t out, int32_t at, int32_t col_inc, int32_t count, int32_t transparent);
BDJ_EXPORT("bdj_plane_copy") int32_t bdj_plane_copy(uint32_t *plane, int32_t plane_width, int32_t plane_height, uint32_t src, int32_t stride, int32_t x0, int32_t y0,
                                                    int32_t x1, int32_t y1);

#include "alloc.c"
#include "collect.c"
#include "tables.h"
#include "threads.h"
#include "fmod.c"
#include "loop.c"
#include "arrays.h"
#include "streams.c"
#include "pixels.c"
#include "plane.c"
/* calls.c uses loop.c's C call helpers and arrays.h */
#include "calls.c"
/* draw.c uses helpers loop.c defines (C_ARG, C_PARAM, c_done, object_class, int_field_ok, monitor_free, java_d2i):
   it must stay included after loop.c */
#include "draw.c"
/* consumer.c uses calls.c's helpers (call_exact, direct_shifts) and loop.c's (C_PARAM, int_field_ok) */
#include "consumer.c"
/* runs.c uses loop.c's C_PARAM and arrays.h */
#include "runs.c"

uint32_t bdj_class_record(uint32_t id) {
  return bdj_class_at(id);
}

uint32_t bdj_method_record(uint32_t id) {
  return bdj_method_at(id);
}

uint32_t bdj_assignable(uint32_t from, uint32_t to) {
  return bdj_is_assignable(from, to) ? 1u : 0u;
}

uint32_t bdj_select(uint32_t receiver, uint32_t method, uint32_t interface) {
  return interface != 0 ? bdj_select_interface(receiver, method) : bdj_select_virtual(receiver, method);
}

/* The int bdj_slot_check puts at the k-th of its int slots. */
static inline int32_t slot_check_int(uint32_t k) {
  return k == 0 ? INT32_MIN : k == 1 ? INT32_MAX : (int32_t)(k * 2654435761u);
}

/* The slots bdj_slot_check uses after its ints, by kind and value. */
#define CHECK_DOUBLE_NAN 0x7ff80000deadbeefull
#define CHECK_FLOAT_NAN 0x7fa00001u

uint32_t bdj_slot_check(uint32_t thread, uint32_t at, uint32_t n, uint32_t ref, uint32_t mode) {
  uint32_t k = at + n;
  if (mode == 0) {
    for (uint32_t i = 0; i < n; i++) bdj_slot_set_int(thread, at + i, slot_check_int(i));
    bdj_slot_set_long(thread, k, INT64_MIN);
    bdj_slot_set_long(thread, k + 2, INT64_MAX);
    bdj_slot_set_double(thread, k + 4, bits_double(0x8000000000000000ull));
    bdj_slot_set_double(thread, k + 6, bits_double(CHECK_DOUBLE_NAN));
    bdj_slot_set_float(thread, k + 8, bits_float(CHECK_FLOAT_NAN));
    bdj_slot_set_float(thread, k + 9, bits_float(0x80000000u));
    bdj_slot_set_ref(thread, k + 10, ref);
    bdj_slot_set_ref(thread, k + 11, 0);
  }
  uint32_t wrong = 0;
  for (uint32_t i = 0; i < n; i++) {
    if (bdj_slot_int(thread, at + i) != slot_check_int(i)) wrong++;
    if (bdj_u32(bdj_slot_at(thread, at + i) + BDJ_SLOT_HIGH) != 0) wrong++;
  }
  if (bdj_slot_long(thread, k) != INT64_MIN) wrong++;
  if (bdj_slot_long(thread, k + 2) != INT64_MAX) wrong++;
  if (double_bits(bdj_slot_double(thread, k + 4)) != 0x8000000000000000ull) wrong++;
  double d = bdj_slot_double(thread, k + 6);
  /* written by TypeScript the NaN went through a JavaScript number, which need not keep its payload */
  if (mode == 0 ? double_bits(d) != CHECK_DOUBLE_NAN : d == d) wrong++;
  float f = bdj_slot_float(thread, k + 8);
  if (mode == 0 ? float_bits(f) != CHECK_FLOAT_NAN : f == f) wrong++;
  if (float_bits(bdj_slot_float(thread, k + 9)) != 0x80000000u) wrong++;
  if (bdj_slot_ref(thread, k + 10) != ref || bdj_slot_ref(thread, k + 11) != 0) wrong++;
  for (uint32_t i = 8; i < 12; i++) {
    if (bdj_u32(bdj_slot_at(thread, k + i) + BDJ_SLOT_HIGH) != 0) wrong++;
  }
  return wrong;
}

uint32_t bdj_layout_version(void) {
  return BDJ_LAYOUT_VERSION;
}

#ifndef __wasm__
/* The block's address in a native build (bdj.h). */
uint8_t *bdj_base;
#ifdef BDJ_TRACE_ADDR
/* The largest offset bdj_addr has been given (the native check's tracing build only). */
uint32_t bdj_trace_max;
#endif

int bdj_attach(uint8_t *base) {
  if (((uintptr_t)base & 7) != 0) return 1;
  bdj_base = base;
  return 0;
}
#endif

/* Twelve arbitrary words: the self-test's static data. */
static const uint32_t SELFTEST_TABLE[12] = {
  0x9e3779b9u, 0x7f4a7c15u, 0xf39cc060u, 0x5ced1b6fu, 0x1b873593u, 0xcc9e2d51u,
  0x85ebca6bu, 0xc2b2ae35u, 0x27d4eb2fu, 0x165667b1u, 0xd3a2646cu, 0xfd7046c5u,
};

uint32_t bdj_selftest(uint32_t x) {
  /* volatile, so the array cannot be kept in registers: it is in memory, on the stack, and read back from there */
  volatile uint32_t words[8];
  for (uint32_t i = 0; i < 8; i++) words[i] = SELFTEST_TABLE[(x + i) % 12] ^ i;
  uint32_t h = 0;
  for (uint32_t i = 0; i < 8; i++) h = (h ^ words[i]) * 0x01000193u;
  return h;
}
