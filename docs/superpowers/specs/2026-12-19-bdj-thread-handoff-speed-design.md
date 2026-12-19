# BD-J: a cheaper hand-off between threads where there is no JIT

Status: built (2026-12-19). The hand-off cost a tenth less, not half: see Measured.

## Why

Where JavaScript has no JIT (the Apple TV app, Lockdown Mode), a BD-J menu change spends a large share of its Java
time handing work from one green thread to another. Measured on the Mac host with JavaScriptCore's JIT off and the C
loop (`ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B`, 2026-12-19): the change after `ok`
runs 775 ms of Java, and over start-up and that change:

- `Object.notifyAll` is called 19,338 times; 11,563 wake a waiter, 7,800 find none;
- `Object.wait` is called 11,599 times, and 11,559 of those waits end by a notify;
- 11,577 of 11,661 monitor releases TypeScript carries out hand the monitor to a woken waiter;
- a thread finds a monitor held by another only 20 times.

So the cost is not contention but a producer and a consumer passing actions through a queue, about 4,000 times in that
one change. Each pass is a `notifyAll` (about 10 µs), a release that hands the monitor on from a synchronized return
(about 20 µs), the woken thread's resumption (16 to 23 µs) and its next `wait` (about 10 µs plus the native call's
own crossing): roughly 200 ms of the 775 on the Mac, about 0.4 s on the TV. (Per-call times from a function-level
probe on a loaded machine, so read as proportions.)

The work in each step is a few operations. The time goes to bookkeeping the no-JIT interpreter runs slowly: five maps
keyed by thread (`pending`, `conts`, `timers`, `waiting`, `reacquiring`) touched on each wake; a new closure
(`() => undefined`) per wake and a new `Suspend` per wait; `waitSet.filter` and `slice` on each notify; and the owner
test by `m.owner`, which finds the thread from its token through a weak reference.

## Approaches

1. **Trim the TypeScript hand-off** (chosen). Same scheduler, same decisions, less work per step. Low risk; the gain is
   bounded by how much of each step is bookkeeping.
2. **The hand-off and the thread switch in C.** The largest gain, but the run queue, wait sets, wake-ups and timers
   would be split between C and TypeScript, and the scheduler is the part of the JVM where a mistake is hardest to see.
   Kept for later, judged by what approach 1 leaves.
3. **Only the fast paths that change no thread's state in C** (`notifyAll` with no waiter, a first lock). About
   45 to 60 ms of the 775: too small alone, and it does not touch the hand-off.

## Goals

- The hand-off's TypeScript steps cost about half what they do now, measured by a benchmark of the cycle alone and on
  BDJ_DISC_B's change.
- **No change in what runs when.** Every scheduling decision (which thread runs next, when a slice ends, who gets a
  monitor, which waiter a `notify` wakes, when a timed wait or a sleep ends) is the same as today, in the same order.

## Not in this stage

- Anything in C, and any change to `layout.json` or `bdj.wasm`.
- The ordinary native call path (`nativeAtMarker` and the calls around it, about 10 µs a native call on the same
  probe). It is the same kind of cost and the likely next stage, measured on its own.
- The TypeScript interpreter's own scheduling paths, except where they share the code changed here.

What would make this a failure even if it is faster: any change to the order threads run in or to who holds a monitor;
a thread lost or woken twice; a root the collector no longer sees (an object waited on, a continuation's values).

## Design

1. **A benchmark of the cycle first**, before any change: a producer and a consumer passing a counter through a
   synchronized one-slot queue with `wait` and `notifyAll`, built with `assembleClass` as `interp-bench.ts`'s call
   benchmark builds its class, run on the TypeScript interpreter and on the C loop. It reports microseconds per
   pass, in the JSC shell and in the native host, JIT off. This is the yardstick for each step below.
2. **A trace of scheduling decisions, committed before any change**: a test that runs fixed programs (the
   producer and consumer; `notify` against `notifyAll`; a timed wait that times out; an interrupt during a wait;
   threads waiting for a class's initialisation; a contended monitor; `sleep`, `yield`, `park` and `unpark`) on both
   interpreters and records each slice's thread, each monitor's owner after each exit, and each wake-up's cause. Its
   expected output is taken from today's scheduler. The trimmed scheduler must give the same trace.
3. **The trims**, each measured on the benchmark and kept only if it helps:
   - the per-thread maps become fields on `JThread` (the pending result, the continuation, the timer's cancel, the
     wait record, the reacquire record), cleared where the maps' entries are deleted today;
   - one shared constant for the "returns nothing" result in place of a closure per wake, and one shared
     `Suspend(BLOCKED)` where a blocked result carries no continuation (if `Suspend` is mutable, a frozen instance
     only where nothing writes to it);
   - `notify` and `notifyAll` walk the wait set without copying it, with the same order and the same skipping of
     class-initialisation waiters;
   - the owner tests compare tokens (`ownerToken`) and never find the thread itself;
   - whatever else the benchmark shows, under the same rule.
4. **Measured at the end**: Java's time on BDJ_DISC_A's start-up and BDJ_DISC_B's change, three runs each side,
   alternating, with the machine's load under 2, as the C calls stage measured. The Apple TV is measured later with
   the owner and does not hold the work back.

## Proof

- The trace test (step 2), on both interpreters.
- The BD-J suites in all four modes (plain, `BDJ_NATIVE=1`, `BDJ_VERIFY=count`, `BDJ_GC_STRESS=1`), the threads
  tests, the `Threads` and `Concurrent` conformance programs, and both local discs' replays against their goldens.
- The library check on the C loop (`--native`): every disc's own result unchanged.

## Left to the builder

The benchmark's exact program and pass count; the field names on `JThread`; the order of the trims; which further
trims the benchmark suggests, under the rule above.

## Measured

On a Mac with the JIT off, the 1-minute load between 1.8 and 3.3 (another machine's virtual machine ran throughout).

The hand-off benchmark (`interp-bench.ts handoff`, 2,000 passes of one item between a producer and a consumer, two
hand-offs a pass), µs a pass, the median of three runs, after each trim the benchmark kept:

| | TypeScript interpreter | C loop | C loop, timed waits |
|---|---|---|---|
| Before | 14.56 | 12.30 | 13.09 |
| Waiting, timer, wake-up and continuation on the thread, not in maps | 14.12 | 12.03 | 12.81 |
| Waiters woken without copying the wait set | 13.79 | 11.62 | 12.58 |
| Owner compared by token | 13.56 | 11.41 | 12.18 |
| The run queue's mark on the thread; no copy of an empty yield list | 13.36 | 11.12 | 12.03 |
| No closure made for a wake-up | 13.19 | 10.83 | 11.66 |
| In all | −9% | −12% | −11% |

One trim made no difference and was dropped: one shared blocked `Suspend` and one shared empty wake-up result, in
place of new ones each time.

The local discs on the C loop, main's scheduler and this one taken in turn, three rounds, Java time in milliseconds
(medians, the range in brackets):

| | Main | This stage |
|---|---|---|
| BDJ_DISC_B's start-up | 1,468 (1,362–1,471) | 1,357 (1,355–1,390) |
| BDJ_DISC_B's change after `ok` | 823 (681–834) | 789 (782–799) |
| BDJ_DISC_A's start-up | 1,739 (1,700–1,753) | 1,753 (1,696–1,762) |

Each disc drew the same planes on both. The disc figures move about as much from round to round as between the two
schedulers: disc B gains perhaps 30 to 100 ms, disc A nothing that shows.

The goal of half was not reached. The steps this stage could change were a smaller share of the hand-off than the
function timings suggested: what is left of the 5 to 7 µs a hand-off costs is mostly the interpreter's or the C
loop's own exits and the native call that each `wait` and `notifyAll` is (about 2.5 µs to leave and re-enter the C
loop alone), which this stage left alone. A further gain needs that path, or the hand-off in the C loop.

