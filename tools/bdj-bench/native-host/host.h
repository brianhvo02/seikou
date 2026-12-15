/*
 * Original code for Seikou: what the benchmark's native host (main.swift) sees of C: the BD-J C module's exports
 * (packages/bdj/native/bdj.h, compiled natively) and host.c's counters around its loop.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_NATIVE_HOST_H
#define BDJ_NATIVE_HOST_H

#include <stdint.h>
#include "bdj.h"

/*
 * bdj_run, with counters while they are on (host_stats_start): the calls, the exits by kind, the Java instructions the
 * loop counted (the budget it used), the time inside bdj_run, and the time from each return to the next call charged
 * to the kind of the exit that returned (the JavaScript work that exit caused, the crossings included).
 */
int32_t host_run(uint32_t thread, int32_t budget);

/* Zeroes the counters and turns them on. */
void host_stats_start(void);

/* The exit kinds counted apart (EXIT_ values 0 to 15; any larger value counts as 15). */
#define HOST_EXIT_KINDS 16
/* The number of values host_stats_read writes: 4 + 2 * HOST_EXIT_KINDS. */
#define HOST_STATS_COUNT 36

/*
 * Turns the counters off, the time since the last return charged to its exit, and writes HOST_STATS_COUNT values to
 * `out`: the wall time since host_stats_start in nanoseconds, the time inside bdj_run in nanoseconds, the calls of
 * bdj_run, the instructions, then the exits of each kind, then the nanoseconds charged to each kind.
 */
void host_stats_read(double *out);

/* What one reading of the clock the counters use (mach_absolute_time) costs, in nanoseconds, measured now. */
double host_timer_cost_ns(void);

/* The clock the counters use, in milliseconds from an arbitrary start (JavaScript's `now`). */
double host_now_ms(void);

#endif
