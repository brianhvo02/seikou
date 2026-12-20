# BD-J image rows finished inside the C loop: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A row that `BDImageConsumer.setPixels` copies through a colour model the C kernels take is finished without leaving the C loop.

**Architecture:** A loop hook may name a C twin by number, as a method names a C call. At the hooked goto (opcode word 0xcb) the loop calls the twin over the frame's locals; it answers done, leave or run the bytecode. Number 0, a refusal, or anything the twin does not serve is today's `EXIT_HOOK`.

**Tech stack:** C in `packages/bdj/native` (built to `bdj.wasm` with `npm run wasm:build:bdj`, natively by `tools/bdj-bench/native-host/run.sh`), `layout.json` through `npm run bdj-native:layout`, TypeScript tables in `packages/bdj/src/jvm/native/tables.ts`, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-19-bdj-loop-hooks-in-c-design.md` (this plan builds its step 1 only; step 2, the PNG decoder's row loop, waits for the owner's ruling). It rests on `2026-12-17-bdj-c-calls-design.md` section 5.2 and `2026-12-15-bdj-natives-in-c-design.md`.

## Global Constraints

- Same pixels, same locals, same pc as the TypeScript hook leaves, for every frame the twin serves.
- The twin never accepts a frame the TypeScript hook would decline or that the driver would refuse (`checkReferences`, the hook's guard): those are **leave**, with nothing written.
- C calls' rules (C calls design 5.2): every reference tested with `BDJ_REF_OK` and a live class record before a read through it; every index and length tested against its array (`BDJ_SPAN_OK`); nothing throws, blocks or allocates; work charged to the slice's budget, divided by eight.
- Field offsets and class ids reach C only through a parameter table written per JVM (`c_params`' checks), never globals; closing a JVM clears them.
- The twin's file is LGPL-2.1-or-later, "Derived from libbluray, src/libbluray/bdj/java/java/awt/BDImageConsumer.java" with libbluray's copyright lines in its first 15 lines, and is listed in `packages/bdj/NOTICE` and `packages/bdj/native/NOTICE`.
- Never open `packages/bdj-classlib/intrinsics` or OpenJDK source. `DirectColorModel` is served only where `bdj_call_direct_get_rgb`'s test passes, and each pixel is what that call answers.
- `layout.h` and `layout.ts` change only through `npm run bdj-native:layout`; `bdj.wasm` only through `npm run wasm:build:bdj`.
- The C module stays off in browsers. No disc's own class or method name enters the repo; discs are `BDJ_DISC_A` and `BDJ_DISC_B`.
- Sizing is read from the bench's `HOOK` exits and their own time (`change.keys`, timed in C), not from JavaScript timers or the sampler.

## Review Focus

- A `boolean[]` handed as the `byte[]` of pixels: leave (the kernels refuse it by `CLASS_IS_BOOLEAN_ARRAY`).
- A subclass of `DirectColorModel` or `IndexColorModel`, with or without its own `getRGB`: leave (C takes the exact class only), and the TypeScript hook then answers as today.
- `x`, `y`, `w`, `h`, `offset`, `scansize` that overflow an int or go negative: leave whenever any remaining row's first or last index is outside its array by exact (64-bit) sums; nothing written first.
- The pixels array being the back buffer itself (`int[]` converted in place): the same result as the TypeScript, each element read just before its pixel is written.
- A hook entered mid-row (local 9 already advanced) and with `w` or `h` zero or negative: the locals and pc left exactly as the TypeScript leaves them.

Each has its case in Task 1's test.

---

### Task 1: The differential test, on today's code

**Files:**
- Create: `tests/bdj/hook-twins.test.ts`

**Interfaces:**
- Produces: `setPixelsCases(): Case[]` and `runCase(mode: 'typescript' | 'loop', c: Case): { buffer: Int32Array; result: string }` inside the test file; Task 2 and 3 add assertions to the same file.

- [ ] **Step 1: Write the test.** Model it on `tests/bdj/native-arguments.test.ts` (its `run`, `caller` and the class-library set-up of "drawImageN(image, …), finished in C") and `packages/bdj/src/jvm/natives/havi.test.ts` (a real `BDImageConsumer`). A case calls the class library's real `setPixels` (both overloads) on a consumer with a known back buffer, through a small caller class. Cases, each run in `typescript` and in `loop` mode with the back buffer compared word for word and the call's outcome compared as text:
  - `DirectColorModel` ARGB 8888, RGB 888 without alpha, and BGR order; `IndexColorModel` with 2, 16 and 256 entries;
  - `int[]` and `byte[]` pixels; 1×1, a full row, several rows, `scansize` greater than `w`, `offset` non-zero;
  - `w` 0, `h` 0, negative `w` and `h`;
  - each Review Focus line above (the out-of-range ones expect the exception Java throws, the same text in both modes);
  - a null model, null pixels, a 16-bit `DirectColorModel` (565), a premultiplied one, a model subclass defined through `Loader.defineLibraryClass`.
  Generated cases: 200 from a seeded generator over the same parameters (seed fixed in the file).

- [ ] **Step 2: Run it.** `BDJ_NATIVE=1 npx vitest run tests/bdj/hook-twins.test.ts` and plain. Expected: PASS in both (today's hook is one definition; this is the guard the twin must keep).

- [ ] **Step 3: Prove it can fail.** Temporarily make `convertInC` in `intrinsics/image.ts` write `srcAt + 1`; expected: FAIL on the first direct case in loop mode. Restore.

- [ ] **Step 4: Commit.** `test(bdj): setPixels through the loop against the interpreter, word for word`

### Task 2: The hook twin's convention, and `setPixels` through a `DirectColorModel`

**Files:**
- Modify: `packages/bdj/native/layout.json` (then `npm run bdj-native:layout`), `packages/bdj/native/loop.c` (case 203), `packages/bdj/native/calls.h`, `packages/bdj/src/jvm/native/tables.ts`, `packages/bdj/src/jvm/native/kernels.ts`, `packages/bdj/src/jvm/natives/intrinsics/common.ts` (`LoopHook`), `packages/bdj/src/jvm/natives/intrinsics/image.ts`, `tools/bdj-bench/native-host/` (source list, counts), `packages/bdj/NOTICE`, `packages/bdj/native/NOTICE`
- Create: `packages/bdj/native/consumer.c`
- Test: `tests/bdj/hook-twins.test.ts`, `tests/bdj/native-layout.test.ts`, `tests/bdj/native-check-module.test.ts`

**Interfaces:**
- Produces, in `layout.json`:
  - method record fields `METHOD_HOOK` (offset 64, a `C_HOOK_` number, 0 for none) and `METHOD_HOOK_PARAMS` (offset 68); `METHOD_RECORD_BYTES` 72;
  - `C_HOOK_SET_PIXELS_INTS` 1, `C_HOOK_SET_PIXELS_BYTES` 2, `C_HOOK_COUNT` 3;
  - `C_HOOK_PARAMS_SET_PIXELS_*`: word 0 the hook number, then `EXIT_PC`, `CONSUMER_CLASS`, `WIDTH` and `BACK_BUFFER` (field offsets), the nine `DIRECT_*` words in `C_PARAMS_DIRECT_GET_RGB_*`'s order, `WORDS`.
- Produces, in C: `int bdj_hook_set_pixels(uint32_t locals, uint32_t p, int bytes, uint32_t first, uint32_t top, uint32_t *work, uint32_t *next_pc)` in `consumer.c`, answering `BDJ_C_DONE` (locals 9 and 10 and `*next_pc` set), `BDJ_C_LEAVE` or `BDJ_C_BYTECODE`; `uint32_t bdj_hook_count(uint32_t which, uint32_t answer)` exported.
- Produces, in TypeScript: `LoopHook.twin?: { n: number; params: (f: ParamFinder) => Int32Array | null }` (the shape `C_CALLS` entries use), `hookCounts(): ReadonlyMap<string, { done: number; left: number; bytecode: number }>` in `kernels.ts` with names `set_pixels_ints` and `set_pixels_bytes`.

- [ ] **Step 1: Write the failing assertions** in `hook-twins.test.ts`: in loop mode on the C module, after the direct-model cases `hookCounts().get('set_pixels_ints')!.done` and `…('set_pixels_bytes')!.done` are each above 0, and after the refusal cases (null model, 565, premultiplied, subclass, `boolean[]`, out of range) `left` rose and `done` did not. Add `METHOD_HOOK` to what `native-layout.test.ts` expects, and `bdj_hook_count` to `native-check-module.test.ts`'s export list.

- [ ] **Step 2: Run.** `BDJ_NATIVE=1 npx vitest run tests/bdj/hook-twins.test.ts`. Expected: FAIL, `hookCounts` is not exported.

- [ ] **Step 3: Layout and tables.** Add the layout entries; run `npm run bdj-native:layout`. In `tables.ts`, write `METHOD_HOOK` and `METHOD_HOOK_PARAMS` for a method whose single loop hook has a `twin`, by `cCallOf`'s rules (class library only, parameters complete, else 0 and retried by `retryWaitingCCalls`' mechanism; cleared when the JVM's tables close). In `image.ts` give both hooks their `twin`.

- [ ] **Step 4: The loop.** Case 203 of `loop.c`: read `METHOD_HOOK` of the frame's method; 0 is `EXIT(BDJ_EXIT_HOOK, 0, 0)` as now. Otherwise check the table (`c_params`' checks against `METHOD_HOOK_PARAMS`), call the twin with the address of the frame's locals, count the answer, and: done → `pc = next_pc`, budget charged `work / 8`; bytecode → take the goto (`pc += S2(pc + 1)`); leave → `EXIT_HOOK`.

- [ ] **Step 5: `consumer.c`.** `bdj_hook_set_pixels` does, in this order and writing nothing until the last:
  1. read locals 0 to 10; the receiver's class is exactly `CONSUMER_CLASS`; `backBuffer` is a live `int[]`, the pixels array a live `int[]` (or `byte[]`, not `boolean[]`) by the tests `pixels.c`'s kernels make; the model's class exactly the `DIRECT_CLASS` word and `bdj_call_direct_get_rgb`'s field tests pass (share that code; do not copy it);
  2. the hook's bounds loop over every remaining row, in 64-bit sums, exactly `setPixelsHook`'s conditions;
  3. the rows, by `pixels.c`'s direct loop, with `convertInC`'s stepping; `*work` the pixels written;
  4. locals 9 and 10 as `convertInC` leaves them, `*next_pc` the `EXIT_PC` word.
  Anything else is leave. Add the file to the wasm build's and the native host's source lists, and both `NOTICE`s.

- [ ] **Step 6: Build and run.** `npm run wasm:build:bdj`, then `BDJ_NATIVE=1 npx vitest run tests/bdj/hook-twins.test.ts tests/bdj/native-layout.test.ts tests/bdj/native-check-module.test.ts`. Expected: PASS, the `IndexColorModel` cases still served by TypeScript (`left`).

- [ ] **Step 7: The suites.** `npx vitest run packages/bdj tests/bdj` plain, `BDJ_NATIVE=1`, `BDJ_VERIFY=count BDJ_NATIVE=1`, and `BDJ_GC_STRESS=1 BDJ_NATIVE=1 … --testTimeout=120000`; `npm run licence-check`. Expected: all PASS.

- [ ] **Step 8: Measure.** `ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B` and `disc BDJ_DISC_A`, three runs each on this commit and on its parent (a `TMPDIR` per checkout). Expected: plane hashes equal; the `setPixels` `HOOK` exits of the change fall from 3,346 to those left, and the change's `HOOK` time falls by about 20 ms. If the exits do not fall, find out why before going on; if they fall and the time does not, record it and stop the plan after this task (a ruling in the ledger).

- [ ] **Step 9: Commit.** `feat(bdj): setPixels' rows through a DirectColorModel finished inside the C loop`

### Task 3: `setPixels` through an `IndexColorModel`

**Files:**
- Modify: `packages/bdj/native/layout.json` (three more parameter words: `INDEX_CLASS`, `INDEX_RGB`, `INDEX_PIXEL_MASK`), `packages/bdj/native/consumer.c`, `packages/bdj/src/jvm/natives/intrinsics/image.ts`
- Test: `tests/bdj/hook-twins.test.ts`

**Interfaces:**
- Consumes: Task 2's `bdj_hook_set_pixels` and parameter table.

- [ ] **Step 1: Failing assertion:** after the `IndexColorModel` cases, `done` rose for both hooks; after a model whose `pixel_mask` is negative or not below `rgb.length`, or whose `rgb` is null, `left` rose instead.
- [ ] **Step 2: Run.** Expected: FAIL (`done` unchanged).
- [ ] **Step 3: Implement:** the model's class exactly `INDEX_CLASS`; `rgb` a live `int[]`; `0 <= pixel_mask < rgb.length` (`pixelKernel`'s test); rows by `pixels.c`'s indexed loop.
- [ ] **Step 4: Build and run** as Task 2 steps 6 and 7. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(bdj): setPixels' rows through an IndexColorModel finished inside the C loop`

### Task 4: Measure and record

**Files:**
- Modify: `tools/bdj-bench/native-host/disc-bench.ts` (the hook counts beside `cCalls` in a snapshot), `docs/superpowers/specs/2026-12-19-bdj-loop-hooks-in-c-design.md` (Status, a Measured section), `CLAUDE.md` (the feature row)

- [ ] **Step 1:** print `hookCounts()` in the bench's result beside `cCalls`.
- [ ] **Step 2:** both discs, three runs each, branch against main, machine quiet (`uptime` under 2): plane hashes, the change's and the start-up's `HOOK` exits and time by method, Java time. Record the medians in the spec.
- [ ] **Step 3:** `npm run typecheck`, `npm run devsite:model`, `npm test`. Expected: PASS.
- [ ] **Step 4: Commit.** `docs(bdj): image rows in the C loop, built and measured`

The owner's afterwards: the library check's `--native` variant, the television, and the ruling on step 2.
