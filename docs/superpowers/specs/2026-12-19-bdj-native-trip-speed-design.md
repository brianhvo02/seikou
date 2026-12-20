# BD-J: a cheaper trip out of the C loop for a native call, where there is no JIT

Status: built and measured (2026-12-19). A native call's trip is about 4% shorter, from one trim; the discs show no
change. The goal (40 to 50 ms off a menu change) is not reached: the value handed on the loop's next run was built,
measured as no gain on the discs, and taken out. See Measured.

## Why

Where JavaScript has no JIT (the Apple TV app, Lockdown Mode), the C loop runs Java's bytecode, and leaves it for
JavaScript at every call of a native, an intrinsic or a hook of the class library. Measured on the Mac host with
JavaScriptCore's JIT off and the C loop (`ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B`,
2026-12-19, figures with the bench's own profile on, so read as proportions), the change after `ok` runs about 775 ms
of Java:

| Part | Mac |
|---|---|
| Java in the C loop itself | ~166 ms |
| Native calls: 46,000 exits of kind CALL | ~378 ms |
| of which the natives' own work | ~195 ms |
| of which the trip (leaving the loop, the bookkeeping, re-entering) | ~180 ms, about 4 µs a call |
| Class-library hooks | ~85 ms |
| Lock hand-offs (RETURNED, MONITOR) | ~87 ms |

Over disc A's start-up a probe counted 103,500 calls through `nativeAtMarker` (the path of a native the loop
selected, with its marker frame pushed), 15,000 through `callFromExit` and 13,000 through `callIntrinsic`. The
natives most called in disc B's change are `Object.notifyAll` (7,238), `Class.isAssignableFrom` (4,971),
`Object.wait` (4,347), `String.intern` (3,973), `Reflection.getClassAccessFlags`, `getCallerClass` and
`Class.getComponentType`: most do almost nothing, so their trip is most of their cost.

A trip today: `native.run` returns EXIT_CALL to `driveOn`, which does its per-run accounting and dispatches to
`callExit`; that reads the top frame, sees the marker and calls `nativeAtMarker`, which finds the method by its loop
id, checks the marker, takes the cached `CallInfo`, checks the argument references, finds the bound function, reads
up to five arguments from the thread's slots, makes a context object `{ jvm, thread, method }`, calls the native,
checks its return value against the method's return type (`checkedReturn`), converts the value to bits and writes it
through `nativeDone`; then `driveOn` loops: the thread's state, `preempted`, depth, budget and retry checks, the entry
depth and the budget's arithmetic, and `native.run` again.

## Sampled

The figures above came from probes that read the clock at each step; in JavaScriptCore with no JIT a read costs about
0.25–0.3 µs, so they mostly measured themselves. The trip benchmark (Design, 1) puts a trivial native's trip at about
0.8 µs on the C loop, not 4. JavaScriptCore's sampling profiler (a stack every 0.5 ms; `PROFILE=sample`, Design, 4)
splits disc B's change after `ok`, about 540 ms of Java, so:

| Part | Mac |
|---|---|
| The C loop running bytecode | ~177 ms |
| Native calls | ~187 ms: the natives' own work ~85, the trip's bookkeeping ~50 |
| of the bookkeeping, `bdj_native_done` (a second call into the C module after each native, to hand its value back) | ~25 ms |
| Class-library hooks (PNG rows and the like) | ~60 ms |
| Lock hand-offs and returns | ~40 ms |
| Collection | ~27 ms |

The scheduler's clock reads the samples also showed (~25 ms) are the bench's own (`Scheduler.timeRuns`, set only by
measurements), not a cost a player pays. So the stage is two things: the trip's trims, and the value handed back on
the loop's next entry instead of by a call of its own; together about 40–50 ms of the change on the Mac (8–10%),
about 0.1 s on the TV.

## Approaches

1. **Trim the trip, keeping every rule** (chosen). The same calls leave the loop; each costs less in TypeScript. Low
   risk, helps every native, intrinsic and hook on every disc. Expected: a third to a half of the trip, which
   sampling puts at ~50 ms of the change (see Sampled): ~20–25 ms on the Mac.
2. **The small class questions in C** (`isAssignableFrom`, access flags, `getComponentType`, `getCallerClass`, the
   clock, `Unsafe`, `String.intern`): ~14,000 to 18,000 trips fewer in the change, ~60–100 ms on the Mac today, less
   after approach 1. Overturns the C calls design's ruling that these stay in TypeScript, and needs the class
   hierarchy readable from C. A later stage, if approach 1's figures leave it worth doing.
3. **The scheduler in C** (waits, wakes, lock hand-offs, thread switches): ~150–200 ms of the change on the Mac, the
   largest gain, and the riskiest work in the JVM (timers, interrupts, class initialisation, the collector's roots).
   Overturns the ruling that the scheduler stays in TypeScript. A separate decision, later.

## Goals

- A native's trip out of the C loop and back costs measurably less, by a benchmark of the trip alone and on
  BDJ_DISC_B's change and BDJ_DISC_A's start-up.
- **Nothing a native sees or does changes**: the same arguments, the same context, the same result written, the same
  exceptions, the same holds on what it allocated, the same scheduling.
- **No check is removed** (the owner's standing ruling): the marker check, the forged-reference check, the return
  value's check and the fatal errors stay, though they may be made cheaper (a check computed once per method and
  kept, for instance), as long as they refuse exactly what they refuse now.

## Not in this stage

- Moving any native into C (approach 2) or the scheduler (approach 3).
- The TypeScript interpreter's native path (`callNative` in `interpreter.ts`), except where the C loop's path shares a
  helper with it.
- Resolution (EXIT_RESOLVE, about 500 ms of disc B's start-up): a separate stage.

## Design

1. **A benchmark of the trip first**, before any change: `interp-bench.ts` gets a mode that calls trivial natives
   in a loop from the C loop (one with no argument returning an int, one with an object argument returning a
   reference, one returning a long, and a void one), and reports nanoseconds a call, the loop's own cost subtracted
   by a twin loop with no call. With it, the trip is split by step, with throwaway timers that are never committed:
   leaving and re-entering the C module, `driveOn`'s per-run work, `callExit`'s dispatch, `nativeAtMarker`'s steps
   (lookup and checks, arguments, the context object, the call, the return check, the write). The split says which
   trims to try first.
2. **Trims**, one at a time, each kept only if the benchmark falls by more than about 3% and nothing rises, the full
   BD-J suites passing after each. Candidates, to be confirmed by the split:
   - one context object per thread, reused (a native that keeps its context past its call is found first; if any
     does, the trim is dropped or that native given a fresh one);
   - the return value's check made from a per-method kind computed once, refusing exactly what `wrongReturn` refuses;
   - `driveOn`'s per-run work done once per drive where it cannot change between runs (the profile check, the entry
     depth's write);
   - a direct path in `callExit` for the marker case, ahead of the reads it does not need;
   - fewer typed-array reads where one read serves twice.
3. **The value on the next entry.** A native that answers at once writes its value into its thread's record
   (`THREAD_RESULT`, the value's slots plus one, 0 for none; `THREAD_RESULT_LO`, `THREAD_RESULT_HI`; the record grows
   from 72 to 80 bytes in `layout.json`) instead of calling `bdj_native_done`, and `bdj_run` applies it on entry with
   exactly `bdj_native_done`'s checks; a value they refuse ends the run with a new exit, `EXIT_BAD_RESULT`, on which
   TypeScript throws the fatal error it throws today. The value is only ever left for the loop when the drive's very
   next step is `bdj_run`: wherever the drive would return to the scheduler first (budget, preemption, a state
   change, a retry, profiling), TypeScript hands it back by `bdj_native_done` as now, so no collection, unwind or
   stack walk ever sees a marker whose value is pending. `bdj.wasm` is rebuilt with `npm run wasm:build:bdj`.
4. **Sampling in the bench**: `PROFILE=sample` on `run.sh disc` turns on JavaScriptCore's sampling profiler and writes,
   for start-up and each change, the samples inside the scheduler's steps grouped by the call under `driveOn` and under
   `nativeAtMarker`: the figures later stages are sized from.
5. **Measure**: the benchmark, disc B's change and disc A's start-up, main and the branch taken in turn, three rounds,
   with each disc's drawn planes compared.

## Proof

- The BD-J suites in all four modes (plain, `BDJ_NATIVE=1`, `BDJ_VERIFY=count`, `BDJ_GC_STRESS=1`), the native and
  TypeScript interpreters' differential tests, and the conformance tests against HotSpot.
- A test for each check made cheaper, showing it still refuses what it refused (a native answering the wrong kind of
  value; a forged reference).
- If the context object is shared, a test that a native's context is its own thread's and method's on every call,
  across threads and nested calls.
- `bdj_run` given a pending value of each kind applies it as `bdj_native_done` does, and one `bdj_native_done` refuses
  ends the run with `EXIT_BAD_RESULT` and changes nothing (the C module's own tests, `tools/bdj-native/native-check.c`).
- A native that answers and then preempts its thread (a `yield`), with the collection stress on: the value reaches the
  caller.
- Both local discs draw the same planes as on main; the library check `--native` with the owner.

## Left to the builder

The benchmark's natives and loop counts; the order of the trims; which further trims the split suggests, under the
rule above.

## Measured

On the Mac host with JavaScriptCore's JIT off and the C loop, the branch and main run in turn, each with its own build.

**The trip** (`sh tools/bdj-bench/native-host/run.sh 1 trip`, ns a call, medians of five rounds):

| native | before | return checked only for a reference | and the value on the loop's next run (taken out) |
|---|---|---|---|
| `i()I` | 778 | 744 | 708 to 740 |
| `o(Object)Object` | 1,037 | 1,035 | 1,024 to 1,059 |
| `l()J` | 810 | 782 | 751 to 760 |
| `v()V` | 772 | 746 | 697 to 711 |

Sharing one context object per thread was not tried: many natives read their context in closures that run after the
call returns (reflection, `Unsafe`, the core library). The driver's smaller trims (hoisting, a direct marker path,
fewer reads of the views) each save a few property reads of a 750 ns trip and were not tried either.

**The value on the loop's next run**, as the plan had it (kept on the thread's TypeScript side, checked before each
run), made the trip 6% longer: a call into C from JavaScript is cheap without a JIT, and the checks cost more than the
call. Written straight into the record and handed back only when the drive ends, it made the trip 5 to 8% shorter. On
the discs (`ENGINE=c [KEY=ok] sh tools/bdj-bench/native-host/run.sh disc <alias>`, plane hashes the same in every
run): `BDJ_DISC_B`'s change after `ok`, Java 689, 717 and 674 ms on main against 699, 716 and 681 ms; `BDJ_DISC_A`'s
start-up over twelve pairs, median 1,747 ms on main against 1,817 ms, main faster in eight. The saving is about 60 ns
a native call, some 3 ms a menu change, inside the noise; the start-up leaned slower. It was taken out.

**The sampler's share was wrong too.** JavaScriptCore's sampling profiler put about 25 ms of the change in the call
that hands the value back, some 550 ns a call; taking the call away saved about 60 ns. The profiler weighs calls from
JavaScript into the host's functions more than they cost, as the timers inflated every call. A stage is sized from now on
by taking the work away and timing the disc, or by a benchmark of the work alone, never by a sampled share of a call
into the host.

`PROFILE=sample` (`samples.mjs`) stays, for where Java's time goes by function; the trip benchmark and the tests of
what a native sees of its call stay with it.
