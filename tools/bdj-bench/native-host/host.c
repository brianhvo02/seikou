/*
 * Original code for Seikou: counters around the BD-J C module's loop for the benchmark's native host (host.h says what
 * each one is). The clock is mach_absolute_time, which reads a register without a system call.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include <mach/mach_time.h>
#include <string.h>
#include "host.h"

_Static_assert(HOST_STATS_COUNT == 4 + HOST_EXIT_KINDS + HOST_TIME_KINDS, "host_stats_read's values");
_Static_assert(HOST_MARK_BETWEEN >= HOST_EXIT_KINDS && HOST_MARK_IDLE < HOST_TIME_KINDS, "the marks follow the exits");

/* The counters, in clock ticks where they are times. */
static struct {
  uint64_t start;
  uint64_t inside;
  uint64_t runs;
  uint64_t instructions;
  uint64_t exits[HOST_EXIT_KINDS];
  uint64_t outside[HOST_TIME_KINDS];
} stats;

/* Exits by kind and key (host_keys_read), an open-addressed table; a full table counts no new keys. */
enum { KEY_SLOTS = 1 << 16 };
static struct {
  uint64_t key; /* kind << 32 | key, plus one: 0 is an empty slot */
  uint64_t exits;
  uint64_t ticks;
} keys[KEY_SLOTS];
static int32_t key_count;

static int counting;
/* The kind time is charged to now, and since when; -1 before the first. */
static int last_kind = -1;
static uint64_t last_return;
/* The slot of the last exit's key, -1 for none. */
static int32_t last_slot = -1;
/* The slot of the last exit's running method (a CALL, RESOLVE or INIT_CLASS exit's, under HOST_KEY_FROM), -1 for none. */
static int32_t last_from = -1;

/* The slot for `kind` and `key`, made when new; -1 when the table is full. */
static int32_t slot_of(uint32_t kind, uint32_t key) {
  uint64_t k = ((uint64_t)kind << 32 | key) + 1;
  uint32_t h = (uint32_t)((k * 0x9e3779b97f4a7c15ull) >> 48) & (KEY_SLOTS - 1);
  for (int32_t n = 0; n < KEY_SLOTS; n++, h = (h + 1) & (KEY_SLOTS - 1)) {
    if (keys[h].key == k) return (int32_t)h;
    if (keys[h].key == 0) {
      if (key_count >= KEY_SLOTS / 2) return -1;
      keys[h].key = k;
      key_count++;
      return (int32_t)h;
    }
  }
  return -1;
}

/* What exit `exit` of `thread` was about (host.h host_keys_read). */
static uint32_t key_of(uint32_t thread, int32_t exit) {
  if (exit == BDJ_EXIT_CALL) {
    uint32_t selected = bdj_u32(thread + BDJ_THREAD_EXIT_A);
    return selected != 0 ? selected : (bdj_u32(thread + BDJ_THREAD_EXIT_B) | HOST_KEY_UNSELECTED);
  }
  if (exit == BDJ_EXIT_RESOLVE || exit == BDJ_EXIT_INIT_CLASS) return bdj_u32(thread + BDJ_THREAD_EXIT_A);
  uint32_t depth = bdj_u32(thread + BDJ_THREAD_DEPTH);
  if (depth == 0) return 0;
  return bdj_u32(bdj_u32(thread + BDJ_THREAD_FRAMES) + (depth - 1) * BDJ_FRAME_RECORD_BYTES + BDJ_FRAME_METHOD);
}

/* The method running when `thread` left the loop, 0 with no frame. */
static uint32_t running_method(uint32_t thread) {
  uint32_t depth = bdj_u32(thread + BDJ_THREAD_DEPTH);
  if (depth == 0) return 0;
  return bdj_u32(bdj_u32(thread + BDJ_THREAD_FRAMES) + (depth - 1) * BDJ_FRAME_RECORD_BYTES + BDJ_FRAME_METHOD);
}

/* Charges the time since the last return or mark to what it belongs to, up to `now`. */
static void charge(uint64_t now) {
  if (last_kind < 0) return;
  stats.outside[last_kind] += now - last_return;
  if (last_kind < HOST_EXIT_KINDS && last_slot >= 0) keys[last_slot].ticks += now - last_return;
  if (last_kind < HOST_EXIT_KINDS && last_from >= 0) keys[last_from].ticks += now - last_return;
}

int32_t host_run(uint32_t thread, int32_t budget) {
  if (!counting) return bdj_run(thread, budget);
  uint64_t t0 = mach_absolute_time();
  charge(t0);
  int32_t exit = bdj_run(thread, budget);
  uint64_t t1 = mach_absolute_time();
  stats.inside += t1 - t0;
  stats.runs++;
  int kind = (uint32_t)exit < HOST_EXIT_KINDS ? exit : HOST_EXIT_KINDS - 1;
  stats.exits[kind]++;
  /* the budget the loop used, as the driver reckons it: all of it at EXIT_BUDGET, else what the thread record says is left */
  stats.instructions += (uint64_t)(exit == BDJ_EXIT_BUDGET ? budget : budget - bdj_i32(thread + BDJ_THREAD_BUDGET));
  last_slot = slot_of((uint32_t)kind, key_of(thread, exit));
  if (last_slot >= 0) keys[last_slot].exits++;
  last_from = exit == BDJ_EXIT_CALL || exit == BDJ_EXIT_RESOLVE || exit == BDJ_EXIT_INIT_CLASS ? slot_of((uint32_t)kind + HOST_KEY_FROM, running_method(thread)) : -1;
  if (last_from >= 0) keys[last_from].exits++;
  last_kind = kind;
  last_return = t1;
  return exit;
}

int32_t host_mark(int32_t kind) {
  if (!counting) return -1;
  uint64_t now = mach_absolute_time();
  charge(now);
  int32_t was = last_kind;
  last_kind = kind >= 0 && kind < HOST_TIME_KINDS ? kind : -1;
  last_return = now;
  return was;
}

void host_stats_start(void) {
  memset(&stats, 0, sizeof stats);
  memset(keys, 0, sizeof keys);
  key_count = 0;
  last_from = -1;
  last_kind = -1;
  last_slot = -1;
  counting = 1;
  stats.start = mach_absolute_time();
}

/* Nanoseconds in `ticks` of mach_absolute_time. */
static double ns(uint64_t ticks) {
  static mach_timebase_info_data_t base;
  if (base.denom == 0) mach_timebase_info(&base);
  return (double)ticks * base.numer / base.denom;
}

void host_stats_peek(double *out) {
  uint64_t now = mach_absolute_time();
  if (counting) {
    charge(now);
    last_return = now;
  }
  out[0] = ns(now - stats.start);
  out[1] = ns(stats.inside);
  out[2] = (double)stats.runs;
  out[3] = (double)stats.instructions;
  for (int i = 0; i < HOST_EXIT_KINDS; i++) out[4 + i] = (double)stats.exits[i];
  for (int i = 0; i < HOST_TIME_KINDS; i++) out[4 + HOST_EXIT_KINDS + i] = ns(stats.outside[i]);
}

void host_stats_read(double *out) {
  host_stats_peek(out);
  counting = 0;
  last_kind = -1;
  last_slot = -1;
}

int32_t host_keys_read(double *out, int32_t max) {
  int32_t n = 0;
  for (int32_t i = 0; i < KEY_SLOTS; i++) {
    if (keys[i].key == 0) continue;
    if (n < max) {
      uint64_t k = keys[i].key - 1;
      out[4 * n] = (double)(k >> 32);
      out[4 * n + 1] = (double)(uint32_t)k;
      out[4 * n + 2] = (double)keys[i].exits;
      out[4 * n + 3] = ns(keys[i].ticks);
    }
    n++;
  }
  return n;
}

double host_timer_cost_ns(void) {
  enum { N = 1000000 };
  volatile uint64_t sink = 0;
  uint64_t t0 = mach_absolute_time();
  for (int i = 0; i < N; i++) sink += mach_absolute_time();
  uint64_t t1 = mach_absolute_time();
  (void)sink;
  return ns(t1 - t0) / N;
}

double host_now_ms(void) {
  return ns(mach_absolute_time()) / 1e6;
}
