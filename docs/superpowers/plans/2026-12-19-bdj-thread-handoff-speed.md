# Cheaper BD-J Thread Hand-off Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Halve the TypeScript cost of handing work between BD-J green threads (`notify`/`notifyAll`, `wait`, a
release that hands a monitor on, a woken thread's resumption) where there is no JIT, with no change to any
scheduling decision.

**Architecture:** First a benchmark of the producer/consumer cycle and a committed trace of today's scheduling
decisions; then trims inside `packages/bdj/src/jvm/threads.ts` only (per-thread fields for the scheduler's five maps,
shared constants for per-wake closures and the blocked `Suspend`, no copying of wait sets, owner tests by token),
each kept only if the benchmark shows it helps, the trace unchanged throughout.

**Tech Stack:** TypeScript (strict), Vitest, JavaScriptCore shell and the native host (`tools/bdj-bench/`).

**Spec:** `docs/superpowers/specs/2026-12-19-bdj-thread-handoff-speed-design.md`

## Global Constraints

- No change in what runs when: which thread runs next, when a slice ends, who gets a monitor, which waiter a `notify`
  wakes, when a timed wait or a sleep ends — the same, in the same order.
- Nothing in C: no change to `packages/bdj/native/`, `layout.json` or `bdj.wasm`.
- The ordinary native call path (`driver.ts`'s `nativeAtMarker`, `callNativeFromLoop`, `runNative`) is not changed.
- The trace files written in Task 2 are never rewritten afterwards: `git diff <Task 2's commit> -- tests/bdj/scheduler-trace/`
  is empty at the end, and no later run uses `-u`/`--update`.
- `Scheduler.prototype.execute` keeps its name and signature (the trace test and `disc-bench.ts` wrap it).
- Every export and every new public field has a doc comment; no comment names planning history; new files carry
  `SPDX-License-Identifier: LGPL-3.0-or-later`.
- `npm run devsite:model` after any change under `packages/*/src`.
- Nothing from the owner's discs is named; measurements print counts and times only.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A thread interrupted while waiting and notified before it runs: woken once, with InterruptedException or a normal
   return exactly as today (Task 2 scenario `interrupt-then-notify`).
2. A timed wait ended by `notify` whose timer would have fired later: the stale timer does nothing (Task 2 scenario
   `notify-before-timeout`).
3. `halt()` with threads waiting, sleeping and parked: none runs again and later timers are ignored (Task 3 test).
4. An object a thread waits on stays an exact collector root through its wait record once the maps move onto
   `JThread` (Task 3 test on `roots()`).
5. `notifyAll` on a class mirror with both `Object.wait` waiters and class-initialisation waiters: only the former
   wake, in wait-set order (Task 2 scenario `init-and-wait`).

---

### Task 1: A benchmark of the hand-off cycle

**Files:**
- Modify: `tools/bdj-bench/interp-bench.ts` (a `handoff` mode beside `micro` and `each`; header comment)
- Modify: `tools/bdj-bench/run-jsc.sh`, `tools/bdj-bench/native-host/run.sh` (usage lines name `handoff`)
- Modify: `CLAUDE.md` (the bench sentence names `handoff`)

**Interfaces:**
- Produces: `sh tools/bdj-bench/run-jsc.sh 1 handoff` (TypeScript interpreter, JIT off) and
  `sh tools/bdj-bench/native-host/run.sh 1 handoff` (the C loop, JIT off) print one line each of the form
  `handoff: <N> passes, <µs> µs a pass (median of 5)`, and exit 1 if the consumer's sum is wrong.

- [ ] **Step 1: Add the mode.** A class `H` built with `assembleClass` (as the `micro` mode builds `M`): statics
  `full:I`, `value:I`, `sum:I`; `produce(I)V` loops `i` from 1 to N: `synchronized (H.class) { while (full != 0)
  H.class.wait(); value = i; full = 1; H.class.notifyAll(); }`; `consume(I)I` loops N times:
  `synchronized (H.class) { while (full == 0) H.class.wait(); sum += value; full = 0; H.class.notifyAll(); }` and
  returns `sum`. Each round spawns `produce` with `jvm.threads.spawn(null, m, [N])`, then `await jvm.callStatic('H',
  'consume', '(I)I', [N])`; N = 2,000, one warm-up round, then 5 timed rounds. A pass is one item through the slot.
  The sum must be N(N+1)/2.
- [ ] **Step 2: Run it on both engines.**
  Run: `sh tools/bdj-bench/run-jsc.sh 1 handoff` and `sh tools/bdj-bench/native-host/run.sh 1 handoff`
  Expected: one `handoff:` line each, exit 0. Note both figures and the 1-minute load average (`uptime`) in the
  commit message body.
- [ ] **Step 3: Commit** `chore(bdj): a benchmark of the hand-off between two threads`.

### Task 2: A trace of today's scheduling decisions

**Files:**
- Create: `tests/bdj/scheduler-trace.test.ts`
- Create (written by the test, then committed): `tests/bdj/scheduler-trace/<mode>-<scenario>.txt`

**Interfaces:**
- Consumes: `jvmInMode('typescript' | 'loop', opts)` from `tests/helpers/bdj-modes.ts`; `assembleClass`,
  `VirtualClock`, `runWithClock` from `tests/helpers/jvm-asm.ts`; `monitorOf` from `@seikou/bdj/jvm/object`.
- Produces: the trace files Task 3 must leave byte-identical.

- [ ] **Step 1: Write the test.** For each mode in `['typescript', 'loop']` and each scenario, make a JVM with
  `jvmInMode` (boot jars as `threads.test.ts` loads them, `nowMs`/`setTimer` from a `VirtualClock`), define the
  scenario's class with `loader.defineLibraryClass`, spawn its threads in a fixed order (index = spawn order), and wrap
  `Scheduler.prototype.execute` for the test's duration (restore it in `finally`) to append after each slice one line:
  `<thread index> <state after the slice> owner=<index of the lock's owner, or ->`, the lock being the scenario
  class's mirror (`monitorOf(jvm.mirror(cls))?.ownerToken`, mapped to an index by the threads' `token`). End the trace
  with each thread's state, `uncaught` class name or `-`, and the scenario's static fields. Compare with
  `await expect(trace).toMatchFileSnapshot(\`scheduler-trace/${mode}-${scenario}.txt\`)`. Dispose each JVM.
  Scenarios (bytecode may be copied from `packages/bdj/src/jvm/threads.test.ts`), `jvm.threads.slice` as stated:
  - `producer-consumer`: Task 1's two methods, N = 20, slice default;
  - `notify-one-of-three`: three waiters on the mirror, then a thread that sets a flag and calls `notify` once, then
    one that calls `notifyAll`;
  - `timed-wait-times-out`: `wait(100)` with no notifier; advance the clock 100 ms between runs;
  - `notify-before-timeout`: `wait(100)` and a notifier that runs first; then advance the clock 200 ms and run again;
  - `interrupt-during-wait`: a waiter catching InterruptedException; the test calls `jvm.threads.interrupt(t)` after
    the first run reports `deadlock`;
  - `interrupt-then-notify`: as above, but a notifier thread is spawned and runnable when the test interrupts;
  - `init-and-wait`: two threads reading a static of a class whose `<clinit>` burns 5,000 instructions, and a third
    waiting on that class's mirror with `wait()` and woken by a fourth calling `notifyAll` on it;
  - `contended`: `holder`/`entrant` from `threads.test.ts`, slice 1,000;
  - `sleep-yield-park`: one thread `Thread.sleep(50)`, one `Thread.yield()` twice, one `LockSupport.park()` unparked
    by a fourth (`LockSupport.unpark(Thread)` on the first's `java.lang.Thread` read from a static set by it).
- [ ] **Step 2: Run it to write the traces.**
  Run: `npx vitest run tests/bdj/scheduler-trace.test.ts`
  Expected: PASS, 18 files written under `tests/bdj/scheduler-trace/`. Run it a second time: PASS with no file
  changed (`git status --short tests/bdj/scheduler-trace` shows them untracked only).
- [ ] **Step 3: Show it can fail.** Temporarily change `Scheduler.release` to skip its `this.preempt()` calls; run the
  test; Expected: FAIL in at least `producer-consumer` and `contended`. Revert (`git diff packages/` empty).
- [ ] **Step 4: Commit** the test and the 18 files: `test(bdj): a trace of the scheduler's decisions, taken from today's scheduler`.
  Record this commit's hash in the plan workspace's ledger as TRACE_BASE.

### Task 3: The trims

**Files:**
- Modify: `packages/bdj/src/jvm/threads.ts`
- Test: `packages/bdj/src/jvm/threads.test.ts` (two tests added), `tests/bdj/scheduler-trace.test.ts` (unchanged)

**Interfaces:**
- Consumes: Task 1's benchmark; Task 2's trace.
- Produces: `JThread` gains fields replacing the `Scheduler`'s maps (names the builder's; each documented as "the
  scheduler's, for this thread"); every `Scheduler` method keeps its name and signature.

- [ ] **Step 1: Write the two Review Focus tests in `threads.test.ts`** (they pass today; they guard the trims):
  - `'halt with threads waiting, sleeping and parked: none runs again and later timers do nothing'`: spawn
    `timedWait`, `sleeper` and a parked thread; run; `jvm.threads.halt()`; advance the clock 1,000 ms; run; expect
    every thread `terminated` and `get('done')` still 0.
  - `'roots() names the object a waiting thread waits on as an exact root'`: spawn `waiter`; run to `deadlock`; call
    `jvm.threads.roots(exact, maybe)` with `exact` collecting its arguments; expect the collected offsets to contain
    `T`'s mirror (`jvm.mirror(jvm.loader.loadBoot('T')!)`). (A waited object is also on the waiting frame's stack, so
    a collection alone cannot show that the wait record is a root; this pins the record itself.)
  Run: `npx vitest run packages/bdj/src/jvm/threads.test.ts` — Expected: PASS.
- [ ] **Step 2: Take the benchmark's starting figures** (Task 1's commands, load under 2) and note them.
- [ ] **Step 3: Trim, one change at a time.** After each: `npx vitest run tests/bdj/scheduler-trace.test.ts
  packages/bdj/src/jvm/threads.test.ts` (Expected: PASS, trace files unchanged) and both benchmark commands; keep the
  change only if one engine's µs a pass falls by more than run-to-run noise (about 3%) and neither rises; otherwise
  revert it and note why in the ledger. The changes, in this order:
  1. the five maps (`pending`, `conts`, `timers`, `waiting`, `reacquiring`) become fields on `JThread`; `roots()`
     reaches the waited-on objects through the live threads' wait records; `halt()` clears every thread's fields;
     `after`'s stale-timer test compares with the thread's field;
  2. one module constant `const NOTHING = (): NativeResult => undefined;` replaces each `() => undefined` passed as a
     result, and one module constant `Suspend(BLOCKED)` replaces `blocked()` (`Suspend` is immutable: both fields are
     `readonly`);
  3. `wakeWaiters` and `initFinished` walk the wait set by index without `filter`/`slice`, waking the same threads in
     the same order (copy the indexes to wake first if `endWait` splices the set while walking);
  4. `wait` and `notify` test the owner with `m.ownerToken !== t.token`, and `endWait` tests a free monitor with
     `m.ownerToken === 0`;
  5. anything else the benchmark points at, under the same rule.
- [ ] **Step 4: Run the BD-J suites in all four modes.**
  Run: `npx vitest run packages/bdj tests/bdj`, then with `BDJ_NATIVE=1`, with `BDJ_VERIFY=count`, and
  `BDJ_GC_STRESS=1 npx vitest run packages/bdj tests/bdj --testTimeout=120000`
  Expected: each exits 0 with the same skipped counts as `main`.
- [ ] **Step 5: Commit** each kept change as its own commit (`perf(bdj): …`, one line on what and the benchmark's
  before → after in the body), after `npm run devsite:model` and `npx vitest run tests/documentation.test.ts`.

### Task 4: Measure and record

**Files:**
- Modify: `docs/superpowers/specs/2026-12-19-bdj-thread-handoff-speed-design.md` (a `## Measured` section; Status line)
- Modify: `CLAUDE.md` (the feature table row: `| BD-J threads handing work to each other, cheaper where there is no JIT | \`2026-12-19-bdj-thread-handoff-speed-design.md\` |`)

- [ ] **Step 1: Measure.** On `main` (the main checkout, read-only) and on this branch, alternating, three runs each,
  each started with the 1-minute load under 2: `ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B`
  and `ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_A`; plus both benchmark commands on each side.
  Record medians: Java's time, `CALL`, `RETURNED` and `MONITOR` exits and their ms, the `notifyAll` and `wait` keys.
- [ ] **Step 2: Check the trace files are untouched.**
  Run: `git diff <TRACE_BASE> -- tests/bdj/scheduler-trace/` — Expected: no output.
- [ ] **Step 3: Write the Measured section** (counts and times only; set Status to built) and the CLAUDE.md row.
  The CHANGELOG's Unreleased line "Blu-ray Java menus respond faster and start sooner…" already describes this;
  add nothing unless that line is gone from `## Unreleased`, in which case add it back in the same words.
- [ ] **Step 4: Full suite.** Run: `npm run typecheck && npm test` — Expected: exit 0 (a failure in a file this branch
  does not touch is rerun alone and reported).
- [ ] **Step 5: Commit** `docs(bdj): the hand-off's measured speed`.

The library check on the C loop (`caffeinate -i npm run bdj-library:check -- --native`, every disc's own result
unchanged) and the Apple TV measurement are run with the owner after the branch is reviewed.
