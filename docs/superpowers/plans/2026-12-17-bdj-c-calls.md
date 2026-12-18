# BD-J: calls the C loop serves itself — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The C interpreter loop finishes the hottest handed-back calls (drawing, CRC, inflate, small class-library routines) without leaving C, each beside a TypeScript twin that stays the definition.

**Architecture:** The loop's existing per-method call number (`METHOD_C_CALL`) and its `switch` (`c_call` in `packages/bdj/native/loop.c`) are widened: arguments are read in place in the values area, a result may take two slots, and a third answer enters the method's own bytecode. Field offsets and class ids a call needs come from a parameter table written per JVM by `tables.ts` and named by a new method-record word. Every call is counted so the bench can show what moved.

**Tech Stack:** C (freestanding clang to `bdj.wasm`, built in Docker by `npm run wasm:build:bdj`), TypeScript, Vitest, the native check (`npm run bdj-native:check`).

**Spec:** `docs/superpowers/specs/2026-12-17-bdj-c-calls-design.md`. Read it whole before any task; section 5.2 is binding on every C call.

## Global Constraints

- A C call never throws and never blocks. Whatever would throw, block, load a class or need more than section 5.2 allows is answered **leave**, with nothing changed.
- Every reference is tested (`BDJ_REF_OK` and a live class record) before anything is read through it; every index and length is tested against its array. The class test is exactly the TypeScript twin's (exact class, or assignable to the declaring class, and never a subclass that overrides a method the call stands in for).
- Allocation: `bdj_alloc` only, at most once per call, after every check, and the object is stored where the call puts it before the call returns.
- A call charges its work to the budget as the existing calls do (`work >> 3`).
- A synchronized method never gets a call number. Only boot-jar methods get one (`cCallOf` as it stands).
- No call through a function pointer in the module; `check-module.mjs` is not loosened. No recursion. Every function's frame stays under 1,024 bytes.
- `packages/bdj/native/layout.json` is the one source of every offset and number: change it, then `npm run bdj-native:layout`; never edit `layout.h` or `src/jvm/native/layout.ts` by hand. `bdj.wasm` and `bdj.wasm.sha256` are rebuilt only with `npm run wasm:build:bdj` and committed with the C that changed them.
- Licence: C for a routine whose TypeScript is in `packages/bdj-classlib/intrinsics` is written from what the Java method is documented to do and its observable results. The implementer does **not** open that TypeScript file or any OpenJDK source for the routine; the behaviour is taken from this plan, the Java SE API documentation's statement of the method, and from running the twin through tests. New C files carry `SPDX-License-Identifier: LGPL-3.0-or-later`. The drawing calls' C goes in `packages/bdj/native/draw.c` (LGPL-2.1-or-later, ported from libbluray, already listed in the NOTICE). Never copy HotSpot, GNU Classpath or JamVM.
- No defensive check is removed from TypeScript. The TypeScript twin of every call stays and is unchanged in behaviour.
- The repo is public: no real title, series, film or disc name anywhere. Local discs are `BDJ_DISC_A` and `BDJ_DISC_B`; only class-library names, counts and timings are written down; the disc's own code is one bucket, "disc code".
- Documentation standard: every export has a doc comment; no comment names planning history (task, step or ruling numbers). After changing `packages/*/src` run `npm run devsite:model` before `npm test`.
- Commit messages are plain statements of what changed (`feat(bdj): …`, `test(bdj): …`).

## Review Focus

- A class id reused after a JVM closes: a method record of a second JVM must never read a parameter table the first JVM wrote. Test in Task 3 (two JVMs in turn on one block, different field layouts through a stand-in class).
- A receiver whose class is a subclass with its own fields or an overriding method (a `Color` with its own `getRGB`, a `ByteArrayInputStream` subclass): the C call must answer as the twin does, which is usually **leave**. Tests in Tasks 4, 5 and 9.
- A checksum or `getTotalOut` asked of an `Inflater` right after a C-served `inflateBytes`, and a `reset` or `end` between two calls. Test in Task 6.
- A refused allocation (no room on the fast path) in a one-allocation call leaves the heap, the receiver and the allocator's counters as they were. Test in Task 10 with `failTableAllocation`'s sibling for heap room, or a block filled to the brim.
- A call made with the dirty area's or the stream's monitor held by another thread. Tests in Tasks 4 and 9: the answer is **leave** and TypeScript then does what it does today.

---

## Shared patterns (every task that adds a call uses these)

**Adding a call number.** (1) an entry in `layout.json`'s "C calls" group whose doc states the easy cases exactly, then `npm run bdj-native:layout`; (2) a case in `c_call`; (3) an entry in `C_CALLS` in `packages/bdj/src/jvm/native/tables.ts`; (4) `npm run wasm:build:bdj`.

**Tests for a call.** In `tests/bdj/native-differential.test.ts`, inside `describe('calls the loop finishes itself (METHOD_C_CALL)')`: build callers by hand as the existing blocks do, run them with `sameInBothModes` over seeded random and edge inputs (results, heap effects and exceptions equal on both interpreters), and assert with `callsIn(...)` that each easy case makes no `EXIT_CALL` and each left case makes one. In `tools/bdj-native/native-check.c` `check_c_calls`: forged arguments (a dead reference, a reference past `HEAP_TOP`, a wrong class, an index or length outside the array, a parameter table of 0) must be left with the block untouched and nothing read at or past `HEAP_TOP`. In `tests/bdj/native-arguments.test.ts`: the same forged values through the real loop. In `packages/bdj/src/jvm/native/tables.test.ts`: the record's number (boot-jar method yes, same-named class of another loader no, synchronized no) and its parameter table.

**Gate for a task** (run all, read the output):

```
npm run bdj-native:layout && npm run wasm:build:bdj
npm run bdj-native:check
npx vitest run tests/bdj/native-differential.test.ts tests/bdj/native-arguments.test.ts tests/bdj/native-layout.test.ts packages/bdj/src/jvm/native
BDJ_NATIVE=1 npx vitest run tests/bdj packages/bdj
npm run typecheck && npm run devsite:model && npx vitest run tests/documentation.test.ts
```

Expected: every command exits 0; the `BDJ_NATIVE=1` run reports the same pass and skip counts as before the task (2,136 passed, 9 skipped at the start of the stage, plus the tests the stage adds).

**Measuring a step** (Tasks 2, 4, 5, 6, 7, 9, 10 end with it; the host must be quiet, and nothing but timings, counts and class-library names is written down):

```
ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_A
ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B
```

Record in the task's report: `javaMs`, the `CALL` exits and ms, and the C-call counts of the calls the task added, for A start-up, B start-up and B's change. The baseline is in the spec's section 1.

---

### Task 1: The convention, the counters, and the bench printing them

**Files:**
- Modify: `packages/bdj/native/layout.json` (C calls group: `C_CALL_COUNT`, the answers), `packages/bdj/native/loop.c` (`c_call`, the `invoke:` block), `packages/bdj/native/exports.c`, `packages/bdj/src/jvm/native/module.ts`, `packages/bdj/src/jvm/native/kernels.ts`, `tools/bdj-bench/native-host/disc-bench.ts` (and `native-module.ts` if it lists exports)
- Test: `tests/bdj/native-differential.test.ts`, `tools/bdj-native/native-check.c`, `tests/bdj/native-kernels.test.ts`

**Interfaces:**
- Produces (C, `loop.c`): `static int c_call(uint32_t which, uint32_t cm, uint32_t caller, uint32_t args, uint32_t first, uint32_t top, uint32_t *work)` where `args` is the block address of the call's first argument slot (8 bytes a slot, low word then high word as `RAW` reads them). Answers `BDJ_C_LEAVE` (0), `BDJ_C_DONE` (1), `BDJ_C_BYTECODE` (2), named in `layout.json`. On `BDJ_C_DONE` the result is already written at `args` (one slot, or two for a long or double laid out as a native's two-slot result is), and the loop sets `sp` to the arguments' base plus the method's result slots.
- Produces (C export): `uint32_t bdj_c_call_count(uint32_t which, uint32_t answer)` — how many times call `which` has answered `answer` since the module was instantiated; 0 for a number or answer out of range. Counters are a static array `[BDJ_C_CALL_COUNT][3]` of `uint32_t`.
- Produces (TypeScript, `kernels.ts`): `cCallCounts(): ReadonlyMap<string, { done: number; left: number; bytecode: number }>` keyed by the `C_CALL_` name without its prefix, lower-cased (`'arraycopy'`, `'string_char_at'`), built from `layout.ts`'s names; and `layout.json` gains `C_CALL_COUNT` (one more than the highest number), which `gen-layout.ts` must keep in step (a test in `tests/bdj/native-layout.test.ts` asserts it equals the highest `C_CALL_` value plus one).
- Produces (bench): each window of `RESULT {…}` gains `cCalls`: `{ [name]: { done, left, bytecode } }` holding the counts' change over that window, zero rows left out.

- [ ] **Step 1: Failing tests.** In `native-differential.test.ts`: `it('counts the calls it finishes and the calls it leaves')` — after `at2(1)` (an easy `charAt`) `cCallCounts().get('string_char_at')!.done` has grown by 1 and `left` by 0; after `at2(3)` (out of range) `left` has grown by 1. A second test: a static method taking eight int arguments that calls `Math.max` on the last two still answers correctly (the six-slot limit is gone for calls whose own arguments are fewer; this pins that reading in place uses the callee's base, not the caller's). In `tests/bdj/native-layout.test.ts`: `C_CALL_COUNT` is the highest call number plus one.
- [ ] **Step 2: Run them.** `npx vitest run tests/bdj/native-differential.test.ts -t "counts the calls" ; npx vitest run tests/bdj/native-layout.test.ts`. Expected: FAIL (`cCallCounts` is not exported; `C_CALL_COUNT` undefined).
- [ ] **Step 3: Layout.** Add `C_CALL_COUNT`, `C_LEAVE`, `C_DONE`, `C_BYTECODE` to `layout.json`; `npm run bdj-native:layout`.
- [ ] **Step 4: `c_call` on the new convention.** Rewrite its twenty cases to read arguments at `args` and write results at `args`; remove the `nargs <= 6` limit and the copy in the `invoke:` block; count each answer. `BDJ_C_BYTECODE` is defined but no case answers it yet, and the loop treats it as `BDJ_C_LEAVE` until Task 7. No case's easy cases change.
- [ ] **Step 5: The export, its wrapper and `cCallCounts`.** `exports.c`, `module.ts` (`EXPORTS` and `NativeModule`), `kernels.ts`.
- [ ] **Step 6: The bench.** `disc-bench.ts` snapshots `cCallCounts()` at each window's edges and prints `cCalls`.
- [ ] **Step 7: `native-check.c`.** `check_c_calls` calls on the new signature; add a forged `args` case for `arraycopy` whose slots hold references past `HEAP_TOP`.
- [ ] **Step 8: The gate** (above). Expected: all pass; the twenty calls' existing `callsIn` assertions unchanged.
- [ ] **Step 9: Measure both discs.** Expected: `javaMs` and `CALL` exits within run-to-run noise of the baseline (no new call yet); `cCalls` rows present for the existing calls.
- [ ] **Step 10: Commit.** `feat(bdj): C calls read their arguments in place and are counted`

### Task 2: The two CRC calls

**Files:**
- Modify: `layout.json`, `loop.c`, `tables.ts`, `packages/bdj/native/streams.c` only if `bdj_crc32`'s kernel needs a form callable from the loop (a `static inline` or plain function in a header both include; no pointer)
- Test: the shared pattern's files

**Interfaces:**
- Produces: `C_CALL_CRC32_UPDATE_BYTES` for `java/util/zip/CRC32.updateBytes(I[BII)I` (native: `native: true`) and `C_CALL_PNG_UPDATE_CRC` for `sun/awt/image/PNGImageDecoder.update_crc(I[BII)I` (intrinsic). Arguments in both: the running value, a byte array, an offset, a length.
- Behaviour, `CRC32.updateBytes(crc, b, off, len)`: the standard CRC-32 (polynomial 0xEDB88320, reflected) of `b[off .. off+len)` continued from `crc`, where `crc` and the result are the finished values `java.util.zip.CRC32.getValue` reports (pre- and post-inverted inside). **Done** when `b` is a live `byte[]`, `off >= 0`, `len >= 0` and `off + len <= b.length` (computed without overflow); otherwise **leave**. Work: `len`.
- Behaviour, `update_crc(crc, buf, off, len)`: the raw running register form PNG decoders use (no inversion on entry or exit; the caller starts from 0xFFFFFFFF and inverts at the end). Same argument tests. Confirm which form each twin uses by test, not by reading `packages/bdj-classlib`: the differential test in Step 1 is the specification.

- [ ] **Step 1: Failing tests.** Differential block `'CRC-32 over a byte array'`: both methods over seeded random arrays (lengths 0, 1, 7, 8, 9, 4096), every `off`/`len` edge (`off == length`, `len == 0`, `off + len == length`), a continued value across two calls equal to one call over the whole, and the bad cases (`null`, negative `off`, negative `len`, `off + len` past the end, `off + len` overflowing int) — equal on both interpreters. `callsIn` false for the good cases, true for the bad. `tables.test.ts`: both methods get their numbers. Forged arguments in `native-check.c` and `native-arguments.test.ts`.
- [ ] **Step 2: Run.** Expected: FAIL on the `callsIn` false assertions (the calls still exit).
- [ ] **Step 3: Implement** the two cases on the CRC kernel `bdj_crc32` already implements.
- [ ] **Step 4: The gate.** Expected: pass.
- [ ] **Step 5: Measure.** Expected: `crc32_update_bytes` and `png_update_crc` `done` counts near the baseline's exit counts for those targets (A start-up: 267 and 119).
- [ ] **Step 6: Commit.** `feat(bdj): CRC32.updateBytes and the PNG decoder's CRC finish in C`

### Task 3: Parameter tables per JVM, with `Rectangle.<init>(IIII)` as the first user

**Files:**
- Modify: `layout.json` (method record: `METHOD_C_PARAMS` at offset 60, `METHOD_RECORD_BYTES` 64; a new group "C call parameters" with one sub-list of word indexes per call), `packages/bdj/native/tables.h` or `loop.c` (reading a parameter table), `tables.ts` (`CCall.params`, `writeMethodRecord`, `tableClassLinked`, `tableClassInitialised`, `closeTables`, `JvmTables`), `loop.c`
- Test: `tables.test.ts`, `native-differential.test.ts`, `native-check.c`, `native-arguments.test.ts`

**Interfaces:**
- Produces (layout): `METHOD_C_PARAMS` — the address of the method's parameter table, a table object (`tableObject`) of 32-bit words made by the method's own JVM, or 0. Word 0 is the call number the table is for; words from 1 are the call's parameters in the order `layout.json`'s `C_PARAMS_<CALL>_<NAME>` indexes give.
- Produces (C): `static inline uint32_t c_params(uint32_t cm, uint32_t which, uint32_t words, uint32_t first, uint32_t top)` — the table's address when `METHOD_C_PARAMS` is a live table object of at least `words` words whose word 0 is `which`, else 0 (the call then answers **leave**).
- Produces (TypeScript): `CCall` gains `params?: (find: ParamFinder) => readonly number[] | undefined`, where `ParamFinder` is `{ field(className: string, name: string, desc: string): number | undefined; classId(className: string): number | undefined; initialised(className: string): boolean }` resolving against the boot loader's classes of the method's JVM (`field` answers the byte offset in an instance as `stringFieldsOf` computes one; undefined when the class is not linked yet or has no such instance field). A resolver that answers `undefined` leaves the method's number 0 and notes it in `JvmTables.waitingCCalls`; `tableClassLinked` and `tableClassInitialised` of any boot class retry the JVM's waiting calls. `JvmTables` keeps `cParams: Map<number, number>` (call number → table address) so methods sharing a number share a table; `closeTables` clears it and the records' words.
- Produces: `C_CALL_RECTANGLE_INIT` for `java/awt/Rectangle.<init>(IIII)V`; parameters: byte offsets of `x`, `y`, `width`, `height` (all `I`), and `java/awt/Rectangle`'s class id.
- Behaviour, `new Rectangle(x, y, width, height)`: stores the four ints in the receiver's fields. **Done** when the receiver is a live object whose class is assignable to the parameter class id (a subclass's constructor reaches this one through `super`), else **leave**. Work: 4.

- [ ] **Step 1: Failing tests.** `tables.test.ts`: (a) `Rectangle.<init>(IIII)V` of a JVM with the class library has the number and a parameter table whose words equal the fields' offsets from `object.ts`; (b) before `java/awt/Rectangle` is linked a method that would wait has number 0 and gets it at link (use a stand-in through `Loader.defineLibraryClass` if the real order cannot be staged); (c) **the reuse case from Review Focus**: open a JVM, note the parameter table's address and the method id, dispose it, open a second JVM on the same block whose stand-in `java/awt/Rectangle` declares its fields in another order — the second JVM's record names a table with the second layout, and the first table's address is not named by any live record. Differential block `'Rectangle(int,int,int,int)'`: values including `INT_MIN`/`INT_MAX`, a subclass instance, equal fields on both interpreters, `callsIn` false. Forged: a receiver that is a `byte[]`, a dead receiver, `METHOD_C_PARAMS` 0, a parameter table whose word 0 is another call's number — all **leave**, block untouched.
- [ ] **Step 2: Run.** Expected: FAIL (`METHOD_C_PARAMS` undefined; `callsIn` true).
- [ ] **Step 3: Layout and tables.** Add the word and the group; `npm run bdj-native:layout`; implement the resolver, the waiting, the sharing and the clearing.
- [ ] **Step 4: `c_params` and the case.**
- [ ] **Step 5: The gate**, then `BDJ_GC_STRESS=1 npx vitest run packages/bdj/src/jvm/native tests/bdj/native-differential.test.ts --testTimeout=120000` (the parameter tables are new kept objects). Expected: pass.
- [ ] **Step 6: Commit.** `feat(bdj): C calls read their classes' fields from a table each JVM writes`

### Task 4: `BDGraphicsBase.drawSpanN(IIII)`

**Files:**
- Modify: `layout.json`, `packages/bdj/native/draw.c` (the call's body, beside `bdj_fill`), a declaration `loop.c` can call directly, `loop.c`, `tables.ts`
- Read first: `packages/bdj/src/jvm/natives/intrinsics/graphics.ts` (`drawSpanColor` and what it calls in this package — it is LGPL and is the twin) and `intrinsics/common.ts` `monitorFree`. Do **not** open `packages/bdj-classlib/intrinsics/rectangle.ts`.
- Test: the shared pattern's files

**Interfaces:**
- Produces: `C_CALL_DRAW_SPAN` for `java/awt/BDGraphicsBase.drawSpanN(IIII)V`; `uint32_t bdj_call_draw_span(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work)` in `draw.c` answering `BDJ_C_DONE` or `BDJ_C_LEAVE`.
- Parameters: every field offset and class id the twin reads, named after the Java fields (the graphics object's, its dirty area's, the composite's, the colour's, the clip rectangle's), and the class ids its class tests need. The receiver test is "assignable to `java/awt/BDGraphicsBase`", as the twin's.
- Behaviour: exactly the twin's. The rectangle clip is the intersection of two axis-aligned rectangles given as `x, y, width, height`: the result's left and top are the larger of the two, its right and bottom the smaller of the two computed in 64-bit so no int overflows, and it is empty when right <= left or bottom <= top. Every case the twin declines or handles by a slower path (a composite or colour of a class the twin does not take, a colour class that is not exactly `java/awt/Color`, a held monitor on the dirty area, a null or foreign back buffer) is **leave**. The dirty area's monitor is free when the object has no monitor entry, or its entry's `MONITOR_OWNER` is 0 or this thread's token, and `MONITOR_QUEUED` is clear — read through `monitor_entry`'s back-pointer check as the loop's own monitor code does. Work: the pixels filled.

- [ ] **Step 1: Failing tests.** Differential block `'drawSpanN(x, y, length, colour)'` on a graphics object over a small back buffer (reuse the set-up `tests/bdj/intrinsics.test.ts` uses for the twin): seeded random spans, spans wholly and partly outside the clip and the buffer, zero and negative lengths, coordinates at `INT_MIN`/`INT_MAX`, each composite rule the twin takes and one it does not, a `Color` subclass overriding `getRGB`, and **the dirty area's monitor held by another thread** (Review Focus) — pixels, dirty area fields and results equal on both interpreters; `callsIn` false for the taken cases and true for the declined ones. Forged arguments through `native-check.c` and `native-arguments.test.ts`, including a back buffer reference that is an `int[]` shorter than width × height says.
- [ ] **Step 2: Run.** Expected: FAIL on `callsIn` false.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: The gate**, plus `npm run licence-check` and `LOCAL_DISCS=1 npx vitest run tests/local -t bdj` if `fixtures/local` is present (the discs' replays against their goldens; skip-count unchanged otherwise). Expected: pass.
- [ ] **Step 5: Measure.** Expected: `draw_span` `done` near 27,928 in A's start-up; A's start-up `CALL` ms down by something under 228.
- [ ] **Step 6: Commit.** `feat(bdj): drawSpanN(IIII) finishes in C`

### Task 5: `BDGraphicsBase.drawImageN`

**Files:** as Task 4 (`draw.c`, `loop.c`, `layout.json`, `tables.ts`); read `intrinsics/graphics.ts` `drawImageN`'s twin.

**Interfaces:**
- Produces: `C_CALL_DRAW_IMAGE` for `java/awt/BDGraphicsBase.drawImageN(Ljava/awt/Image;IIIIIIIIZZLjava/awt/Color;Ljava/awt/image/ImageObserver;)Z` (14 argument slots); `bdj_call_draw_image(...)` in `draw.c` with the same shape as `bdj_call_draw_span`. Result: the boolean the twin returns.
- Behaviour: exactly the twin's taken paths over `bdj_blend`; every path the twin declines, and any path the builder judges too rare to be worth its C (state it in the entry's doc and in the report), is **leave**. If the taken paths together need a rule of the spec's 5.2 bent, the call is dropped and the report says why.

- [ ] **Step 1: Failing tests.** Differential block `'drawImageN'`: unscaled and scaled, flipped, with and without a background colour, source and destination rectangles partly outside, an image whose buffer is null, an image of a class the twin does not take, a held dirty-area monitor; pixels and result equal; `callsIn` per case. Forged arguments.
- [ ] **Step 2: Run.** Expected: FAIL on `callsIn` false.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: The gate** (with the licence check and local replays as Task 4).
- [ ] **Step 5: Measure.** Expected: `draw_image` `done` near 244 in A's start-up.
- [ ] **Step 6: Commit.** `feat(bdj): drawImageN finishes in C`

### Task 6: `Inflater.inflateBytes` once its stream is open

**Files:**
- Modify: `packages/bdj/native/streams.c`, `layout.json` (a stream table in the block if one is needed, the call number, its parameters), `packages/bdj/src/jvm/native/streams.ts`, `packages/bdj/src/jvm/natives/zip.ts`, `loop.c`, `tables.ts`
- Test: `tests/bdj/native-natives.test.ts`, the shared pattern's files

**Interfaces:**
- Produces: `C_CALL_INFLATE_BYTES` for `java/util/zip/Inflater.inflateBytes(J[BII)I`. Parameters: the `Inflater` fields the native reads and writes (`buf`, `off`, `len`, `finished`, `needDict`) and its class id.
- The state moves: the Java long an `Inflater` holds names its C stream directly (an index into the module's stream table, tagged so a stale or forged value names nothing), and the running checksum and totals are read from the stream's own state by `getAdler`, `getBytesRead`, `getBytesWritten`, `reset`, `setDictionary` and `end` through exports. The TypeScript map from handle to stream goes away; nothing is kept twice. The entry records which JVM opened it, and a call from another JVM's `Inflater` is **leave**.
- Behaviour: **done** only when the stream is open, the receiver and arrays pass their tests, and zlib answers `Z_OK`, `Z_STREAM_END` or `Z_BUF_ERROR` with the meaning the twin gives them; the fields are then stored and the count of bytes written returned. A needed dictionary, a data error, a memory error and a stream not yet open are **leave** with the stream and the fields as they were (so the twin, run next, sees the same input: the C call must not have consumed any when it leaves — check the cases that can fail before calling `inflate`, and for a failure only `inflate` can find, leave the error in the stream's state for the twin to report without inflating again; state which in the report). Work: bytes read plus bytes written.
- **Drop rule (spec 5.3 step 3):** if the state cannot be kept once, or a failing `inflate` cannot be handed to the twin without running it twice, stop, restore the files, and report DONE_WITH_CONCERNS "inflate dropped" with the reason. The stage continues without it.

- [ ] **Step 1: Failing tests.** `native-natives.test.ts` / differential block `'Inflater.inflate'`: seeded deflate streams (stored, fixed, dynamic; with and without a zlib header) inflated in output chunks of 1, 7 and 4096 bytes and input chunks of 1, 5 and all; **`getAdler`, `getTotalIn`, `getTotalOut` after every call, `reset` between two streams, `end` then a further call** (Review Focus); a truncated stream; a corrupt stream (`DataFormatException` with the same message on both interpreters); a preset dictionary; two `Inflater`s interleaved. `callsIn` false for calls after the first on a good stream. Forged: a handle of 0, a stale handle after `end`, a handle another JVM opened, `off`/`len` outside `buf`.
- [ ] **Step 2: Run.** Expected: FAIL on `callsIn` false.
- [ ] **Step 3: Move the state** (TypeScript natives read the stream's state through exports; all existing zip tests still pass on the TypeScript interpreter and with `BDJ_NATIVE=1` before any C call exists). Commit: `refactor(bdj): an Inflater's stream state is kept once, in the C stream`
- [ ] **Step 4: The call.**
- [ ] **Step 5: The gate**, plus `BDJ_GC_STRESS=1 npx vitest run tests/bdj/native-natives.test.ts packages/bdj/src/jvm/natives --testTimeout=120000`. Expected: pass.
- [ ] **Step 6: Measure.** Expected: `inflate_bytes` `done` near 26,817 in A's start-up.
- [ ] **Step 7: Commit.** `feat(bdj): Inflater.inflateBytes finishes in C once its stream is open`

### Task 7: The run-the-bytecode answer

**Files:**
- Modify: `loop.c` (`invoke:` block; the cases of `C_CALL_APPEND_STRING`, `C_CALL_HASHMAP_HASH`, `C_CALL_STRING_FROM_CHARS`), `layout.json` (those entries' docs)
- Read first: `packages/bdj/src/jvm/native/driver.ts` `callIntrinsic` and `callMethod` (what happens after an intrinsic declines), and `intrinsics/strings.ts` for `append` and `String.<init>([CII)V`'s decline conditions. For `HashMap.hash`, take the condition from the `layout.json` entry's doc and confirm by test.
- Test: `native-differential.test.ts`, `native-check.c`

**Interfaces:**
- Consumes: `BDJ_C_BYTECODE` from Task 1.
- Produces: in the `invoke:` block, an answer of `BDJ_C_BYTECODE` continues at the ordinary frame push when the method's `METHOD_CODE` is not 0 and its flags have none of `NATIVE`, `ABSTRACT`, `CODE_REJECTED`, `SYNCHRONIZED`; otherwise it is treated as `BDJ_C_LEAVE`. Nothing else about the frame push changes (depth and area limits as for a plain method).
- A case answers `BDJ_C_BYTECODE` only where the TypeScript intrinsic's own answer in exactly that case is to decline: `append` when the builder must grow or the argument is null; `HashMap.hash` when the key is neither null nor a boot `String`; `String.<init>([CII)V` for the cases its entry names. Each entry's doc in `layout.json` says so. Cases the twin serves but C does not stay `BDJ_C_LEAVE`.

- [ ] **Step 1: Failing tests.** Differential block `'a call C hands to the method's own bytecode'`: an `append` that must grow (twice in a row, so the second finds the code written), `HashMap.hash` of an `Integer` and of an object whose `hashCode` throws, `new String(chars, 0, 0)`; results and exceptions equal on both interpreters; `callsIn` false once the method's code has been written (true on its first call is allowed: assert the second call), and `cCallCounts()` shows `bytecode` growing. A method whose code is rejected or not yet written still exits (assert `callsIn` true on a first call).
- [ ] **Step 2: Run.** Expected: FAIL (`callsIn` true on the second call).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: The gate**, plus `BDJ_NATIVE=1 BDJ_VERIFY=count npx vitest run tests/bdj packages/bdj`. Expected: pass.
- [ ] **Step 5: Measure.** Expected: `append_string`, `hashmap_hash` `bytecode` counts in the thousands on both discs; their `CALL` exits near zero.
- [ ] **Step 6: Commit.** `feat(bdj): a C call can hand a call to the method's own bytecode`

### Task 8: The no-allocation set, arithmetic and strings

**Files:**
- Create: `packages/bdj/native/calls.c` and `calls.h` (LGPL-3.0-or-later; a header comment saying each routine is written from the method's documented behaviour and published algorithms, not from the class library's code), wired into `build.sh` and `tools/bdj-native/native-check.sh`
- Modify: `layout.json`, `loop.c`, `tables.ts`, `packages/bdj/native/NOTICE` (the same statement)
- Test: the shared pattern's files

**Interfaces — each call's behaviour is specified here; the implementer does not open `packages/bdj-classlib/intrinsics`:**
- `C_CALL_TABLE_SIZE_FOR`, `java/util/HashMap.tableSizeFor(I)I` (static): the smallest power of two >= `cap`, 1 when `cap <= 1`, and 2^30 when `cap` > 2^30. Always **done**.
- `C_CALL_LOWER_CASE_HASH`, `sun/misc/ASCIICaseInsensitiveComparator.lowerCaseHashCode(Ljava/lang/String;)I` (static): `h = 31*h + lower(c)` over the string's chars from 0, where `lower` maps `'A'..'Z'` to `'a'..'z'` and leaves every other char. **Done** for a live boot `String` with a `char[]` value; null and anything else **leave**. It does not cache.
- `C_CALL_NAME_IS_VALID`, `java/util/jar/Attributes$Name.isValid(Ljava/lang/String;)Z` (static): true when the length is 1 to 70 and every char is an ASCII letter, digit, `_` or `-`. Same reference tests.
- `C_CALL_NORMALIZE`, `java/io/UnixFileSystem.normalize(Ljava/lang/String;)Ljava/lang/String;`: **done**, returning the argument, when the path has no two adjacent `/` and does not end in `/` unless it is exactly `"/"` (the empty string is returned as it is); any other path **leave**.
- `C_CALL_PARSE_INT`, `java/lang/Integer.parseInt(Ljava/lang/String;I)I` (static): **done** only for radix 10, length 1 to 9 after an optional single leading `-`, every remaining char `'0'..'9'`, at least one digit; the value. Everything else (`+`, other radixes, longer inputs, non-ASCII digits, null) **leave**. `needs`: whatever the twin's class-readiness test names (read `intrinsics/strings.ts`, which is this package's).
- `C_CALL_BIG_MUL_ADD`, `java/math/BigInteger.mulAdd([I[IIII)I` (static; `out, in, offset, len, k`): for `j` from `len-1` down to 0, with `offset' = out.length - offset - 1` stepping down: `product = (in[j] as unsigned) * (k as unsigned) + (out[offset'] as unsigned) + carry`; `out[offset'--] = low 32 bits`; `carry = high 32 bits`; returns the final carry. **Done** when both arrays are live `int[]`, `len >= 0`, `len <= in.length`, and every `out` index touched is inside `out`; else **leave**.
- `C_CALL_BIG_ADD_ONE`, `java/math/BigInteger.addOne([IIII)I` (static; `a, offset, mlen, carry`): `offset' = a.length - 1 - mlen - offset`; `t = unsigned(a[offset']) + unsigned(carry)`; store the low word; if no carry out return 0; then while `--mlen >= 0`: if `--offset' < 0` return 1; `a[offset']++`; if it is not 0 return 0; finally return 1. **Done** when `a` is a live `int[]` and the first index is inside it; else **leave**.
- `C_CALL_BIG_DESTRUCTIVE_MUL_ADD`, `java/math/BigInteger.destructiveMulAdd([III)V` (static; `x, y, z`): multiply the big-endian magnitude `x` in place by `y` (unsigned) and add `z` (unsigned), dropping overflow past the top word. **Done** for a live `int[]`.
- `C_CALL_B2I_BIG`, `sun/security/provider/ByteArrayAccess.b2iBig([BI[III)V` (static; `in, inOfs, out, outOfs, len`): for each 4 bytes of `in` from `inOfs`, `len` bytes in all (a multiple of 4), store the big-endian int at `out[outOfs++]`. **Done** when both arrays are live of their kinds, `len >= 0`, `len % 4 == 0` and both spans are inside; else **leave**.
- `C_CALL_SHA_COMPRESS`, `sun/security/provider/SHA.implCompress0([BI)V`: one SHA-1 block (FIPS 180-4) over `buf[ofs .. ofs+64)` into the receiver's `state` (`int[5]`), using its `W` (`int[80]`) as the schedule, which is left holding the schedule as the bytecode leaves it. Parameters: `state` and `W` offsets and `sun/security/provider/SHA`'s class id; receiver test "exactly that class". **Done** when everything is live, of its kind and in range; else **leave**.
- Work for each: the elements read or written.

- [ ] **Step 1: Failing tests.** One differential block per call with seeded random and edge inputs (for `parseInt`: `"0"`, `"-0"`, `"-"`, `""`, `"+1"`, `"2147483647"` — nine digits is the C limit so this one is left — `"999999999"`, `"-999999999"`, `"１"`, radix 16; for the `BigInteger` calls: zero-length, carries rippling through every word, offsets at both ends; for SHA-1: the FIPS vectors through `MessageDigest` and raw blocks), equal on both interpreters, `callsIn` false for every **done** case and true for every left one. Forged arguments for each.
- [ ] **Step 2: Run.** Expected: FAIL on `callsIn` false.
- [ ] **Step 3: Implement**, one call at a time, each made green before the next.
- [ ] **Step 4: The gate**, plus `npm run licence-check`. Expected: pass.
- [ ] **Step 5: Commit.** `feat(bdj): ten small class-library routines finish in C`

### Task 9: The no-allocation set, fields and streams

**Files:** `calls.c`, `layout.json`, `loop.c`, `tables.ts`; tests as the shared pattern.

**Interfaces — behaviour specified here; `packages/bdj-classlib/intrinsics` is not opened. Where a call's twin is in `packages/bdj/src/jvm/natives` (this package), read it:**
- `C_CALL_ARRAY_LIST_GET`, `java/util/ArrayList.get(I)Ljava/lang/Object;`: parameters `elementData` (`[Ljava/lang/Object;`) and `size` offsets and the class id. **Done**, returning `elementData[index]`, when the receiver's class is exactly `java/util/ArrayList` (a subclass may override), `0 <= index < size` and `index < elementData.length`; else **leave**.
- `C_CALL_DIRECT_GET_RGB`, `java/awt/image/DirectColorModel.getRGB(I)I`: read the twin's observable behaviour by test first (Step 1's differential test over all the colour models the class library builds in the tests is the specification). Parameters: the mask, offset and scale fields `getRed/Green/Blue/Alpha(int)` are documented to use. **Done** only for a receiver of exactly `java/awt/image/DirectColorModel` in the default sRGB, 8 bits a component, non-premultiplied form, where the result is the four components repacked as ARGB with alpha 255 when the model has no alpha mask; every other model **leave**.
- `C_CALL_DIS_READ_INT` and `C_CALL_DIS_READ_UNSIGNED_SHORT`, `java/io/DataInputStream.readInt()I` and `readUnsignedShort()I`: parameters `FilterInputStream.in`, and `java/io/ByteArrayInputStream`'s `buf`, `pos`, `count` and class id. **Done** when the receiver is exactly `java/io/DataInputStream`, its `in` is exactly `java/io/ByteArrayInputStream` (its `read` is synchronized: the stream's monitor must be free as Task 4 defines it), and `count - pos >= 4` (or 2) with the span inside `buf`: the big-endian value, `pos` advanced. Too few bytes (the bytecode throws `EOFException` after consuming what it read), any other stream and a held monitor **leave**.
- `C_CALL_MANIFEST_READ_LINE`, `java/util/jar/Manifest$FastInputStream.readLine([BII)I`: copies bytes from the stream's buffer into `b[off .. off+len)` up to and including the first `\n` or until `len` bytes, returning the count. Parameters: `buf`, `count`, `pos` and the class id. **Done** only when the line's end (a `\n`) or `len` bytes are found inside the bytes already buffered (`pos .. count`), with `off`/`len` inside `b`; if the buffer runs out first (a refill, which reads the underlying stream) **leave** with nothing copied.
- `C_CALL_UNSAFE_CAS_LONG`, `sun/misc/Unsafe.compareAndSwapLong(Ljava/lang/Object;JJJ)Z` (native, 8 argument slots; twin in `natives/unsafe.ts`): as `C_CALL_UNSAFE_CAS_OBJECT`'s rules — the caller's class has `CLASS_IS_LIBRARY`, the object is live and not an array, the offset is that of an instance field slot inside the object — compare the 64-bit slot with `expected` and store `x` when equal; the boolean. A long array, a null object (off-heap memory, kept in TypeScript) and anything else **leave**. The field's type cannot be checked from the record; state in the entry's doc exactly what the twin checks and check no less; if the twin checks the field's descriptor and C cannot, the call is dropped.
- `C_CALL_BACK_BUFFER_CLEAR`, `java/awt/BDRootWindow.isBackBufferClear()Z` (twin in `intrinsics/graphics.ts`): true when every element of the window's back buffer is 0; the twin's reference and class tests. Work: the elements scanned.

- [ ] **Step 1: Failing tests.** One differential block per call, with for the streams: values at each `pos` alignment, exactly enough and one too few bytes, a `DataInputStream` over a non-array stream, **a subclass of `ByteArrayInputStream`** and **the stream's monitor held by another thread** (Review Focus); for `readLine`: lines ending inside the buffer, exactly at `count`, with `\r\n`, longer than `len`, `len` 0, and a line that needs a refill; for the compare-and-swap: equal, unequal, a disc class as the caller. `callsIn` per case. Forged arguments for each.
- [ ] **Step 2: Run.** Expected: FAIL on `callsIn` false.
- [ ] **Step 3: Implement**, one call at a time.
- [ ] **Step 4: The gate**, the licence check, the local replays, and `BDJ_GC_STRESS=1 BDJ_NATIVE=1 npx vitest run tests/bdj packages/bdj --testTimeout=120000`. Expected: pass.
- [ ] **Step 5: Measure** (covers Tasks 8 and 9). Expected: each call's `done` count near its baseline exit count in the recon table (`readInt` 15,903 and `readLine` 12,744 in A's start-up).
- [ ] **Step 6: Commit.** `feat(bdj): stream, list and colour-model reads finish in C`

### Task 10: The one-allocation set

**Files:** `calls.c`, `layout.json`, `loop.c`, `tables.ts`; twins in this package: `intrinsics/strings.ts` (`String.<init>([BIILjava/lang/String;)V`), `intrinsics/lang.ts` (`Arrays.copyOfRange`), `natives/lang.ts` and `heap.ts` (`Object.clone`) — read them. `Rectangle.intersection`'s twin is in `packages/bdj-classlib`: not opened.

**Interfaces:**
- `C_CALL_STRING_FROM_BYTES`, `java/lang/String.<init>([BIILjava/lang/String;)V`: **done** for the charset names the twin serves, compared as the twin compares them, and only for input that is all ASCII (each byte < 0x80: one char a byte, which is the same in every charset the twin serves); the receiver's `value` is a new `char[]` of `length` chars and `hash` stays 0. A byte >= 0x80, a bad range, a null or another charset name, a length of 0 if the twin shares an empty array there, **leave**. `needs`: the classes the twin tests for readiness. The `char[]` class id comes from a parameter.
- `C_CALL_COPY_OF_RANGE_CHARS`, `java/util/Arrays.copyOfRange([CII)[C` (static): a new `char[to - from]` holding `original[from .. min(to, length))`, the rest 0. **Done** when `original` is a live `char[]`, `0 <= from <= length`, `from <= to` and `to - from` fits; else **leave**. `needs`: as the twin.
- `C_CALL_CLONE_ARRAY`, `java/lang/Object.clone()Ljava/lang/Object;` (native): **done** for a live array of any element kind: a new array of the same class and length with the same elements, hash 0, no monitor. A non-array **leave**.
- `C_CALL_RECTANGLE_INTERSECTION`, `java/awt/Rectangle.intersection(Ljava/awt/Rectangle;)Ljava/awt/Rectangle;`: a new `java/awt/Rectangle` holding the intersection as Task 4 defines the clip, except that an empty result keeps the computed `x`, `y` and the (possibly negative) `width`/`height` clamped to `INT_MIN` when the 64-bit difference underflows int — confirm the empty and overflow cases by the differential test, which is the specification. **Done** when the receiver and the argument are exactly `java/awt/Rectangle`; a null argument and subclasses **leave**. The new object's class id is the parameter's, never read from an argument.
- All four: one `bdj_alloc`, after every test; a 0 from it is **leave** with nothing changed.

- [ ] **Step 1: Failing tests.** A differential block per call (strings: empty, ASCII, one byte 0x80 at each position, every charset name the twin serves in each spelling, offsets at the ends; `copyOfRange`: `to` past the length, `from == length`, `from > to`, negative; clone: every primitive array kind, a reference array, a multi-dimensional array, a zero-length array, a non-array `Cloneable`; intersection: disjoint, touching, nested, coordinates near `INT_MIN`/`INT_MAX`). `callsIn` per case. **A refused allocation** (Review Focus): with the block's fast-path room exhausted, the call is left, the receiver's fields and `HEAP_USED`/allocation counters read through the module are unchanged by the C attempt, and the result still equals the TypeScript interpreter's. Under `BDJ_GC_STRESS=1` the new objects survive a collection at the next slice boundary. Forged arguments for each.
- [ ] **Step 2: Run.** Expected: FAIL on `callsIn` false.
- [ ] **Step 3: Implement**, one call at a time.
- [ ] **Step 4: The gate**, the licence check, the local replays, `BDJ_GC_STRESS=1 BDJ_NATIVE=1 npx vitest run tests/bdj packages/bdj --testTimeout=120000`. Expected: pass.
- [ ] **Step 5: Measure.** Expected: `string_from_bytes` `done` near 10,609 in A's start-up (less whatever share is not ASCII).
- [ ] **Step 6: Commit.** `feat(bdj): four calls that allocate once finish in C`

### Task 11: The stage's gates, the final measurement and the documents

**Files:**
- Modify: `docs/superpowers/specs/2026-12-17-bdj-c-calls-design.md` (Status: built; a "Measured" section), `docs/known-issues.md`, `docs/roadmap.md`, `CLAUDE.md` (a row in the spec table; the BD-J paragraph's sentence on the C module if one applies), `packages/bdj/native/NOTICE`

- [ ] **Step 1: Every suite.** `npm run typecheck && npm run licence-check && npm run devsite:model && npm test`; `BDJ_NATIVE=1 npx vitest run tests/bdj packages/bdj`; `BDJ_NATIVE=1 BDJ_VERIFY=count npx vitest run tests/bdj packages/bdj`; `BDJ_GC_STRESS=1 npx vitest run packages/bdj tests/bdj --testTimeout=120000`; `BDJ_GC_STRESS=1 BDJ_NATIVE=1 …` the same; `npm run bdj-native:check`; `npm run build`. Expected: all exit 0.
- [ ] **Step 2: The verifier's reproductions and fuzz on the C loop.** `BDJ_NATIVE=1 npx vitest run tests/bdj/verify packages/bdj/src/jvm/verify`. Expected: pass.
- [ ] **Step 3: Local discs.** `LOCAL_DISCS=1 npx playwright test local-bdj-menus --project=chromium` after `npm run build` (browsers run the TypeScript interpreter: this shows nothing changed there) and the local replays under `BDJ_NATIVE=1`. Expected: pass, or skipped where `fixtures/local` is absent — say which.
- [ ] **Step 4: Final measurement**, three runs of each disc on a quiet host, medians. Write the before/after table (Java's time, inside the loop, `CALL`/`RESOLVE`/`HOOK` exits and ms, C calls by name) into the spec's new "Measured" section: class-library names, counts and timings only.
- [ ] **Step 5: Documents.** Spec status and results; known-issues (what stays in TypeScript and why, the inflate outcome, any dropped target); roadmap (what the measurement says comes next); `CLAUDE.md`'s table row. No `CHANGELOG.md` line: the C module is off in browsers, so nothing a person uses changes.
- [ ] **Step 6: Commit.** `docs(bdj): the C calls stage as built and measured`

The library check on the C loop (`npm run bdj-library:check -- --native`, about 80 minutes over the owner's copies) and the Apple TV measurement are run with the owner after this plan, not by a task.
