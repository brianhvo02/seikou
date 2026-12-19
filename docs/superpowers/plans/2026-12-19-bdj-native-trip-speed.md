# A cheaper native trip out of the BD-J C loop: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make each call of a native from the C loop cost less (the TypeScript trip trimmed, its value handed back on the loop's next entry), with nothing a native sees or does changed, and commit the sampling the stage was sized from.

**Architecture:** A benchmark of the trip alone comes first, then a step-by-step split of it with throwaway timers, then
guard tests committed before any change, then trims to `packages/bdj/src/jvm/native/driver.ts`, one commit each, kept
only when the benchmark shows a gain; then the value handed back through the thread record on `bdj_run`'s entry (C,
`layout.json`, `bdj.wasm`); then `PROFILE=sample` in the disc bench.

**Tech Stack:** TypeScript, Vitest, the JavaScriptCore shell with the JIT off (`run-jsc.sh`) and the native host
(`tools/bdj-bench/native-host/run.sh`).

**Spec:** `docs/superpowers/specs/2026-12-19-bdj-native-trip-speed-design.md`

## Global Constraints

- C changes only for the value on the next entry (Task 4): `layout.json` through `npm run bdj-native:layout`, `bdj.wasm` only through `npm run wasm:build:bdj`, `tools/bdj-native/native-check.sh` passing.
- Nothing a native sees or does changes: the same arguments, the same context, the same result written, the same exceptions, the same holds on what it allocated, the same scheduling.
- No check is removed: the marker check, the forged-reference check, the return value's check and the fatal errors stay; one may be made cheaper only if it refuses exactly what it refuses now.
- A trim is kept only if the trip benchmark falls by more than about 3% and nothing rises; otherwise it is reverted and a `Ruling:` line records it.
- Every BD-J suite passes after each kept trim: `npx vitest run packages/bdj tests/bdj`.
- Public repo: measurements give counts, times and disc aliases (`BDJ_DISC_A`, `BDJ_DISC_B`) only; no disc's class or method names.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; no comment names planning history; new files carry `SPDX-License-Identifier: LGPL-3.0-or-later`.
- No CHANGELOG line: the Unreleased line "Blu-ray Java menus respond faster and start sooner" covers it.

## Review Focus

1. A native whose continuation (an `Invoke`'s `then` or `catch`, a `Suspend`'s resumption) reads its context after another native ran on the same thread: it must still see its own thread and method. Pinned in Task 2.
2. A native called from a continuation of another native (nested): each sees its own method. Pinned in Task 2.
3. Natives on two threads interleaved by the scheduler (a `wait` between calls): each sees its own thread. Pinned in Task 2.
4. A native that throws (a `ThrowResult`) after allocating: what it allocated is let go as before, under `BDJ_GC_STRESS=1`. Covered by the GC stress run in Task 3.
5. Every result kind written back through the trimmed path (int, long, float, double, reference, null, void): the caller gets the same value. Pinned in Task 2.

---

### Task 1: A benchmark of the trip, and its split

**Files:**
- Modify: `tools/bdj-bench/interp-bench.ts` (a `trip` mode beside `handoff`)
- Modify: `tools/bdj-bench/run-jsc.sh`, `tools/bdj-bench/native-host/run.sh`, `CLAUDE.md` (usage `[rounds [micro|each|count|handoff|trip]]`)

**Interfaces:**
- Produces: `interp-bench.ts trip` printing, per native, `trip <name>: <ns> ns a call (median of 5), on <engine>`, and `WRONG` lines if any loop's sum is off. Tasks 3 and 4 read these lines.

- [ ] **Step 1: Add the `trip` mode.** A library class `T` (through `jvm.loader.defineLibraryClass`, so its natives bind) with natives `i()I` (answers 1), `o(Ljava/lang/Object;)Ljava/lang/Object;` (answers its argument), `l()J` (answers `1n`), `v()V`, registered with `jvm.natives.register` before the class is defined. For each, a static loop method calling it N = 20,000 times and summing what it answers (the reference's as 1 when not null), and a twin loop doing the same with no call (pushing the constant the native would answer), so the loop's own cost is subtracted. Six rounds, the first dropped, median reported. The skip conditions on the later blocks gain `trip` as they have `handoff`.
- [ ] **Step 2: Run it on both engines.**
  Run: `sh tools/bdj-bench/run-jsc.sh 1 trip` and `sh tools/bdj-bench/native-host/run.sh 1 trip`
  Expected: four `trip` lines on each, no `WRONG`; on the C loop (`native-host`) a few µs a call.
- [ ] **Step 3: Split the trip (throwaway, never committed).** In `.worktrees/exit-probe` (its timers already wrap `nativeAtMarker` and time the C runs), copy the `trip` mode in and add timers for: `driveOn`'s work between `runLoop` calls, `callExit`'s reads before `nativeAtMarker`, `nativeAtMarker`'s lookup and checks, its argument reads, the context object, the call, `checkedReturn`, and the write through `nativeDone`. Run `ENGINE=c sh tools/bdj-bench/native-host/run.sh 1 trip`, and write the split as a table in the ledger, with the order of trims it suggests (largest first).
- [ ] **Step 4: Commit.**
```bash
git add tools/bdj-bench/interp-bench.ts tools/bdj-bench/run-jsc.sh tools/bdj-bench/native-host/run.sh CLAUDE.md
git commit -m "bench(bdj): time a native call's trip out of the C loop and back"
```

### Task 2: Guard tests, from today's code

**Files:**
- Create: `tests/bdj/native-trip.test.ts`

**Interfaces:**
- Consumes: `jvmInMode`, `keepAlive`, `assembleClass` from `tests/helpers/`; `Invoke`, `Suspend` from the JVM.
- Produces: the guard every trim in Task 3 must keep passing.

- [ ] **Step 1: Write the tests**, each under `describe.each(['typescript', 'loop'])`:
  - `'a native's context is its own thread and method, read in its continuation after another native ran'`: native `a()I` returns an `Invoke` of a Java method that calls native `b()I`; `a`'s continuation records `ctx.thread` and `ctx.method` and answers 1. Expect `a`'s record to be `a`'s method and the calling thread, `b`'s record `b`'s method.
  - `'natives on two threads, a wait between their calls, each see their own thread'`: two threads, each calling native `who()I` (recording `ctx.thread.id`), then `wait`ing on a shared lock the other notifies, then `who()I` again. Expect each thread's two records to be its own id.
  - `'a native that answers and then yields its thread still hands its value to its caller'`: native `y()I` calls `Thread.yield`'s path (sets the scheduler's `preempted`) and answers 41; the caller returns it plus 1; expect 42.
  - `'a native's result of each kind reaches its caller'`: natives answering int `-7`, long `2n ** 40n`, float `1.5`, double `-0.25`, a reference (a new `byte[4]`, its length checked by the caller), null, and void; a Java caller returns each (or a sum). Expect the values exactly.
- [ ] **Step 2: Run them on today's code.**
  Run: `npx vitest run tests/bdj/native-trip.test.ts`
  Expected: PASS in both modes.
- [ ] **Step 3: Show the first test catches a shared context.** Temporarily make `nativeAtMarker` hand every call one object per thread, overwritten on each call; run the file; expect the continuation test to FAIL in `loop`. Revert.
- [ ] **Step 4: Commit.**
```bash
git add tests/bdj/native-trip.test.ts
git commit -m "test(bdj): what a native sees of its call, guarded before the trip is trimmed"
```

### Task 3: The trims

**Files:**
- Modify: `packages/bdj/src/jvm/native/driver.ts` (`driveOn`, `callExit`, `nativeAtMarker`, `checkedReturn`)

**Interfaces:**
- Consumes: Task 1's `trip` lines; Task 2's tests.

For each trim, in the order Task 1's split gave: make it; run `sh tools/bdj-bench/native-host/run.sh 1 trip` twice
against the commit before it; keep it only by the Global Constraints' rule, running `npx vitest run tests/bdj/native-trip.test.ts tests/bdj/verify-boundary.test.ts tests/bdj/native-arguments.test.ts` and then `npx vitest run packages/bdj tests/bdj`; commit each kept trim as `perf(bdj): …` with its measured gain in the message; ledger each dropped one as a `Ruling:`. Candidates:

- [ ] **One context object per thread, reused.** First list every native that reads its context after its call returns (closures in `natives/*.ts`, the class library's intrinsics excluded from reading: grep `ctx` inside `=>` bodies and `Invoke`/`Suspend` arguments). If any does, drop this trim with a `Ruling:` naming how many; do not try to tell such natives apart at run time.
- [ ] **The return check by a per-method kind.** Compute once per method (kept with `callInfoOf`'s `CallInfo`) whether its return type can ever be refused (a reference type other than `java/lang/Object`); skip `wrongReturn` only where it would return null for every value. `tests/bdj/verify-boundary.test.ts`'s `wrong-return` cases must still pass in `loop`.
- [ ] **`driveOn`'s per-run work hoisted** where it cannot change between runs of one drive (the profile read, the entry depth's write when `run.entry` has not changed).
- [ ] **A direct marker path in `callExit`**, reading the frame flags before anything the marker case does not use.
- [ ] **Fewer typed-array reads** where one read serves twice in `nativeAtMarker`.
- [ ] **After the last kept trim**, the GC stress run and the native and verifier variants:
  Run: `BDJ_GC_STRESS=1 npx vitest run packages/bdj tests/bdj --testTimeout=120000`, `BDJ_NATIVE=1 npx vitest run packages/bdj tests/bdj`, `BDJ_VERIFY=count npx vitest run packages/bdj tests/bdj`
  Expected: all pass.

### Task 4: The value on the loop's next entry

**Files:**
- Modify: `packages/bdj/native/layout.json` (`THREAD_RESULT` at 68, `THREAD_RESULT_LO` at 72, `THREAD_RESULT_HI` at 76, `THREAD_RECORD_BYTES` 80; `EXIT_BAD_RESULT` 13), then `npm run bdj-native:layout`
- Modify: `packages/bdj/native/loop.c` (`bdj_run`'s entry; `bdj_native_done`'s body shared by both)
- Modify: `packages/bdj/src/jvm/native/driver.ts` (`nativeAtMarker` leaves the value; `driveOn` passes or flushes it; `handle` throws on `EXIT_BAD_RESULT`)
- Modify: `tools/bdj-native/native-check.c`; rebuild `packages/bdj/native/bdj.wasm` (`npm run wasm:build:bdj`)

**Interfaces:**
- Produces: C `static uint32_t bdj_apply_result(uint32_t t, uint32_t slots, uint32_t lo, uint32_t hi)` (today's `bdj_native_done` body; `bdj_native_done` calls it), and `bdj_run` applying `THREAD_RESULT` first (clearing it either way); TS `n.pendingResult` (slots plus one, 0 for none) with `pendingLo`, `pendingHi` on the thread's native state.

- [ ] **Step 1: C tests first** in `native-check.c`, beside the `bdj_native_done` cases: a pending int, long and void on the hand-laid marker, then `bdj_run` with a budget of 0 (applies, writes, pops, clears `THREAD_RESULT`, returns `EXIT_BUDGET`); each forged case `bdj_native_done` refuses, given as a pending value, makes `bdj_run` return `EXIT_BAD_RESULT` with the records unchanged but `THREAD_RESULT` cleared.
  Run: `sh tools/bdj-native/native-check.sh`
  Expected: FAIL (the fields do not exist yet).
- [ ] **Step 2: Layout and C.** The fields and exit in `layout.json`, `npm run bdj-native:layout`, `bdj_apply_result`, the entry check in `bdj_run`.
  Run: `sh tools/bdj-native/native-check.sh && npx vitest run tests/bdj/native-layout.test.ts`
  Expected: PASS.
- [ ] **Step 3: TypeScript.** `nativeAtMarker` stores the value in `n` instead of calling `nativeDone`; at the top of `driveOn`'s loop, a pending value is flushed through `nativeDone` (with today's fatal error on refusal) unless the thread is runnable, the run has no outcome, nothing is preempted, budget is left, no retry is due and no profile is on; just before `runLoop` a pending value is written to the record's three words and cleared in `n`. `handle` throws today's message for `EXIT_BAD_RESULT`.
- [ ] **Step 4: Rebuild `bdj.wasm`** with `npm run wasm:build:bdj` (Docker).
- [ ] **Step 5: Test.**
  Run: `npx vitest run tests/bdj/native-trip.test.ts tests/bdj/native-arguments.test.ts && BDJ_NATIVE=1 npx vitest run packages/bdj tests/bdj && npx vitest run packages/bdj tests/bdj && sh tools/bdj-bench/native-host/run.sh 1 trip`
  Expected: PASS; the trip lower than after Task 3 (kept only by the Global Constraints' rule; otherwise reverted with a `Ruling:`).
- [ ] **Step 6: Commit** as `perf(bdj): a native's value handed back on the loop's next entry`, with the gain.

### Task 5: Sampling in the disc bench

**Files:**
- Modify: `tools/bdj-bench/native-host/disc-bench.ts`, `tools/bdj-bench/native-host/run.sh`

- [ ] **Step 1:** `PROFILE=sample` makes `run.sh` set `JSC_useSamplingProfiler=1 JSC_exposeProfilersOnGlobalObject=1 JSC_sampleInterval=500` and start the profiler in the prelude; `disc-bench.ts` dumps at the playlist, before each key and after each change, reads each dump file back (its path is the last `Dumped sampling profiler samples to` line JSC writes; the host gives the file to the script through a new `readFile` host function if it has none) and adds to the result, for `startup` and each change, `samples: { ms, underDriveOn: [[call, ms]…], underNativeAtMarker: [[call, ms]…] }`, only traces whose stack holds `step`.
  Run: `PROFILE=sample ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B`
  Expected: a `RESULT` whose change has `samples` with `runLoop`, `callExit` and `handle` among `underDriveOn`.
- [ ] **Step 2: Commit** as `bench(bdj): sample a disc's Java with JavaScriptCore's profiler`.

### Task 6: Measure and record

**Files:**
- Modify: `docs/superpowers/specs/2026-12-19-bdj-native-trip-speed-design.md` (Status line, a Measured section)
- Modify: `CLAUDE.md` (a feature row: "A native call's trip out of the BD-J C loop, cheaper where there is no JIT")

- [ ] **Step 1: Measure**, the machine quiet (`uptime` load under 2), main and the branch taken in turn, three rounds each: `sh tools/bdj-bench/native-host/run.sh 1 trip`; `ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B` (change `javaMs`); `ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_A` (start-up `javaMs`). Compare each disc's `planeHashes` between main and the branch.
  Expected: the trip lower on the branch; the plane hashes identical.
- [ ] **Step 2: Write the Measured section** (the trip per native before and after, each kept trim's share, the discs' medians) and set the Status line to what was reached against the goal of a third to a half.
- [ ] **Step 3: Full suite.**
  Run: `npm run typecheck && npm run devsite:model && npm test`
  Expected: pass.
- [ ] **Step 4: Commit.**
```bash
git add docs/superpowers/specs/2026-12-19-bdj-native-trip-speed-design.md CLAUDE.md
git commit -m "docs(bdj): the native trip stage, built and measured"
```
