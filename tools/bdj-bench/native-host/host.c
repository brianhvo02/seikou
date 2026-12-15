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

_Static_assert(HOST_STATS_COUNT == 4 + 2 * HOST_EXIT_KINDS, "host_stats_read's values");

/* The counters, in clock ticks where they are times. */
static struct {
  uint64_t start;
  uint64_t inside;
  uint64_t runs;
  uint64_t instructions;
  uint64_t exits[HOST_EXIT_KINDS];
  uint64_t outside[HOST_EXIT_KINDS];
} stats;

static int counting;
/* The kind of the last exit while counting, and when it returned; -1 before the first. */
static int last_kind = -1;
static uint64_t last_return;

int32_t host_run(uint32_t thread, int32_t budget) {
  if (!counting) return bdj_run(thread, budget);
  uint64_t t0 = mach_absolute_time();
  if (last_kind >= 0) stats.outside[last_kind] += t0 - last_return;
  int32_t exit = bdj_run(thread, budget);
  uint64_t t1 = mach_absolute_time();
  stats.inside += t1 - t0;
  stats.runs++;
  int kind = (uint32_t)exit < HOST_EXIT_KINDS ? exit : HOST_EXIT_KINDS - 1;
  stats.exits[kind]++;
  /* the budget the loop used, as the driver reckons it: all of it at EXIT_BUDGET, else what the thread record says is left */
  stats.instructions += (uint64_t)(exit == BDJ_EXIT_BUDGET ? budget : budget - bdj_i32(thread + BDJ_THREAD_BUDGET));
  last_kind = kind;
  last_return = t1;
  return exit;
}

void host_stats_start(void) {
  memset(&stats, 0, sizeof stats);
  last_kind = -1;
  counting = 1;
  stats.start = mach_absolute_time();
}

/* Nanoseconds in `ticks` of mach_absolute_time. */
static double ns(uint64_t ticks) {
  static mach_timebase_info_data_t base;
  if (base.denom == 0) mach_timebase_info(&base);
  return (double)ticks * base.numer / base.denom;
}

void host_stats_read(double *out) {
  uint64_t now = mach_absolute_time();
  if (counting && last_kind >= 0) stats.outside[last_kind] += now - last_return;
  counting = 0;
  last_kind = -1;
  out[0] = ns(now - stats.start);
  out[1] = ns(stats.inside);
  out[2] = (double)stats.runs;
  out[3] = (double)stats.instructions;
  for (int i = 0; i < HOST_EXIT_KINDS; i++) {
    out[4 + i] = (double)stats.exits[i];
    out[4 + HOST_EXIT_KINDS + i] = ns(stats.outside[i]);
  }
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
