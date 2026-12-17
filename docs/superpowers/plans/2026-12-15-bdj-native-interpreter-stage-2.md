# BD-J native interpreter, stage 2: the loop in C — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Java's instructions are carried out by a loop written in C over the block of memory stage 1 built, as WebAssembly in browsers and natively in the Apple TV app, with the TypeScript interpreter kept as the reference and the fallback.

**Architecture:** One process runs in one of two modes, chosen when its first `Jvm` is made. In the TypeScript mode nothing changes. In the native mode the block is the C module's memory; the allocator's state, each thread's values and frame records, each method's code and each class's tables live in it; `run(thread, budget)` in C carries out instructions and returns a reason whenever something needs TypeScript (a native method, a reference to resolve, a class to initialise, an exception to make, a monitor, no room), and a TypeScript driver does that work on the same memory and calls `run` again. Natives and intrinsics are not changed: the driver hands them their arguments as it does now. There are no calls from C into TypeScript.

**Tech Stack:** C11 (no libc beyond `memset`/`memcpy`), Emscripten from the pinned emsdk image the other modules use, TypeScript (strict), Vitest; Swift and the JavaScriptCore C API for the native hosts.

**Spec:** `docs/superpowers/specs/2026-12-14-bdj-native-interpreter-design.md` (sections 4.1, 4.2, 4.4, 4.5, stage 2 of section 5, and "What stage 2 inherits").

## Global Constraints

- Branch `bdj-interpreter-speed`, worktree `.worktrees/bdj-interpreter-speed`. Nothing is pushed or merged; that is the owner's call.
- **The same Java behaviour in both modes.** Every existing BD-J suite passes in the TypeScript mode after every task, unchanged. From Task 8 on, the same suites pass in the native mode: `tests/bdj/conformance.test.ts`, `tests/bdj/intrinsics.test.ts`, the JVM's unit tests, the `bdj-trace` replays, and the stress run (`BDJ_GC_STRESS=1`). No golden file is edited; no assertion is weakened. A difference between the modes is a bug in the C loop or the driver.
- The TypeScript mode's speed does not change (both benchmarks within 3% after every task: nothing in this stage should touch its hot paths).
- **One owner for every piece of state.** Whatever C reads, TypeScript reads from the same bytes: no mirrored copy of the allocator's state, a thread's frames or values, or a method's code. Layout constants come from one file (`packages/bdj/native/layout.json`), from which the C header and the TypeScript module are generated; a test fails when either is stale.
- C never calls TypeScript. `run` returns; the driver acts; the driver calls `run` again.
- No object moves. A view of the block is taken after the last thing that can allocate (the WebAssembly memory's old buffer is detached when it grows).
- Original code only: nothing from HotSpot, GNU Classpath, JamVM or any other JVM or allocator. New C and TypeScript files carry `SPDX-License-Identifier: LGPL-3.0-or-later`. `npm run licence-check` passes.
- The committed `bdj.wasm` is only ever rebuilt with `npm run wasm:build:bdj` (the pinned emsdk image, reproducible), never by hand; CI's `wasm.yml` rebuilds it and fails on a difference.
- Every export has a doc comment; no comment names planning history. After any change under `packages/*/src`, `npm run devsite:model` before `npm test`. The public API does not change.
- No real disc titles anywhere; the local discs are `BDJ_DISC_A` and `BDJ_DISC_B`.

## Review Focus

1. **A difference from the TypeScript interpreter on an edge of the Java semantics**: integer division by zero and `Integer.MIN_VALUE / -1`; `%` on negative operands; shifts masking their distance; float and double to int and long saturating and mapping NaN to 0; `fcmpl` against `fcmpg` on NaN; `frem`/`drem` as C's `fmod`; long comparison; narrowing conversions; `i2c` unsigned; a `tableswitch` default; array stores truncating `byte`/`short`/`char`/`boolean`. Expected: Task 5's differential tests run each on random and extreme operands against the TypeScript interpreter.
2. **A stale pointer in the driver after `run` returns**: the memory may have grown inside `run`. Expected: the driver re-reads every view after each `run`, and the stress mode's detach makes a miss fail.
3. **An exception raised between the C loop and the driver with the frame's pc or sp not saved**: stack traces and handler search read them. Expected: every exit stores pc and sp first; Task 7 tests a trace's line numbers through each exit kind.
4. **A collection while the C loop holds a reference only in a C local**: there is none to hold across an exit by construction (collections run only between `run` calls), and `run` allocates only through the block's own fast path, which never collects. Expected: Task 9's stress run in native mode.
5. **The no-JIT host**: with JavaScriptCore's JIT off the driver itself is interpreted, so a disc that crosses often pays for it. Expected: Task 10 counts exits per kind on the benchmark and on both local discs, and Task 12 moves the worst into C only if measured.

---

## File structure

- `packages/bdj/native/layout.json`: every offset, size and code both sides use. `tools/bdj-native/gen-layout.ts` writes `packages/bdj/native/layout.h` and `packages/bdj/src/jvm/native/layout.ts`.
- `packages/bdj/native/*.c`: `alloc.c` (the allocator's fast path), `loop.c` (the instruction loop), `collect.c` (mark and sweep), `exports.c` (what the hosts call). `packages/bdj/native/build.sh` builds `bdj.wasm` in the pinned emsdk image; `NOTICE`, `bdj.wasm`, `bdj.wasm.sha256` are committed.
- `packages/bdj/src/jvm/native/`: `module.ts` (loading the module; the memory as the block), `tables.ts` (classes and methods written into the block), `threads-native.ts` (a thread's area and frame records), `driver.ts` (`executeNative`: the exits), `layout.ts` (generated).
- Modify `block.ts`, `store.ts`, `collector.ts` (state in the block; a backing the module provides), `loader.ts` (tables at link time), `interpreter.ts` (only what both modes share: quickening targets, exported helpers), `threads.ts` (the scheduler calls the mode's `execute`; frame access behind functions), `jvm.ts` (mode choice), the few readers of `t.frames` (`natives/lang.ts`, `natives/reflect.ts`, `natives/misc.ts`, `runtime.ts`).
- `tools/bdj-bench/native-host/`: a small macOS program that runs the benchmark with the C loop linked natively and JavaScriptCore's JIT off, as the Apple TV app does.

---

### Task 1: One layout file, and the allocator's state in the block

**Files:** Create `packages/bdj/native/layout.json`, `tools/bdj-native/gen-layout.ts`, `packages/bdj/native/layout.h`, `packages/bdj/src/jvm/native/layout.ts`, `tests/bdj/native-layout.test.ts`. Modify `packages/bdj/src/jvm/block.ts`, `store.ts`, `collector.ts`, their tests.

**Interfaces — Produces:** the block begins with a fixed header (after the 8 reserved bytes): `top`, `usedBytes`, `allocatedSince`, `liveAfter`, the size classes' free-list heads, the large list's head, and the offsets and sizes of two bitmaps (object starts; marks) that live in the block, each sized for the block's maximum. `Block` reads and writes all of it there; `store.ts`'s inline allocation fast path uses the same words. `layout.ts` exports every offset as a named constant (`HEAP_TOP`, `HEAP_USED`, `HEAP_HEADS`, `HEAP_STARTS`, `HEAP_MARKS`, `OBJECT_HEADER_BYTES`, `SLOT_BYTES`, …); `layout.h` the same names as macros.

- [ ] **Step 1:** `native-layout.test.ts`: running `gen-layout.ts` in check mode over the committed `layout.json` reproduces the committed `layout.h` and `layout.ts` byte for byte.
- [ ] **Step 2:** extend `block.test.ts`: after any sequence of allocations and frees, a second `Block` constructed over the SAME buffer (an `attach` constructor that reads the header) allocates next exactly what the first would have, and `isObject` agrees for every offset: the state is wholly in the block.
- [ ] **Step 3:** run both. Expected: FAIL (no generator; no `attach`).
- [ ] **Step 4:** implement. The bitmaps for a maximum of M bytes take M/64 bytes each; they are reserved at the start of the block and count toward its size, not toward `usedBytes`.
- [ ] **Step 5:** the BD-J suite, the stress run, the two benchmarks (TypeScript mode within 3%). Commit: `refactor(bdj): the allocator's state lives in the block, laid out from one file`.

### Task 2: The C module, its build, and an allocator fast path proved against TypeScript's

**Files:** Create `packages/bdj/native/alloc.c`, `exports.c`, `build.sh`, `NOTICE`, `bdj.wasm`, `bdj.wasm.sha256`, `packages/bdj/src/jvm/native/module.ts`, `module.test.ts`. Modify `package.json` (`wasm:build:bdj`, and `wasm:build` runs it), `.github/workflows/wasm.yml`, `scripts/ci-changes.sh`, `scripts/licence-check.ts` if it lists modules, `block.ts` (a backing interface).

**Interfaces — Produces:**
- `loadNativeModule(bytes: BufferSource, opts: { initialBytes; maxBytes }): Promise<NativeModule>`; `NativeModule { memory: WebAssembly.Memory; alloc(bytes: number): number; run(thread: number, budget: number): number; collect(rootsAt: number, count: number): number; … }` (later tasks add exports; each is documented here when added).
- `Block` takes a backing: `{ buffer(): ArrayBuffer; grow(toBytes: number): boolean }`. The default backing is today's (a new `ArrayBuffer` and a copy); the module's backing is its `WebAssembly.Memory` (`grow` in 64 KiB pages; the views are remade from `memory.buffer`).
- C `uint32_t bdj_alloc(uint32_t bytes)`: the size-class and bump fast path over the header of Task 1; returns 0 when it would have to grow or take the slow path, and TypeScript's allocator then does that.

- [ ] **Step 1:** `module.test.ts`: over one memory, 20,000 seeded allocations and frees alternating at random between `module.alloc` and the TypeScript `Block.alloc` (frees through TypeScript) never overlap, are zeroed, and leave `usedBytes` equal to the live sum; `bdj_alloc` returning 0 leaves the header unchanged.
- [ ] **Step 2:** run. Expected: FAIL (no module).
- [ ] **Step 3:** write the C, the build script (the same pinned image and flags style as `packages/engine/wasm/freetype/build.sh`: `-O2`, `--no-entry`, `-s STANDALONE_WASM=1`, an imported memory so the host sizes it, `SOURCE_DATE_EPOCH=0`), run `npm run wasm:build:bdj`, commit the module and its checksum.
- [ ] **Step 4:** run. Expected: PASS. `npm run licence-check`. CI's wasm workflow and `ci-changes.sh` know the new module.
- [ ] **Step 5:** commit: `feat(bdj): a C module over the heap's block, with the allocator's fast path`.

### Task 3: Methods and classes written into the block

**Files:** Create `packages/bdj/src/jvm/native/tables.ts`, `tables.test.ts`. Modify `loader.ts` (tables when a class is linked and when a method is first quickened), `interpreter.ts` (the quick code array is allocated in the block in native mode; resolution writes through the same function in both modes), `layout.json`.

**Interfaces — Produces** (all offsets in `layout.json`):
- **Method record**, indexed by a dense method id (`JMethod.id`): code address, code length, `maxLocals`, `argSlots`, frame slots, flags (static, native, synchronized, abstract, has-intrinsic, returns-wide, returns-void), class id, exception table address and count, vtable index, and for an interface method its interface id and slot.
- **Class record**, indexed by class id: superclass id, depth and a display of ancestor ids (for `instanceof` without a walk), flags (interface, array, initialised), instance slot count, element bytes, component class id, statics object address, vtable address and length, interface table address and length.
- **Quick code** in the block: the same `Int32Array` contents the TypeScript interpreter uses, at the method record's code address; `JMethod.quick` is a view of it in native mode. A quick form's operand that indexed `JMethod.refs` holds a method id or a class id instead, in both modes (so `refs` goes away, or holds only what the TypeScript mode still needs: say which in the code).
- `tablesFor(jvm)`: `methodById(id): JMethod`, `classById(id): JClass` for the driver.

- [ ] **Step 1:** `tables.test.ts`: for an assembled class hierarchy (a class, a subclass overriding one method, an interface with two implementers, an `int[]` and an `Object[][]` class), every record's fields equal what `JClass`/`JMethod` say; the display answers `isSubclassOf` for every pair; a method's quick code in the block equals `JMethod.quick` element for element after its first run.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement. Tables are allocated from the block through the allocator as objects of an internal "table" class the collector does not trace and never frees (pinned through the store's roots).
- [ ] **Step 4:** the BD-J suite in TypeScript mode; benchmarks within 3%. Commit: `feat(bdj): each class's and method's tables in the block`.

### Task 4: A thread's values and frames in the block, behind one interface

**Files:** Create `packages/bdj/src/jvm/native/threads-native.ts`, its test. Modify `threads.ts` (`JThread` gets `at: number` in native mode; frame access through functions), `interpreter.ts` (the TypeScript mode keeps `JFrame` and its JavaScript `values`; exported helpers both modes share), `natives/lang.ts`, `natives/reflect.ts`, `natives/misc.ts`, `runtime.ts`, `jvm.ts` (every reader of `t.frames` goes through the functions), `store.ts` (roots: a native-mode thread's area is scanned conservatively from the block), `layout.json`.

**Interfaces — Produces:**
- `frameCount(t)`, `frameMethod(t, i)`, `framePc(t, i)`, valid in both modes; nothing outside `interpreter.ts`, `threads.ts` and `native/` reads `t.frames`.
- **Thread record** in the block: state the loop needs (values area address and limit, frame records address, depth, the current frame's `pc`, `sp`, `base`), and the exit's details (`exitKind`, `exitA`, `exitB`).
- **Frame record** (fixed size): method id, `base`, `sp`, `pc`, `nextPc`, flags (has-continuation, holds-lock, wide-result, marker). Continuations and locks stay TypeScript values in two arrays on the `JThread`, indexed by depth.
- **Values**: 8 bytes a slot; an int-like, a float or a reference in the low 4 bytes, a long or a double in the 8 bytes of its first slot. A null reference is 0.
- `readSlot(t, at, desc)` / `writeSlot(t, at, desc, v)`: a `JValue` by descriptor (0 ↔ `null` for references, `bigint` for `J`), for the driver.

- [ ] **Step 1:** test: every kind of value written with `writeSlot` reads back exactly (a double NaN with a payload, `-0.0`, `Long.MIN_VALUE`, a reference, null); `frameMethod`/`framePc` answer for frames pushed through the native-mode functions; in TypeScript mode the three functions answer what `t.frames` holds; under stress a thread's area is a root (an object reachable only from a slot survives a collection, and an int slot equal to a freed offset frees nothing).
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement. A thread's area starts at 64 KiB and grows by allocating a larger one and copying, only between `run` calls.
- [ ] **Step 4:** the BD-J suite and stress run in TypeScript mode; benchmarks within 3%. Commit: `feat(bdj): a thread's values and frame records in the block, and frames read through one interface`.

### Task 5: The loop, part one — values, arithmetic, branches

**Files:** Create `packages/bdj/native/loop.c`, `packages/bdj/src/jvm/native/driver.ts` (a minimal `executeNative` for tests: enter a static method with arguments, run to return or exit), `tests/bdj/native-differential.test.ts`. Modify `exports.c`, `layout.json` (exit kinds).

**Interfaces — Produces:**
- C `int32_t bdj_run(uint32_t thread, int32_t budget)`: returns an exit kind; the thread record's `pc` and `sp` are stored before every return. Exit kinds (in `layout.json`): `BUDGET`, `RETURNED` (the outermost frame returned; its value is on the caller's slot), `CALL` (a native, an intrinsic or a method that needs the driver: `exitA` = method id), `RESOLVE` (the instruction at `pc` needs a reference resolved), `INIT_CLASS` (`exitA` = class id), `THROW_NEW` (`exitA` = which exception: arithmetic, null pointer, array index with `exitB` = the index, negative array size, class cast with `exitB` = class id, array store, illegal monitor state, stack overflow, incompatible class change, abstract method), `THROW` (an exception object is on the stack and no handler is in the current frame, or always: see Task 7), `MONITOR` (`exitA` = enter or exit), `NO_ROOM`, `UNSUPPORTED` (`exitA` = opcode; the driver throws an internal error naming it).
- This task's instructions: every constant push, load, store, `iinc`, stack operation (`pop` to `swap`), int, long, float and double arithmetic, shifts, bitwise operations, conversions, comparisons, every conditional and unconditional branch, `tableswitch`, `lookupswitch`, `wide`, the returns.
- The differential harness: `sameInBothModes(className, classBytes, method, desc, args)` runs the method in a TypeScript-mode `Jvm` and a native-mode one and expects the same return value or the same exception (class, message, and the pc of the top frame).

- [ ] **Step 1:** `native-differential.test.ts`: for each instruction of this task, a generated method that applies it to its arguments and returns the result, run with 200 seeded random operands plus the extremes in Review Focus 1; loops and switches over generated tables; `wide` forms of every load, store and `iinc`.
- [ ] **Step 2:** run. Expected: FAIL (`UNSUPPORTED`).
- [ ] **Step 3:** write the loop. A `switch` on the opcode word with the cases in numeric order; the budget counted on every instruction as the TypeScript interpreter counts it (so a time slice ends at the same instruction in both modes, which the scheduler's tests rely on).
- [ ] **Step 4:** run. Expected: PASS. `npm run wasm:build:bdj`; commit the module. Commit: `feat(bdj): the C loop carries out values, arithmetic and branches`.

### Task 6: The loop, part two — objects and arrays

**Files:** Modify `loop.c`, `alloc.c`, `driver.ts`, `native-differential.test.ts`.

**Interfaces — Produces:** in C: the quick forms of `getfield`, `putfield`, `getstatic`, `putstatic` for each field kind; every array load and store with its null and bounds checks and `aastore`'s type check through the class display; `arraylength`; `new`, `newarray`, `anewarray` and `multianewarray` through `bdj_alloc`, writing the header before anything else (`NO_ROOM` when it returns 0, with the operands still on the stack); `checkcast`, `instanceof`; the quick form of `ldc` for a resolved constant; the unquickened forms exit with `RESOLVE`, and the driver resolves, rewrites the instruction in the block exactly as the TypeScript interpreter does, and runs it again. `INIT_CLASS` for a static access or a `new` of a class not yet initialised.

- [ ] **Step 1:** differential tests: each field kind read and written (first run unquickened, second quick); every array type stored and loaded with values that show truncation and sign; out-of-range and negative indexes; null receivers; `aastore` of a wrong type; `checkcast`/`instanceof` over a hierarchy with interfaces and arrays of arrays, and with null; `multianewarray` of three dimensions with a zero and with a negative count; an allocation loop on a tiny heap that must retry after a collection and one that must end in `OutOfMemoryError`.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run. Expected: PASS. Rebuild and commit the module. Commit: `feat(bdj): the C loop carries out field, array and allocation instructions`.

### Task 7: The loop, part three — calls, returns and exceptions

**Files:** Modify `loop.c`, `driver.ts`, `native-differential.test.ts`.

**Interfaces — Produces:** in C: the quick forms of `invokestatic`, `invokespecial`, `invokevirtual` (through the receiver's class's vtable) and `invokeinterface` (through the class's interface table; `CALL` to the driver when the table has no entry); pushing and popping frame records with the caller's arguments becoming the callee's first locals where they lie; `StackOverflowError` at the same depth as the TypeScript interpreter (`MAX_FRAMES`); a method that is native, has an intrinsic, is synchronized, or is abstract exits with `CALL`; a return into a frame that has a continuation exits with `RETURNED`; `athrow`, and a `THROW_NEW` the driver has turned into an object, search the current frame's exception table in C and unwind frame by frame, exiting with `THROW` at a frame that holds a lock or has a continuation (the driver releases or calls it and resumes the unwind) and when the thread's frames are exhausted. `monitorenter` and `monitorexit` exit with `MONITOR`.

- [ ] **Step 1:** differential tests: static, special, virtual and interface calls with every mix of argument kinds (long and double in the middle of the list); recursion to the frame limit; an exception thrown three frames down and caught two up, with the stack trace's method and pc list equal in both modes; a `finally` that rethrows; an exception passing through a synchronized method releases its monitor; an abstract method reached through a quickened call.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run. Expected: PASS. Rebuild and commit the module. Commit: `feat(bdj): the C loop carries out calls, returns and exception unwinding`.

### Task 8: The driver complete, and every suite in native mode

**Files:** Modify `driver.ts`, `threads.ts` (the scheduler calls `executeNative` in native mode), `jvm.ts` (`JvmOptions.native?: NativeModule`; the mode is the process's, like the heap), `interpreter.ts` (what the driver shares: `complete`, scopes, `throwInto`'s TypeScript half), `tests/bdj/conformance-cases.ts`, `tests/bdj/replay-player.ts`, `packages/bdj/src/bdj-worker.ts` (loads the module when given its bytes), test set-up files.

**Interfaces — Produces:** `executeNative(jvm, t, budget): ExitReason` with the same contract as `execute`. For `CALL`: a native's arguments are read from the thread's slots by the method's descriptor into the `args` array natives take now; an intrinsic's into a small reused JavaScript array laid out as it expects (`stack`, `base`), its result written back by the return descriptor; `DECLINE` runs the bytecode (the driver pushes the frame and continues); synchronized methods take their monitor in TypeScript and then enter; `Invoke` and `Suspend` results, the native scopes, `holder`, the marker frame and `then` continuations behave as in the TypeScript mode. `BDJ_NATIVE=1` makes test JVMs load `packages/bdj/native/bdj.wasm` and run in native mode (read in one place, beside `BDJ_GC_STRESS`).

- [ ] **Step 1:** run `BDJ_NATIVE=1 npx vitest run packages/bdj tests/bdj`. Expected: failures; each is a difference between the modes.
- [ ] **Step 2:** fix each in the C loop or the driver (never in a test, and never by special-casing the mode in a native or an intrinsic). Add a differential test for each difference found.
- [ ] **Step 3:** `BDJ_NATIVE=1` over `packages/bdj` and `tests/bdj`; the same with `BDJ_GC_STRESS=1`; `tests/local/bdj-menus.test.ts` with `BDJ_NATIVE=1`. Expected: PASS, all three.
- [ ] **Step 4:** the TypeScript mode's suite and benchmarks unchanged. Rebuild and commit the module. Commit: `feat(bdj): every BD-J suite runs on the C loop`.

### Task 9: The collector in C

**Files:** Create `packages/bdj/native/collect.c`. Modify `collector.ts` (in native mode it writes the exact and maybe roots into a scratch area of the block and calls the module), `store.ts`, `collector.test.ts` (every case runs against both collectors).

**Interfaces — Produces:** C `uint32_t bdj_collect(uint32_t rootsAt, uint32_t exactCount, uint32_t maybeCount)`: marks from the roots given and from every native-mode thread's area (conservatively, in C), sweeps, and writes the freed objects' offsets into a list the TypeScript side reads to clear its side tables. The same error conditions as the TypeScript collector, reported by a return code the TypeScript side turns into its Errors. Stress mode's poison and span check included.

- [ ] **Step 1:** make `collector.test.ts` run its cases against both; add: 200 random graphs collected by both give the same live set.
- [ ] **Step 2:** run. Expected: FAIL for the C collector.
- [ ] **Step 3:** implement. The mark stack is a region of the block that grows; it never recurses.
- [ ] **Step 4:** PASS; the native-mode stress run; measure a collection on the benchmark's heap and on a heap of 80,000 objects and 20 MB (Node, and the native host of Task 10 when it exists). Record in the spec. Commit: `feat(bdj): mark and sweep in C`.

### Task 10: A native host on the Mac, and the gate

**Files:** Create `tools/bdj-bench/native-host/` (a Swift package: `main.swift`, the C sources by reference, `run.sh`). Modify `tools/bdj-bench/interp-bench.ts` (a third engine; an exit counter), `docs/superpowers/specs/2026-12-14-bdj-native-interpreter-design.md`.

**Interfaces — Produces:** `sh tools/bdj-bench/native-host/run.sh [rounds [micro|each|count]]`: the benchmark's bundle run in a `JSContext` with `JSC_useJIT=0`, the block allocated by the program and handed to JavaScript as an `ArrayBuffer` without a copy, and `run`, `alloc` and `collect` given to JavaScript through the C API (`JSObjectMakeFunctionWithCallback`), which is how the Apple TV app will host it. The bench prints, per exit kind, how many exits a warm round makes.

- [ ] **Step 1:** build and run it; the benchmark's outputs are right in this host.
- [ ] **Step 2:** measure, three alternating runs each: the TypeScript mode in JavaScriptCore with no JIT (`run-jsc.sh`), the native host, Node in TypeScript mode, Node in native mode (WebAssembly); `micro` and `each` for each; exits per kind; `tests/bdj/bench-startup.ts` on both local discs in Node in both modes.
- [ ] **Step 3: the gate.** Warm in the native host under 400 ms (the TypeScript mode's 1,296 ms is the stage 1 figure; the design's goal was 800); Node in native mode no slower than Node in TypeScript mode. If either fails, stop, record what the exits and the per-instruction figures show, and report to the owner before going on.
- [ ] **Step 4:** record every figure in the spec. Commit: `test(bdj): a native host for the benchmark, and the C loop measured`.

### Task 11: The Apple TV app (branch `tvos-spike`)

**Files** (in worktree `.worktrees/followups`, branch `tvos-spike`, after merging `bdj-interpreter-speed`): `tvos-spike/project.yml` (the C sources), `tvos-spike/Sources/NativeLoop.swift` (the block; the C API functions), `tvos-spike/js/play.ts` (native mode), `tvos-spike/js/bdj-pixels.ts`, `bdj-fills.ts` (the accessors of `jvm/object.ts` in place of direct storage), `tvos-spike/README.md`.

- [ ] **Step 1:** the spike's own intrinsics pass the convention the main package follows (no direct storage; views through `ints()` and friends, taken after the last allocation).
- [ ] **Step 2:** the app builds for the simulator and the device, boots the class library in native mode and runs the conformance programs the spike's benchmark script carries, with right outputs.
- [ ] **Step 3 (needs the owner at the television):** the two BD-J discs tried before open from the NAS; start-up time and Java's share, and the per-key drawing log for a menu change, are recorded against the figures in the spec (25 s and 19 s; 8 to 10 frames a second).
- [ ] **Step 4: the gate.** The lagging disc's menu changes at 25 frames a second or better and its Java start-up work is under 5 s. Otherwise record where the time goes (exits per kind, collections) and report to the owner.

### Task 12: Browsers on, documents, and what the measurements ask for

**Files:** Modify `packages/bdj/src/bdj-worker-entry.ts` and `bdj-worker.ts` (fetch and load `bdj.wasm`; native mode when it loads, TypeScript mode otherwise; `?bdjnative=0` forces TypeScript), `packages/bdj-classlib` or the app's asset list for the module's URL, `src/sw.ts` (precache), `tests/e2e/bdj-menu.spec.ts` (runs in both modes), `CLAUDE.md`, `docs/known-issues.md`, `CHANGELOG.md`, the spec.

- [ ] **Step 1:** E2E: `bdj-menu.spec.ts` on every project in native mode and with `?bdjnative=0`. Expected: PASS.
- [ ] **Step 2:** the BD-J device gate (`tools/devices/gate.ts`) on the simulator and, with the owner, an iPhone: cold start-up against the 10 s target in both modes.
- [ ] **Step 3:** from Task 10's and Task 11's exit counts, move into C only what is measured to matter (an exit kind above 5% of a menu frame's time), each with a differential test; otherwise nothing.
- [ ] **Step 4:** documents: `CLAUDE.md` (the native directory, the build command, `BDJ_NATIVE=1`, the two modes), `docs/known-issues.md` (what stays in TypeScript and why; the no-JIT WebAssembly case), `CHANGELOG.md` (one line in people's terms), the spec's status.
- [ ] **Step 5:** `npm test`, both modes' BD-J suites and stress runs, `npm run licence-check`, `npm run build`. Commit: `feat(bdj): the C loop runs BD-J where WebAssembly is available`.
