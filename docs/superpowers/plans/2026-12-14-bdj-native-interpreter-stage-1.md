# BD-J native interpreter, stage 1: the heap in one block — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Java's objects live in one block of memory with their own collector, every TypeScript native reaches them through one accessor module, and the TypeScript interpreter runs on that memory with behaviour unchanged.

**Architecture:** Two phases. Phase A changes no storage: every place that touches a Java object goes through a new accessor module backed by today's JavaScript objects, checked by a convention test that grows directory by directory. Phase B swaps the backing: an allocator and a non-moving mark-and-sweep collector over an `ArrayBuffer`, a reference becoming the object's offset. Because phase A put every access behind the module, phase B touches the heap, the accessors and the interpreter only.

**Tech Stack:** TypeScript (strict), Vitest; no C in this stage.

**Spec:** `docs/superpowers/specs/2026-12-14-bdj-native-interpreter-design.md` (sections 4.1, 4.3, 4.4, stage 1 of section 5).

## Global Constraints

- Branch `bdj-interpreter-speed`, worktree `.worktrees/bdj-interpreter-speed`. Nothing is pushed or merged; that is the owner's call.
- Behaviour is identical: `tests/bdj/conformance.test.ts`, `tests/bdj/intrinsics.test.ts`, the JVM's unit tests, `npx vitest run tests/bdj packages/bdj` and the `bdj-trace` goldens pass after every task. Golden files are never edited.
- Speed gate after every task that changes storage: `sh tools/bdj-bench/run-jsc.sh` (JIT off) and `npx tsx tools/bdj-bench/interp-bench.ts` (JIT on), base and new in turn; no task may leave either more than 5% slower than before it, and the stage ends no slower than its start (warm 1,235 ms and 107 ms at 2c0b9f1f).
- A null reference stays `null` in TypeScript (hundreds of `=== null` tests rely on it); it is 0 only inside the block. The accessors convert.
- No object moves, ever: TypeScript holds offsets and typed-array views.
- A typed-array view of the block is never kept across a call that can allocate (the block may grow and the old buffer detach in a browser).
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`; files under `packages/bdj-classlib/intrinsics/` keep their GPL-2.0-with-Classpath-exception headers. After any change under `packages/*/src`, `npm run devsite:model` before `npm test`. Every export has a doc comment and no comment names planning history (`tests/documentation.test.ts`).
- No code from HotSpot, GNU Classpath or JamVM.
- The public API does not change (`@seikou/bdj` exports `seikouBdjProvider` and `bdjMissing` only).

## Review Focus

1. **A reference TypeScript holds that the collector does not know.** A missed root is a freed object still in use. Expected: the stress mode (a collection at every safe point, freed memory poisoned, every accessor checking the header in that mode) runs the whole BD-J suite clean (Task 9).
2. **A native that keeps an object only in a closure across a suspension** (an `Invoke` continuation, a `Suspend`). Expected: objects a native allocates are held until that native's call completes (Task 8), and the stress run covers `Class.forName`, `Method.invoke`, `doPrivileged` and file reads.
3. **An int that looks like a reference** on a thread's value array. Expected: it can only keep an object alive, never free one or change a value (Task 7's conservative-root test).
4. **Floats and ints in the same slot.** A field or array element read with the wrong typed accessor gives a wrong value silently. Expected: every accessor call names its type from the field's descriptor, and `tests/bdj/intrinsics.test.ts` (which compares floats bit for bit) passes.
5. **The block growing while a view is held.** Expected: in tests the block starts small and grows often (Task 6's `initialBytes` option), so a stale view fails loudly.

---

## File structure

- Create `packages/bdj/src/jvm/object.ts`: the accessor module. The only file, with `heap.ts`, that knows how an object is stored.
- Create `packages/bdj/src/jvm/block.ts`: the block, the allocator and the object layout (phase B).
- Create `packages/bdj/src/jvm/collector.ts`: roots, mark, sweep, the stress mode (phase B).
- Create `tests/bdj/object-access.test.ts`: the convention test.
- Modify `values.ts`, `heap.ts`, `loader.ts`, `threads.ts`, `interpreter.ts`, `jvm.ts`, every file under `natives/` and `natives/intrinsics/`, `packages/bdj-classlib/intrinsics/*.ts`, `runtime.ts`, `session.ts`, `player-host.ts`, `graphics-plane.ts`, `input.ts`, `background.ts`, and the tests that build objects by hand.

---

## Phase A: every access behind the accessor module (storage unchanged)

### Task 1: The accessor module and the convention test

**Files:** Create `packages/bdj/src/jvm/object.ts`, `packages/bdj/src/jvm/object.test.ts`, `tests/bdj/object-access.test.ts`. Modify `packages/bdj/src/jvm/values.ts`.

**Interfaces — Produces** (all in `object.ts`; `Ref` is `JObject` for now, declared in `values.ts` as `export type Ref = JObject`):

```ts
export function classOf(o: Ref): JClass;
export function getInt(o: Ref, slot: number): number;      // boolean, byte, char, short, int
export function getFloat(o: Ref, slot: number): number;
export function getDouble(o: Ref, slot: number): number;
export function getLong(o: Ref, slot: number): bigint;
export function getRef(o: Ref, slot: number): Ref | null;
export function setInt(o: Ref, slot: number, v: number): void;   // and setFloat, setDouble, setLong, setRef
export function getValue(o: Ref, f: JField): JValue;       // by the field's descriptor; setValue likewise
export function isArray(o: Ref): boolean;
export function arrayLength(a: Ref): number;
export function bytes(a: Ref): Int8Array;     // and chars → Uint16Array, shorts → Int16Array, ints → Int32Array,
                                              // floats → Float32Array, doubles → Float64Array, longs → BigInt64Array
export function refAt(a: Ref, i: number): Ref | null;
export function setRefAt(a: Ref, i: number, v: Ref | null): void;
export function getStatic(c: JClass, f: JField): JValue;   // and setStatic
export function monitorOf(o: Ref): Monitor | null;         // and setMonitor
export function nativeData(o: Ref): unknown;               // and setNativeData
```

`slot` is `JField.slot`. The typed element views are the array's own typed arrays for now.

- [ ] **Step 1:** Write `object.test.ts`: for an object of an assembled class with one field of each of the nine descriptor kinds, each typed setter then getter returns the value (`getFloat` after `setFloat(Math.fround(1.1))` is `Math.fround(1.1)`; `getLong` after `setLong(2n ** 40n)`); `getRef` of an untouched reference field is `null`; `arrayLength` and the seven views on arrays of each primitive type; `refAt`/`setRefAt` on a `String[]`.
- [ ] **Step 2:** Run `npx vitest run packages/bdj/src/jvm/object.test.ts`. Expected: FAIL, `object.ts` not found.
- [ ] **Step 3:** Implement `object.ts` over `o.fields`, `(o as JArray).data`, `o.monitor`, `o.nativeData`, `c.staticValues`.
- [ ] **Step 4:** Run it. Expected: PASS.
- [ ] **Step 5:** Write `tests/bdj/object-access.test.ts`: it reads every non-test `.ts` file under a list `CONVERTED` of directories and files (empty at first, except `object.ts` and `heap.ts` as the two allowed) and fails on any match of `/\.(fields|staticValues)\b|\.data\b(?!\w)|\.nativeData\b|\.monitor\b|\.hash\b/` outside comments in a converted file, naming file and line. A line whose `.data` or `.hash` belongs to something else (a worker message, a typed array's own field) is exempted by ending it with `// not a Java object`; the test counts those and prints the count. Run it. Expected: PASS (nothing listed yet).
- [ ] **Step 6:** Commit: `refactor(bdj): an accessor module for Java objects, and a test that will hold files to it`.

### Task 2: Convert natives

The same shape as the other conversion tasks (2 to 5). Replace every direct use of a Java object's storage in this task's files with the accessor of the field's own type (the descriptor is at hand wherever the slot was looked up: `slotOf(cls, name, desc)`, `declaredField`, `JField.desc`). No behaviour changes; no accessor is added without a caller.

**Files:** `packages/bdj/src/jvm/natives/*.ts` (not `intrinsics/`). Modify `tests/bdj/object-access.test.ts` (`CONVERTED`).

**Interfaces:** Consumes Task 1's module (`packages/bdj/src/jvm/object.ts`). `lang.ts`, `reflect.ts`, `invoke.ts` and `unsafe.ts` read fields generically: use `getValue`/`setValue` by `JField`. `unsafe.ts` addresses fields by offset: keep its own offset-to-field map.

- [ ] **Step 1:** add this task's files to `CONVERTED` and run `npx vitest run tests/bdj/object-access.test.ts`. Expected: FAIL, listing every use to convert.
- [ ] **Step 2:** convert them.
- [ ] **Step 3:** run the convention test and `npx vitest run packages/bdj/src/jvm tests/bdj`. Expected: PASS.
- [ ] **Step 4:** `npm run devsite:model`, `npx tsc -b`, then the speed gate (Global Constraints). Record both numbers in the spec's section 8.
- [ ] **Step 5:** commit: `refactor(bdj): natives reach Java objects through the accessor module`.

### Task 3: Convert intrinsics

The same shape as the other conversion tasks (2 to 5). Replace every direct use of a Java object's storage in this task's files with the accessor of the field's own type (the descriptor is at hand wherever the slot was looked up: `slotOf(cls, name, desc)`, `declaredField`, `JField.desc`). No behaviour changes; no accessor is added without a caller.

**Files:** `packages/bdj/src/jvm/natives/intrinsics/*.ts`, `packages/bdj-classlib/intrinsics/*.ts`. Modify `tests/bdj/object-access.test.ts` (`CONVERTED`).

**Interfaces:** Consumes Task 1's module (`packages/bdj/src/jvm/object.ts`). `perClass` caches hold slots and stay. A helper that returned `arr.data` returns the typed view. Hot loops take the view once, before the loop. The classlib files keep their GPL headers.

- [ ] **Step 1:** add this task's files to `CONVERTED` and run `npx vitest run tests/bdj/object-access.test.ts`. Expected: FAIL, listing every use to convert.
- [ ] **Step 2:** convert them.
- [ ] **Step 3:** run the convention test and `npx vitest run tests/bdj/intrinsics.test.ts tests/bdj/conformance.test.ts`. Expected: PASS.
- [ ] **Step 4:** `npm run devsite:model`, `npx tsc -b`, then the speed gate (Global Constraints). Record both numbers in the spec's section 8.
- [ ] **Step 5:** commit: `refactor(bdj): intrinsics reach Java objects through the accessor module`.

### Task 4: Convert the loader, threads, runtime and session

The same shape as the other conversion tasks (2 to 5). Replace every direct use of a Java object's storage in this task's files with the accessor of the field's own type (the descriptor is at hand wherever the slot was looked up: `slotOf(cls, name, desc)`, `declaredField`, `JField.desc`). No behaviour changes; no accessor is added without a caller.

**Files:** `loader.ts`, `threads.ts`, `jvm.ts` and `heap.ts`'s callers' leftovers under `packages/bdj/src/jvm/`; `runtime.ts`, `session.ts`, `player-host.ts`, `graphics-plane.ts`, `input.ts`, `background.ts`, `store/`, `bdj-worker.ts` and every other non-test file left under `packages/bdj/src/` except `jvm/interpreter.ts`. Modify `tests/bdj/object-access.test.ts` (`CONVERTED`).

**Interfaces:** Consumes Task 1's module (`packages/bdj/src/jvm/object.ts`). `jvm.getField`/`setField` (by name and descriptor) are kept and implemented on the accessors. The graphics plane reads a Java `int[]` of pixels: it takes the view at each copy, not once.

- [ ] **Step 1:** add this task's files to `CONVERTED` and run `npx vitest run tests/bdj/object-access.test.ts`. Expected: FAIL, listing every use to convert.
- [ ] **Step 2:** convert them.
- [ ] **Step 3:** run the convention test and `npx vitest run tests/bdj packages/bdj`. Expected: PASS.
- [ ] **Step 4:** `npm run devsite:model`, `npx tsc -b`, then the speed gate (Global Constraints). Record both numbers in the spec's section 8.
- [ ] **Step 5:** commit: `refactor(bdj): the loader, threads, runtime and session reach Java objects through the accessor module`.

### Task 5: Convert the interpreter and the tests

The same shape as the other conversion tasks (2 to 5). Replace every direct use of a Java object's storage in this task's files with the accessor of the field's own type (the descriptor is at hand wherever the slot was looked up: `slotOf(cls, name, desc)`, `declaredField`, `JField.desc`). No behaviour changes; no accessor is added without a caller.

**Files:** `packages/bdj/src/jvm/interpreter.ts`; `tests/helpers/`, `tests/bdj/*.ts` and the `*.test.ts` files that build or inspect objects by hand (these are converted but not listed in `CONVERTED`, which holds only non-test sources). Modify `tests/bdj/object-access.test.ts` (`CONVERTED`).

**Interfaces:** Consumes Task 1's module (`packages/bdj/src/jvm/object.ts`). Field instructions get one quick form per kind (int-like, float, double, long, reference; wide for long and double as today) so each calls the typed accessor: **Produces** quick opcodes `0x110`–`0x11f` in place of `0x100`–`0x103`, documented in `interpreter.ts`, with number-literal `case` labels. Array instructions use the views. The thread's `values` array stays a JavaScript array in this stage. After this task the convention test covers `packages/bdj/src` and `packages/bdj-classlib/intrinsics` whole, with `object.ts` and `heap.ts` the only exceptions.

- [ ] **Step 1:** add this task's files to `CONVERTED` and run `npx vitest run tests/bdj/object-access.test.ts`. Expected: FAIL, listing every use to convert.
- [ ] **Step 2:** convert them.
- [ ] **Step 3:** run the convention test and all of the above, and `npm test`. Expected: PASS.
- [ ] **Step 4:** `npm run devsite:model`, `npx tsc -b`, then the speed gate (Global Constraints). Record both numbers in the spec's section 8.
- [ ] **Step 5:** commit: `refactor(bdj): the interpreter and the tests reach Java objects through the accessor module`.

---

## Phase B: the block

### Task 6: The block, the layout and the allocator

**Files:** Create `packages/bdj/src/jvm/block.ts`, `block.test.ts`. Modify `loader.ts` (a class's layout).

**Interfaces — Produces:**

```ts
export const HEADER_BYTES = 16;   // class id u32 | flags and identity hash u32 | monitor word u32 | array length u32
export class Block {
  constructor(opts: { initialBytes: number; maxBytes: number });
  readonly i8: Int8Array; readonly u16: Uint16Array; readonly i16: Int16Array; readonly i32: Int32Array;
  readonly u32: Uint32Array; readonly f32: Float32Array; readonly f64: Float64Array; readonly i64: BigInt64Array;
  /** Bytes for an object, zeroed, 8-byte aligned; 0 when there is no room even after growing to maxBytes. */
  alloc(bytes: number): number;
  free(at: number, bytes: number): void;
  /** Whether `at` is the start of a live object (the conservative roots' test). */
  isObject(at: number): boolean;
  readonly usedBytes: number;
}
```

The view fields are getters that follow the buffer when it grows. A field is 8 bytes at `HEADER_BYTES + 8 * slot`. Array elements are packed by type from `HEADER_BYTES`; a reference element is 4 bytes. Free space is kept in size classes (16 to 256 bytes in steps of 8, then a first-fit list for larger). An object-start bitmap (one bit per 8 bytes) answers `isObject`. `JClass` gains `classId: number` (dense, from 1) and `refSlots: Int32Array` (the slots that hold references, superclasses' first), filled where the class's fields are laid out; the loader keeps `classById: JClass[]`.

- [ ] **Step 1:** `block.test.ts`: allocations are zeroed, aligned and disjoint; a freed span is reused by a same-size allocation; `isObject` is true exactly at starts of live objects and false one word either side and after `free`; allocating past `initialBytes` grows and earlier contents survive; past `maxBytes` returns 0; 10,000 random allocations and frees (seeded) leave `usedBytes` equal to the sum of the live sizes. A class with fields `I`, `Ljava/lang/Object;`, `J`, `[I` has `refSlots` naming the second and fourth.
- [ ] **Step 2:** run. Expected: FAIL (no module).
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run. Expected: PASS.
- [ ] **Step 5:** commit: `feat(bdj): a block of memory with an allocator and the object layout`.

### Task 7: The collector

**Files:** Create `packages/bdj/src/jvm/collector.ts`, `collector.test.ts`.

**Interfaces — Consumes:** `Block`, `JClass.refSlots`, `classById`. **Produces:**

```ts
export interface RootSource {
  /** Calls `exact` for each reference held, and `maybe` for each number that may be one. */
  roots(exact: (at: number) => void, maybe: (n: number) => void): void;
}
export class Collector {
  constructor(block: Block, classes: { byId(id: number): JClass | undefined });
  addRoots(source: RootSource): void;
  /** Marks from every source and frees the rest; returns the bytes freed. `onFree` runs for each freed object. */
  collect(onFree?: (at: number) => void): number;
  /** Test mode: freed memory is filled with 0xDD and `check(at)` throws for anything but a live object. */
  stress: boolean;
  check(at: number): void;
}
```

Marking is iterative with an explicit stack (no recursion); the mark bit is in the header's flags. An object is traced from its class's `refSlots`; a reference array from its elements; other arrays not at all. `maybe(n)` marks `n` only when `block.isObject(n)`.

- [ ] **Step 1:** `collector.test.ts`, on hand-built objects in a block: a chain reachable from an exact root survives and an unreachable cycle is freed; a reference array keeps its elements; an `int[]` whose elements equal live offsets keeps nothing; a `maybe` root equal to a live offset keeps it, one equal to an offset inside an object or to freed space keeps nothing and frees nothing wrongly; 200 seeded random graphs with random roots: after `collect`, exactly the reachable set is live (compared with a reachability walk in the test) and every survivor's fields are unchanged; in `stress`, a freed object's bytes are 0xDD and `check` throws for it.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run. Expected: PASS.
- [ ] **Step 5:** commit: `feat(bdj): a mark-and-sweep collector that does not move objects`.

### Task 8: The flip

**Files:** Modify `values.ts` (`Ref`), `heap.ts`, `object.ts`, `jvm.ts`, `threads.ts`, `loader.ts`, `interpreter.ts` (roots only), `natives/index.ts`.

**Interfaces — Consumes:** Tasks 6 and 7. **Produces:** `export type Ref = number & { readonly __ref: unique symbol }`; `JObject` and `JArray` become aliases of `Ref`; `JValue = number | bigint | Ref | null`. `JvmOptions.heapBytes?: { initial: number; max: number }` (default by memory profile: desktop 256 MB max, constrained 96 MB; initial 16 MB). `Jvm.collect(): number`.

What changes behind the accessors: an object is its offset; `classOf` reads the class id; the typed getters read the block's views at `at + 16 + 8 * slot`; the element views are `subarray`s made at each call; `monitorOf` and `nativeData` are `Map<number, …>` side tables whose entries the collector's `onFree` removes; `identityHash` lives in the header; `clone` copies bytes; strings are made and read through the `char[]` view. Statics move to a per-class object in the block (so they are traced like any object).

Roots registered with the collector: every thread's `values` up to its top frame's `end`, as `maybe`; each `JFrame.lock`; `JThread`'s Java thread object, `uncaught` and `blocker`; the scheduler's monitors and wait sets; `Heap.interned`; each `JClass`'s `mirror`, `initError`, `signers`, statics object and loader object (`byLoader`'s keys); `jvm.mainThread`; pending `Invoke.args` in the scheduler's `later` queue; and a **native scope** per thread: every object allocated while a native of that thread is running or suspended is held until that native call completes (`callNative` opens it, the completion in `complete()` closes it), which covers an object a native made and keeps only in a continuation. The module-level holders found by `grep -n "WeakMap<JObject\|Map<JObject\|Set<JObject\|: JObject | null = null" packages/bdj/src` (`natives/sound.ts`'s `sounds`, `natives/video.ts`'s `inForce`, `natives/invoke.ts`'s `linker` and `extra`, `loader.ts`'s `byLoader`) become maps keyed by offset and register as roots, or are cleared by `onFree` where they were weak.

A collection runs only from the scheduler, between slices, when the bytes allocated since the last one pass a quarter of the live size (minimum 8 MB), and when `alloc` returns 0 the allocating instruction is retried after one. Inside a native, `alloc` never collects: it grows the block, and throws `OutOfMemoryError` at `max`.

- [ ] **Step 1:** add to `interpreter.test.ts`: a Java loop that allocates 200,000 small objects keeping the last 10 in a static array runs in a JVM with `heapBytes: { initial: 1 << 20, max: 8 << 20 }` and ends with `usedBytes` under 2 MB; the same with `max: 1 << 20` and every object kept throws `java.lang.OutOfMemoryError`; an object held only by a native's continuation across an `Invoke` survives a `jvm.collect()` made in between (a test native registered through `NativeTable`).
- [ ] **Step 2:** run. Expected: FAIL (`heapBytes` unknown).
- [ ] **Step 3:** make the flip. `npx tsc -b` finds what the type change reaches.
- [ ] **Step 4:** run `npm run devsite:model && npm test`. Expected: PASS, the convention test included.
- [ ] **Step 5:** the speed gate; record in the spec.
- [ ] **Step 6:** commit: `feat(bdj): Java's objects live in one block of memory with their own collector`.

### Task 9: The stress run and the roots audit

**Files:** Modify `tests/bdj/conformance-cases.ts`, `tests/bdj/intrinsics.test.ts`, `tests/bdj/replay-player.ts` (an option). Create `tests/bdj/collector-stress.test.ts`.

**Interfaces — Consumes:** `Collector.stress`, `Jvm.collect()`. **Produces:** `JvmOptions.collectEvery?: number` (collect at every n-th safe point; tests only).

- [ ] **Step 1:** `collector-stress.test.ts`: the nine conformance programs with `collectEvery: 1`, `stress` on and `heapBytes.initial` 1 MB give their `.out` files; the synthetic BD-J discs' replays (`fixtures/synthetic`, through `replay-player.ts`) with the same options match their goldens; when `fixtures/local` has BD-J discs, their start-up to the first playlist completes (skipped otherwise).
- [ ] **Step 2:** run. Expected: failures wherever a root is missing; each is a `check` error naming the accessor and the freed object's class.
- [ ] **Step 3:** fix each by registering the holder as a root (never by weakening the test). List every root added in the commit message.
- [ ] **Step 4:** run until clean, then `npm test`. Expected: PASS.
- [ ] **Step 5:** commit: `test(bdj): every BD-J suite under a collection at every safe point`.

### Task 10: The thread's values in the block, measurements, documents

**Files:** Modify `threads.ts`, `interpreter.ts`, `collector.ts` (thread roots read from the block), `tools/bdj-bench/interp-bench.ts`, `packages/engine/src/bdj-types.ts` and `jvm.ts` (memory stats: heap used, heap capacity, collections, time collecting), `CLAUDE.md`, `docs/known-issues.md`, the spec's section 8.

**Interfaces — Produces:** `JThread.valuesAt: number` (the thread's value area in the block, 8 bytes a slot, 64 KB at first, grown by copying while the thread is not running) in place of `JThread.values`; intrinsics receive `(jvm, t, m, base)` and read their arguments through `argInt(t, base, i)`, `argRef`, `argFloat`, `argLong`, `argDouble` from `object.ts`.

The interpreter reads and writes slots through the block's views by the instruction's type (an int-like, float or reference at `i32`/`f32` of the slot's first 4 bytes; a long or double at `i64`/`f64` of the slot); untyped moves (`dup`, `swap`, `pop2`) copy both 32-bit halves. Longs are still BigInt in TypeScript.

- [ ] **Step 1:** add to `interpreter.test.ts`: `dup2`/`dup_x2`/`swap` over a long, a double and int pairs keep every bit (a double NaN with a payload included); a float and an int stored to the same local in turn read back exactly.
- [ ] **Step 2:** run. Expected: PASS today (they pin behaviour before the change).
- [ ] **Step 3:** make the change; convert the intrinsics' signatures (both packages).
- [ ] **Step 4:** `npm run devsite:model && npm test`, the stress test of Task 9, the speed gate.
- [ ] **Step 5:** **the stage gate.** If either benchmark is slower than the stage's start, stop: revert this task only (Tasks 1 to 9 stand without it; stage 2's C loop then brings the values into the block itself) and record why in the spec.
- [ ] **Step 6:** update `CLAUDE.md`'s BD-J paragraph (the heap, the collector, the accessor rule), `docs/known-issues.md` (conservative roots; the heap limits by profile) and the spec's section 8 with the measurements. Commit: `feat(bdj): a thread's values in the block; stage 1 measured`.

## After the stage

The `tvos-spike` branch merges this one and its own intrinsics (`tvos-spike/js/bdj-pixels.ts`, `bdj-fills.ts`) are converted to the accessors there; the television is measured on both discs to confirm nothing got slower before stage 2 is planned.
