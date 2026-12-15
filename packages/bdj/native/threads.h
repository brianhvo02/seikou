/*
 * Original code for Seikou: a Java thread's record, its frame records and the slots of its values area in the block
 * (layout.h, the "thread record", "frame record" and "values" sections), read and written as the TypeScript side
 * (packages/bdj/src/jvm/native/threads-native.ts) reads and writes them.
 *
 * A thread is named by its record's address, which never moves. Its two areas may be replaced by larger ones between
 * runs (TypeScript copies them and writes the new addresses into the record), so code over the block reads an area's
 * address from the record afresh after every return to TypeScript, never across one.
 *
 * Slots, little-endian, SLOT_BYTES each: an int-like value, a float (its IEEE bits) or a reference (an object's
 * offset, null 0) in the low 4 bytes, the high 4 bytes written 0; a long or a double in all 8 bytes of its first slot,
 * its second slot unused. A float or a double moves through these accessors as loads and stores only, which keep a
 * NaN's payload.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_THREADS_H
#define BDJ_THREADS_H

#include "bdj.h"

/* The thread record's words, by the record's address `t`. */
static inline uint32_t bdj_thread_flags(uint32_t t) { return bdj_u32(t + BDJ_THREAD_FLAGS); }
static inline uint32_t bdj_thread_values(uint32_t t) { return bdj_u32(t + BDJ_THREAD_VALUES); }
static inline uint32_t bdj_thread_values_limit(uint32_t t) { return bdj_u32(t + BDJ_THREAD_VALUES_LIMIT); }
static inline uint32_t bdj_thread_frames(uint32_t t) { return bdj_u32(t + BDJ_THREAD_FRAMES); }
static inline uint32_t bdj_thread_frames_capacity(uint32_t t) { return bdj_u32(t + BDJ_THREAD_FRAMES_CAPACITY); }
static inline uint32_t bdj_thread_depth(uint32_t t) { return bdj_u32(t + BDJ_THREAD_DEPTH); }
static inline void bdj_thread_set_depth(uint32_t t, uint32_t v) { bdj_set_u32(t + BDJ_THREAD_DEPTH, v); }
static inline uint32_t bdj_thread_pc(uint32_t t) { return bdj_u32(t + BDJ_THREAD_PC); }
static inline void bdj_thread_set_pc(uint32_t t, uint32_t v) { bdj_set_u32(t + BDJ_THREAD_PC, v); }
static inline uint32_t bdj_thread_sp(uint32_t t) { return bdj_u32(t + BDJ_THREAD_SP); }
static inline void bdj_thread_set_sp(uint32_t t, uint32_t v) { bdj_set_u32(t + BDJ_THREAD_SP, v); }
static inline uint32_t bdj_thread_base(uint32_t t) { return bdj_u32(t + BDJ_THREAD_BASE); }
static inline void bdj_thread_set_base(uint32_t t, uint32_t v) { bdj_set_u32(t + BDJ_THREAD_BASE, v); }

/* Records an exit: its kind (an EXIT_ value) and its two details. */
static inline void bdj_thread_exit(uint32_t t, uint32_t kind, uint32_t a, uint32_t b) {
  bdj_set_u32(t + BDJ_THREAD_EXIT_KIND, kind);
  bdj_set_u32(t + BDJ_THREAD_EXIT_A, a);
  bdj_set_u32(t + BDJ_THREAD_EXIT_B, b);
}

/* The address of frame record `i` (0 is the outermost) of thread `t`. */
static inline uint32_t bdj_frame_at(uint32_t t, uint32_t i) { return bdj_thread_frames(t) + i * BDJ_FRAME_RECORD_BYTES; }

/* A frame record's words, by the record's address `f`. */
static inline uint32_t bdj_frame_method(uint32_t f) { return bdj_u32(f + BDJ_FRAME_METHOD); }
static inline uint32_t bdj_frame_base(uint32_t f) { return bdj_u32(f + BDJ_FRAME_BASE); }
static inline uint32_t bdj_frame_sp(uint32_t f) { return bdj_u32(f + BDJ_FRAME_SP); }
static inline void bdj_frame_set_sp(uint32_t f, uint32_t v) { bdj_set_u32(f + BDJ_FRAME_SP, v); }
static inline uint32_t bdj_frame_pc(uint32_t f) { return bdj_u32(f + BDJ_FRAME_PC); }
static inline void bdj_frame_set_pc(uint32_t f, uint32_t v) { bdj_set_u32(f + BDJ_FRAME_PC, v); }
static inline uint32_t bdj_frame_next_pc(uint32_t f) { return bdj_u32(f + BDJ_FRAME_NEXT_PC); }
static inline void bdj_frame_set_next_pc(uint32_t f, uint32_t v) { bdj_set_u32(f + BDJ_FRAME_NEXT_PC, v); }
static inline uint32_t bdj_frame_end(uint32_t f) { return bdj_u32(f + BDJ_FRAME_END); }
static inline uint32_t bdj_frame_flags(uint32_t f) { return bdj_u32(f + BDJ_FRAME_FLAGS); }

/* The address of slot `i` of thread `t`'s values area. */
static inline uint32_t bdj_slot_at(uint32_t t, uint32_t i) { return bdj_thread_values(t) + i * BDJ_SLOT_BYTES; }

/* A slot's value by kind, at slot index `i` of thread `t`; a setter of a 4-byte kind writes the high word 0. */
static inline int32_t bdj_slot_int(uint32_t t, uint32_t i) { return bdj_i32(bdj_slot_at(t, i)); }
static inline void bdj_slot_set_int(uint32_t t, uint32_t i, int32_t v) {
  uint32_t at = bdj_slot_at(t, i);
  bdj_set_i32(at, v);
  bdj_set_u32(at + BDJ_SLOT_HIGH, 0);
}
static inline float bdj_slot_float(uint32_t t, uint32_t i) { return bdj_f32(bdj_slot_at(t, i)); }
static inline void bdj_slot_set_float(uint32_t t, uint32_t i, float v) {
  uint32_t at = bdj_slot_at(t, i);
  bdj_set_f32(at, v);
  bdj_set_u32(at + BDJ_SLOT_HIGH, 0);
}
static inline uint32_t bdj_slot_ref(uint32_t t, uint32_t i) { return bdj_u32(bdj_slot_at(t, i)); }
static inline void bdj_slot_set_ref(uint32_t t, uint32_t i, uint32_t v) {
  uint32_t at = bdj_slot_at(t, i);
  bdj_set_u32(at, v);
  bdj_set_u32(at + BDJ_SLOT_HIGH, 0);
}
static inline int64_t bdj_slot_long(uint32_t t, uint32_t i) { return bdj_i64(bdj_slot_at(t, i)); }
static inline void bdj_slot_set_long(uint32_t t, uint32_t i, int64_t v) { bdj_set_i64(bdj_slot_at(t, i), v); }
static inline double bdj_slot_double(uint32_t t, uint32_t i) { return bdj_f64(bdj_slot_at(t, i)); }
static inline void bdj_slot_set_double(uint32_t t, uint32_t i, double v) { bdj_set_f64(bdj_slot_at(t, i), v); }

#endif
