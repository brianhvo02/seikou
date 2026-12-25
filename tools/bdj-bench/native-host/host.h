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
/*
 * Kinds of time that are not an exit's, charged through host_mark: after HOST_MARK_BETWEEN (the time outside Java's
 * slices: the player, the event loop), HOST_MARK_SLICE (a slice's start, up to its first call of bdj_run; the whole
 * slice in the TypeScript interpreter, which never calls it), HOST_MARK_COLLECT (a collection) and HOST_MARK_IDLE (the
 * host asleep, waiting for a timer).
 */
#define HOST_MARK_BETWEEN 16
#define HOST_MARK_SLICE 17
#define HOST_MARK_COLLECT 18
#define HOST_MARK_IDLE 19
/* Every kind time is charged to: the exits, then the marks. */
#define HOST_TIME_KINDS 20
/* The number of values host_stats_read writes: 4 + HOST_EXIT_KINDS + HOST_TIME_KINDS. */
#define HOST_STATS_COUNT 40

/*
 * Turns the counters off, the time since the last return charged to its exit, and writes HOST_STATS_COUNT values to
 * `out`: the wall time since host_stats_start in nanoseconds, the time inside bdj_run in nanoseconds, the calls of
 * bdj_run, the instructions, then the exits of each kind, then the nanoseconds charged to each exit kind and each mark.
 */
void host_stats_read(double *out);

/* As host_stats_read, but the counters stay on: what they hold now. */
void host_stats_peek(double *out);

/*
 * From now, the time until the next exit or mark is charged to `kind` (a HOST_MARK_ value, or an exit kind to go back
 * to); answers the kind charged until now, -1 for none. Does nothing while the counters are off but answer -1.
 */
int32_t host_mark(int32_t kind);

/*
 * Exits counted by what they were about, while the counters are on: for EXIT_CALL the method selected (or, when the
 * loop selected none, the method resolved with HOST_KEY_UNSELECTED added), for EXIT_RESOLVE the opcode (or
 * RESOLVE_CATCH), for EXIT_INIT_CLASS the class id, for every other kind the method of the top frame (0 with none).
 * Writes up to `max` entries of four values to `out` (the kind, the key, the exits, the nanoseconds of JavaScript
 * charged to them) and answers how many there are, which may be more than it wrote.
 */
int32_t host_keys_read(double *out, int32_t max);

/*
 * Added to the kind of a second entry counted for each EXIT_CALL, EXIT_RESOLVE and EXIT_INIT_CLASS: its key is the
 * method that was running when the loop left (0 with no frame), so the exits can be told apart by whose code asked.
 */
#define HOST_KEY_FROM 32u

/* Added to an EXIT_CALL's key when the loop selected no method. */
#define HOST_KEY_UNSELECTED 0x80000000u

/* What one reading of the clock the counters use (mach_absolute_time) costs, in nanoseconds, measured now. */
double host_timer_cost_ns(void);

/* The clock the counters use, in milliseconds from an arbitrary start (JavaScript's `now`). */
double host_now_ms(void);

#endif
