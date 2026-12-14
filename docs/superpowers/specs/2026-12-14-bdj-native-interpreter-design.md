# A native interpreter loop for BD-J — Design Spec

Status: Approved by the owner 2026-12-14. Stage 0 done; stage 1 (Java's objects in one block of memory, with their
own collector) complete 2026-12-14. The thread's values (frames, locals and operand stack) are still a JavaScript
array: they move into the block with the C loop in stage 2, because only that loop reads them there and a move before
it would only add cost (4.2). Follows `2026-12-14-bdj-interpreter-speed-design.md` (its section 6 and the
measurements at its end).

## 1. Why

The BD-J JVM is written in TypeScript. Where JavaScript is compiled (every supported browser in its normal mode) a
Java instruction costs about 7 ns and menus feel immediate. Where it is not, the interpreter is itself interpreted:

- the Apple TV app (JavaScriptCore in an app has no JIT): about 40 ns an instruction on an A12 after the TypeScript
  work of the earlier spec. One disc is fine at that speed. Another starts in 25 s (19 s of it Java) and animates a
  change of menu at 8 to 10 frames a second, each frame about 100 ms of Java with no hot spot left: 61% is the disc's
  own menu toolkit, tens of thousands of small calls;
- Safari in Lockdown Mode and any other browser without a JIT (which stage 0 showed this work cannot help: section 8);
- iPhone and iPad start-up, which misses its 10 s target by about a second even with a JIT (`docs/roadmap.md`).

The loop prototype runs a simple instruction in 2.2 ns and a call with its return in about 24 ns on the same A12,
some fifteen times faster than the TypeScript interpreter there. The TypeScript interpreter has perhaps 15% left in
it. The disc that lags needs three to four times.

## 2. Goals, non-goals, anti-goals

Goals

- On the Apple TV, the lagging disc's menu changes at 25 frames a second or better, and its Java start-up work falls
  from 19 s to under 5 s.
- In browsers with a JIT, BD-J is no slower anywhere than today, and start-up is measurably faster on an iPhone.
- The same Java behaviour: the conformance suite, the libbluray trace goldens and the intrinsics comparisons pass
  with the native loop exactly as with the TypeScript interpreter.
- One source for the loop, built natively for the television and to WebAssembly for browsers.

Non-goals

- A JIT, or ahead-of-time compilation of a disc's classes: tvOS forbids generated code, and the loop is enough.
- Moving the JVM's natives (drawing, reflection, class loading, files, fonts; about 31 files of TypeScript) into C.
  They stay in TypeScript and reach Java's objects through the shared memory. Only natives measured as hot move.
- Real threads. Java's threads stay green threads scheduled by the TypeScript scheduler.
- Removing the TypeScript interpreter. It stays as the reference and as the fallback where WebAssembly is
  unavailable.

Anti-goals

- Two heaps, or two object layouts, to keep in step. There is one heap; both interpreters and every native use it.
- A collector pause a viewer can see in a menu animation.
- Copied code from HotSpot, GNU Classpath or JamVM (the repository's standing rule).

## 3. Approaches

**A. A Swift interpreter with a Swift heap, television only.** The fastest to a result on the television. But it does
nothing for browsers, the natives would have to be rewritten in Swift or reach Swift objects through a slow bridge,
and it makes a second JVM to keep equal to the first.

**B. The loop in C over one flat memory that the TypeScript natives share (chosen).** Java's objects, the threads'
value arrays and the methods' code live in one block of memory. The C loop runs instructions on it; everything rare or
intricate (resolving a reference, loading a class, a native method, a contended monitor) makes the loop return to
TypeScript, which does the work on the same memory and calls the loop again. The same C compiles natively for the
television and, through the pinned emsdk the decoders already use, to WebAssembly, whose linear memory is that block.
The cost: every TypeScript native that touches a Java object changes from JavaScript objects to that memory, and the
JVM needs its own collector.

**C. The whole JVM in C.** Faster again at the edges, but it rewrites about 15,000 lines that work, including
everything ported from libbluray's behaviour, for gains B gets most of.

B is chosen: it serves both hosts from one source, keeps the natives, and its largest piece (the heap) can be done
and shipped before any C runs.

## 4. Design

### 4.1 Memory

One block (a WebAssembly memory in browsers; in the app, memory the app allocates and hands to JavaScriptCore as an
ArrayBuffer without copying). It grows in browsers by the WebAssembly memory growing; TypeScript never keeps a typed
array view across a call that may grow it. It holds:

- **Thread value arrays**: what `JThread.values` is today, 8 bytes a slot. An int, float or reference uses the low
  4 bytes; a long or double the whole slot of its first of two slots (the second is unused, as the JVM's layout
  has it).
- **Frame records**: per thread, a small fixed record per frame (method, base, sp, pc, next pc, flags), in place of
  `JFrame` objects. Stack traces and reflection read them.
- **Objects**: a 16-byte header (class id; flags and identity hash; monitor word; array length), then fields at
  fixed offsets by type size, or the array's elements packed by element type. A reference is the object's offset in
  the block, 0 for null.
- **Method code**: each method's quick code (the `Int32Array` of the earlier spec, same pcs), its exception table and
  the table its quick forms index.
- **Class tables**: per class, the vtable, the field layout the collector needs (which offsets hold references),
  the static slots, the superclass chain for type checks.

Strings, class files, the constant pools and everything about loading stay TypeScript objects; the block holds what
the loop reads.

### 4.2 The loop

`run(thread, budget)` in C carries out instructions until something it does not do itself, then returns a reason:

| Reason | TypeScript then |
| --- | --- |
| Budget spent, or the thread is done | schedules, as now |
| A native method or an intrinsic kept in TypeScript | runs it against the memory, stores the result, calls `run` again |
| An unresolved reference | resolves it, rewrites the instruction to its quick form (as the TypeScript interpreter does now) |
| A class to initialise or load | runs the initialiser or the loader |
| An exception to raise that needs an object made (most do) | makes it and unwinds |
| A monitor that is held, `wait`, `notify` | the scheduler's existing code |
| No room to allocate | collects (4.4), then calls `run` again |

The loop itself does: every arithmetic, stack, local, branch and switch instruction; field and array access with
their checks; `new` and `newarray` from the allocator's fast path; plain calls and returns; `checkcast` and
`instanceof` against the class tables; uncontended monitors (owner and count in the header's monitor word);
finding the handler of an exception already made. Longs are real 64-bit integers there; BigInt remains only where
TypeScript reads or writes one.

There are no calls from C back into TypeScript: the loop only returns. That keeps the WebAssembly and the native
builds identical in shape and makes the crossing cost one call per exit.

### 4.3 The TypeScript side

A Java object in TypeScript becomes its offset (a number) instead of a JavaScript object. The natives change
accordingly: `o.fields[slot]` becomes a read at the class's offset for that field; `arr.data` becomes a typed-array
view of the elements, made when needed; `nativeData` becomes a side table keyed by offset, cleared when the
collector frees the object; object identity is number equality. About 400 places in about 40 files change, behind a
small accessor module, mechanically for the most part. The intrinsics and loop hooks that exist only to dodge slow
bytecode (text scanning, array fills, the PNG row loop) are measured again and removed where the loop makes them
unnecessary; the pixel loops stay.

The TypeScript interpreter is changed to the same memory too. It is how the heap is proven before any C runs, and
it remains the fallback.

### 4.4 Collection

Java's objects are no longer JavaScript's to free. The collector is mark and sweep and does not move objects, so
TypeScript may hold offsets and the layout of 4.1 never shifts under a view. Free space is kept in size classes.

- Roots: the threads' value arrays, scanned conservatively (a slot that looks like an object's offset keeps it:
  slots are untyped); the statics, interned strings and class mirrors, exactly; and a table where a TypeScript native
  registers an object it holds across a suspension.
- Objects are traced exactly, from each class's field layout.
- It runs only when the loop has returned: when allocation fails, and by preference between a menu's frames once
  enough has been allocated since the last run. Its pause on a real disc's heap is measured in stage 0; if it would
  show in an animation, marking is split across the scheduler's slices before stage 2 ships.

### 4.5 Builds and layout

`packages/bdj/native/` holds the C (original code, LGPL-3.0-or-later). `npm run wasm:build:bdj` builds `bdj.wasm`
with the pinned emsdk, committed like the other modules and rebuilt only by that command; CI's `wasm.yml` checks it.
The television app compiles the same files. The BD-J worker loads the module when WebAssembly is available and
otherwise runs the TypeScript interpreter; `?bdjnative=0` forces the latter for tests.

## 5. Stages

Each stage ends with the full BD-J test suite passing and a measurement recorded here. The work stops, and the
owner decides, at any gate that fails.

**Stage 0: measurements (days).** Before any design is fixed: the cost of one return-and-call between the loop and
JavaScript, in JavaScriptCore without a JIT on the television and in each browser; the prototype loop as WebAssembly
against the TypeScript interpreter in each browser with a JIT (it must not be slower); whether Lockdown Mode allows
WebAssembly at all (if not, Lockdown Mode stays on the TypeScript interpreter and is no longer a reason); the size
of a real disc's live heap and a mark-and-sweep pass over that much.
*Gate:* a crossing under 2 µs on the television, and the WebAssembly loop no slower than today with a JIT.

**Stage 1: the heap in the block, still interpreted in TypeScript (the largest stage).** The allocator, the
collector, the accessor module, every native and intrinsic moved to them, the TypeScript interpreter on the new
memory. Shippable alone.
*Gate:* behaviour identical; with a JIT no slower than before; without one no slower.

**Stage 2: the C loop.** The instructions of 4.2 with the returns of the table, behind the fallback switch. The
conformance suite, the intrinsics comparisons and the trace goldens run against both interpreters.
*Gate:* the goals of section 2 on the television; no browser slower.

**Stage 3: what the measurements then show.** Hot natives into C, incremental marking, removing intrinsics the loop
made unnecessary.

## 6. Risks

- **Stage 1 is a wide change** to code that works, with no speed to show until stage 2. It is mechanical, and the
  comparison tests are strict, but it is the bulk of the time. Estimate: weeks.
- **Crossings.** A disc that calls small natives very often pays one crossing each. Stage 0 measures the cost;
  stage 3 moves the worst into C.
- **Conservative roots** can keep a dead object alive for a while. That costs memory, never correctness; the
  constrained profile's limits are checked on an iPhone.
- **The prototype measured a loop**, seven small programs with a toy heap. Real code has checks and exceptions the
  prototype lacks. The estimate for a disc is six to ten times, not fifteen.
- **Memory**: one block sized for the heap limit of the memory profile, in addition to today's JavaScript heap
  until stage 1 removes Java's objects from it.

## 7. Testing

- Everything that exists runs against both interpreters: `tests/bdj/conformance`, `tests/bdj/intrinsics.test.ts`,
  the JVM's unit tests, the `bdj-trace` goldens through `replay-player.ts`, the BD-J E2E on every project.
- New: the allocator and the collector on their own (random graphs of objects, roots removed, everything
  unreachable freed and nothing reachable touched); every return reason of the loop; a stress run that collects
  at every allocation.
- `tools/bdj-bench/interp-bench.ts` gains the native loop as a third engine; the television measurements are
  repeated on both discs.

## 8. Stage 0 results (2026-12-14)

The loop prototype in C (`tools/bdj-bench/c-loop/`, `sh run.sh`), one source built natively and to WebAssembly,
against `interp-bench.ts micro`. All on an M-series Mac unless said.

| | A simple instruction | A call with its return |
| --- | --- | --- |
| TypeScript interpreter, JIT on (today's browsers) | about 7 ns | |
| TypeScript interpreter, JavaScriptCore JIT off | 29 ns | about 200 ns |
| C, native | 0.6 ns | about 1.5 ns |
| C as WebAssembly, Node | 0.7 ns | about 2 ns |
| C as WebAssembly, JavaScriptCore | 0.6 ns | about 2 ns |
| C as WebAssembly, JavaScriptCore JIT off | 24 ns | about 250 ns |
| Swift, native (the first prototype) | 1.3 ns | about 8 ns |
| Swift, native, Apple TV (A12) | 2.2 ns | about 24 ns |

- **Browsers with a JIT gain too**: the loop as WebAssembly is about ten times faster than the TypeScript interpreter
  there. The first gate passes.
- **A browser with no JIT gains nothing**: WebAssembly interpreted is as slow as the TypeScript interpreter
  interpreted. Lockdown Mode is therefore no longer a reason for this work, and whether it allows WebAssembly does
  not matter; such browsers stay on the TypeScript interpreter.
- **C is about twice as fast as the Swift prototype** natively, so the television should do better than the 2.2 ns
  measured with Swift.
- **A crossing** (a call from the script into the app and back) costs 540 ns on the television through
  JavaScriptCore's C API and 1,115 ns through a block, against a gate of 2,000 ns. A warm benchmark round makes
  about one native or intrinsic call per 190 instructions, so a menu frame of 300,000 instructions pays about 1 ms
  in crossings. The app must use the C API for the loop's entry.
- **The heap** (`tests/bdj/heap-census.ts` on the two local BD-J discs): start-up allocates 280,000 to 300,000 objects
  (38 to 60 MB in the layout of 4.1) and 70,000 to 80,000 are alive at the first playlist (21 to 44 MB, most of it a
  few 8 MB pixel arrays the collector does not scan). Marking that many objects is a few milliseconds natively, so a
  whole collection fits between two frames and incremental marking is not expected to be needed.

Both gates pass. Stage 1 is next.

## 9. Stage 1 measurements

`sh tools/bdj-bench/run-jsc.sh` (JavaScriptCore, JIT off) and `npx tsx tools/bdj-bench/interp-bench.ts` (Node, JIT on),
warm, medians of three runs before and after each step.

| Step | JSC no JIT warm | Node JIT warm |
| --- | --- | --- |
| The natives through the accessor module | 1,222 → 1,255 ms | 105 → 106 ms |
| The intrinsics through the accessor module | 1,257 → 1,270 ms | 109 → 109 ms |
| The loader, threads, runtime and session through it | 1,319 → 1,293 ms | 110 → 115 ms |
| A quick form for each kind of field; the tests through the module | 1,219 → 1,216 ms | 104 → 103 ms |
| An object's class through the module | 1,202 → 1,240 ms | 104 → 102 ms |
| Java's objects in the block, with the collector | about 1,240 → 1,310 ms | 106–108 → 104–110 ms |

The storage change misses the 5% limit with no JIT (about 5.7%): a field, array or class read through a typed array
costs a few nanoseconds more than a JavaScript property read when nothing is compiled. A collection at about 10 MB
live takes 2 to 5 ms in Node and 41 to 82 ms in Node with `--jitless`. The owner accepted this step's miss of 5.7%
(2026-12-14): stage 1 is finished and stage 2 follows at once, and stage 1 is not put on the television in between.
The whole stage's figure is in the closing table below.
The last step was measured base and changed alternately, three times each (the machine's own drift between runs was
about 1 to 2 per cent). For this step JavaScriptCore without a JIT stays about 5 per cent slower: a field, array element or class read
through a typed array costs a few nanoseconds more than through a JavaScript object there (an isolated `getfield`
about 5 ns, about 20 ns in the bench's loop), and a collection costs 40 to 50 ms for a heap of 6 to 9 MB, nearly all of
it the sweep's walk over dead objects.

### Stage 1 closed (2026-12-14)

Stage start (2c0b9f1f, before the objects moved) against stage end, `run-jsc.sh` and `interp-bench.ts` run alternately,
three times each, the median of the three runs' medians of five rounds; the base worktree is a detached checkout.

| | Stage start | Stage end | Change |
| --- | --- | --- | --- |
| JavaScriptCore, no JIT, warm | 1,194 ms (1,190 1,198 1,194) | 1,291 ms (1,309 1,291 1,274) | +8.1% |
| JavaScriptCore, no JIT, cold | 391 ms | 401 ms | +2.6% |
| Node, JIT, warm | 104 ms (107 104 102) | 104 ms (104 104 103) | 0% |
| Node, JIT, cold | 40 ms | 42 ms | +5% |

The no-JIT figure is above the 5% limit, and above the 5.7% of the storage step alone, which is what the owner
accepted first; the owner accepted the 8.1% for the whole stage on 2026-12-14, on the same footing (stage 2 follows at
once, and stage 1 is not put on the television in between). The machine's drift
between runs is about 1 to 2%, and the three runs of each side lie apart by far less than the 97 ms between them. Single instructions
(`run-jsc.sh 1 micro`, ns over the empty loop, stage start then end): an add 101 → 102, a static call 390 → 386, a
virtual call 438 → 450, `getfield` 86 → 95, `getstatic` 67 → 56, `new Object` 212 → 350 (the allocation now writes a
header and records the object in the thread's holds). Per program (`run-jsc.sh 1 each`, ns an instruction): Arith 65 →
71, Arrays 46 → 46, Exceptions 71 → 84, Strings 66 → 70, Collections 64 → 70, Reflect 73 → 81, Sorted 65 → 70.

The heap (`tests/bdj/heap-census.ts`, the two local BD-J discs): start-up allocates 295,360 and 314,058 objects (61.0
and 38.8 MB), and 79,416 and 88,365 are alive at the first playlist (44.1 and 21.2 MB, the largest object 8.29 MB).
These are close to the stage 0 estimate (70,000 to 80,000 alive, 38 to 60 MB allocated). The benchmark's heap line, with the JSC no-JIT run: 25 collections took 1,108 ms in
all (about 44 ms each) for 216 MB allocated, 6.3 MB in use after the last, in a block of 34 MB. The JVM's memory
figures now carry the heap's use, block, maximum, collections and collecting time.

Stress mode now also checks the reference a store writes, and under it a thread holding more than 10,000 entries
outside any native scope throws (a leak detector for start chains that never use `inScope`).

### What stage 2 inherits

Facts about the storage as stage 1 left it, for whoever writes the C loop:

- The header is four 32-bit words: the class id at +0; the identity hash at +4 (low 31 bits; the top bit is reserved
  and stays 0, since the collector marks in a bitmap of its own); at +8 an index into the monitor side table (0: no
  monitor), not an owner and count as section 4.2 planned, so an uncontended monitor in C needs that table or a new
  header word; at +12 an array's length, or, for an object that is not an array, an index into the native-data
  table (0: none).
- The allocator's state lives in JavaScript, outside the block: the size classes' free-list heads, the object-start
  bitmap, the bump pointer and the byte counters. Before a C allocation fast path exists it must move into the block
  with one owner, read and written by C and TypeScript alike.
- A thread's values (its frames' locals and operand stacks) are still a JavaScript array, scanned conservatively.
  Once they are 8-byte untyped slots in the block, the low words of longs and doubles will look like references
  and pin objects too.
- The held lists and the natives' scopes are keyed by the thread's frame count, and depend on the marker frame a
  native call pushes.
- A quickened `getstatic` or `putstatic` holds the absolute address of its field. Statics objects never move: a
  class's statics are laid out before its statics object is made, and none is added after.
- `Unsafe`'s offsets are field slots and element indexes, not byte offsets.
- A typed view of the block must be taken after the last thing that can allocate (an allocation, a class load, an
  `Invoke`, a `Suspend`): the block is replaced when it grows. Stress mode detaches the old buffer then, so a stale
  view reads as empty, as a WebAssembly memory's old buffer will.
- Collections run only at slice boundaries, from the scheduler, and through the allocating instructions' retry (an
  instruction that finds no room ends the slice so that a collection runs, then tries once more).
- Whether a collection's pause shows in a menu animation depends on the bytes allocated per frame, which has not
  been measured.

## 10. Decisions (the owner, 2026-12-14)

- The Apple TV app is meant to become a real part of the project, given that it is feasible; this work has its main
  user there.
- A long-lived branch that changes about 40 files of the BD-J package over weeks is accepted; other BD-J work waits
  or is merged into it.
