# A native interpreter loop for BD-J — Design Spec

Status: Approved by the owner 2026-12-14. Stage 0 done; stage 1 (Java's objects in one block of memory, with their
own collector) complete 2026-12-14; stage 2 (the C loop, its collector in C, and a native host on the Mac) built and
measured 2026-12-15 (section 10), not yet switched on in the player. A thread the C loop runs keeps its values (frames,
locals and operand stack) in the block; a thread the TypeScript interpreter runs keeps them in a JavaScript array, since
only the loop reads them there. Follows `2026-12-14-bdj-interpreter-speed-design.md` (its section 6 and the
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
- **Objects**: a 16-byte header (class id; identity hash; the index of the object's monitor in the monitor table, 0
  for none; an array's length, or another object's index in the native-data table), then fields at fixed offsets by
  type size, or the array's elements packed by element type. A reference is the object's offset in the block, 0 for
  null.
- **Monitors**: a table in the block, one entry per object whose monitor has been used (owner thread's token, count,
  flags, the object), given by TypeScript at the monitor's first use and freed when a collection frees the object.
  Both interpreters read and write it, so a monitor taken in either is taken for both; the threads blocked on a
  monitor or waiting on it stay TypeScript's, and a flag in the entry tells the loop that a release must be
  TypeScript's. Since the table is memory a forged reference can write, TypeScript keeps its own copy of each entry's
  object, and the collector's roots, the sweep and every lookup go by that copy; each collection writes a changed
  word back, and until then the loop leaves that monitor to TypeScript.
- **The heap's header**: the allocator's state (bump pointer, free-list heads, bytes in use, collection accounting),
  the offsets and sizes of the start and mark bitmaps, which follow the header, and the size of the collector's
  reserve (4.4), all read and written by C and TypeScript alike, as `packages/bdj/native/layout.json` lays them out.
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
| A monitor that is held, has threads queued or has no entry yet, `wait`, `notify` | the scheduler's existing code |
| An allocation the fast path does not take (no room, a large span, the block to grow, every `multianewarray`) | carries out the instruction with TypeScript's allocator, which collects (4.4), grows the block or throws `OutOfMemoryError`, then calls `run` again after it |
| A `goto` carrying one of the class library's loop hooks | runs the hook over the frame's locals |

For a plain native (not synchronized, no intrinsic) the loop pushes the native's marker frame itself before it
returns; TypeScript runs the native and hands back a value through `bdj_native_done`, which pops the marker, and only
a native that throws, suspends or calls Java takes TypeScript's general path. Twenty small class-library calls the
loop finishes itself in their easy cases (`METHOD_C_CALL`: `Math.min` and `max` of ints, `System.arraycopy`, `String`'s `charAt`,
`getChars`, `indexOf`, `lastIndexOf`, `hashCode`, `equals`, `startsWith` and `String(char[], int, int)`, the two
`append(String)`, `HashMap.hash`, `Object.getClass` and `hashCode`, `Unsafe`'s object get, put and compare-and-swap
on reference arrays, and the float bits); every other case of the same call is left to TypeScript with the stack
untouched. A call that needs a class initialised first is given to C only once that class is.

The loop itself does: every arithmetic, stack, local, branch and switch instruction; field and array access with
their checks; `new` and `newarray` from the allocator's fast path; plain calls and returns; `checkcast` and
`instanceof` against the class tables; uncontended monitors and synchronized methods (owner and count in the monitor
table's entry); finding the handler of an exception already made. Longs are real 64-bit integers there; BigInt
remains only where TypeScript reads or writes one. Every method's code passes a structural check in TypeScript
before it is first written into the block (`code-check.ts`: instructions, locals, constant kinds, branch targets and
operand stack depths), and every address the loop forms from a reference is checked against the objects; natively
the block lies before an inaccessible reservation of at least 4 GiB, and C addresses it only as the block's base plus
a 32-bit offset, so code that forges a reference can fault but not reach outside.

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

`Unsafe`'s accessors refuse an offset outside the object they name (an instance offset is a field's slot, an array
offset an element's index) or of the wrong kind for the place, with `java.lang.InternalError`, in both modes: forged
data never reaches outside its object, and an offset out of range is undefined in Java. The loop finishes the
reference-array forms only for an index inside the array and leaves every other case to TypeScript; under the
collector's stress mode the puts and compare-and-swaps go to TypeScript, so that the stored reference is checked.

What the loop hands TypeScript as a reference without having read through it itself is checked by the driver before
any TypeScript code reads it: a call's arguments by the descriptor of the method called (the receiver included, in
every form of the call exit, the marker the loop pushed included), the arguments of every call a native or an
intrinsic asks for (an `Invoke`, whatever its target: reflection, method handles, upcalls, a thread's start; their
values may come from fields and arrays Java code wrote), a hooked method's reference parameters, a value a native's
continuation takes, and an exception an unwind passes on. Reflection's own natives test each element of the argument
array, and the receiver, before reading it, so that `Method.invoke` and `Constructor.newInstance` throw the
`VerifyError` themselves rather than wrapped in `InvocationTargetException`: the target was never entered. A
signature-polymorphic call is typed by its call site's descriptor, which its caller writes, so the values the
method-handle natives take as references by position (`linkTo*`'s trailing `MemberName`, `invokeBasic`'s handle) are
tested for an object of their class before anything reads through them; and `linkTo*` and `invokeBasic` resolve, as
in the JDK where they are package-private, only from the class library's own `java.lang.invoke` classes (anonymous
ones defined there included), any other caller getting `IllegalAccessError`. Each must be null or a live object of a Java class
(inside the objects, 8-aligned, its start bit set, its class one with a class), or the thread gets
`java.lang.VerifyError` from the instruction and the native, intrinsic, hook or continuation never runs. The
references a method's slots give it per call are computed once per method. What this leaves: an object of another
class than the descriptor's still reaches a native (only a typed verifier would refuse it); a reference the loop
stores in a field or an array element is not checked when it is stored, so a native reading that field later reads
what was stored; and the TypeScript interpreter's own field and array operations, when it runs the threads, check
nothing.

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
- With the C loop, the marking and sweeping are C's (`collect.c`, `bdj_collect`). TypeScript still gathers the roots
  (validating the exact ones), and writes a collection record, each class id's reference layout from its own copy,
  the thread records, the roots and a mark stack into the room past the bump pointer; C checks every region, marks
  (threads conservatively, as TypeScript scans them), sweeps onto the same free lists, and answers; TypeScript then
  zeroes what it wrote and drops the side-table entries of freed objects. That room is the collector's reserve: bytes
  past the bump pointer that every allocator, C's and TypeScript's, leaves free, their count kept in a header word
  (8,264 in a heap on the C module's memory, 0 in any other), so a collection never grows the block and never finds no room
  however full the heap; roots that do not fit go to C in several calls. The two collectors leave byte-identical
  blocks. A heap the TypeScript interpreter runs keeps the TypeScript collector.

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
  prototype lacks. The estimate for a disc is six to ten times, not fifteen. Measured at the end of stage 2 on the
  Mac without a JIT, a disc's Java start-up was 1.26 and 1.59 times faster (section 10).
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

Stage 2 settled the first three: monitors went into a table in the block (4.1), the allocator's state and bitmaps
into the block's header, and a thread the loop runs keeps its values and frame records in the block, scanned
conservatively by both collectors.

## 10. Stage 2 measurements (2026-12-15)

All on an M-series Mac, with nothing else heavy running. Four engines run `interp-bench.ts`:

- the TypeScript interpreter in JavaScriptCore with the JIT off (`sh tools/bdj-bench/run-jsc.sh`);
- the native host (`sh tools/bdj-bench/native-host/run.sh`): the C compiled for the machine, in a `JSContext` with
  `JSC_useJIT=0`, the block reserved by the program and handed to JavaScript as an `ArrayBuffer` without a copy, and
  the loop's entry, the allocator and the collector given to JavaScript through JavaScriptCore's C API, as the Apple
  TV app will host them. The host is signed with the right to a JIT, so that the variable is what turns it off; it
  checks, by timing a counting loop, that the JIT is off;
- Node in TypeScript mode (`npx tsx tools/bdj-bench/interp-bench.ts`);
- Node with the C loop as WebAssembly (the same with `BDJ_NATIVE=1`).

`run.sh disc <alias>` runs a local BD-J disc's start-up in the host instead (`ENGINE=c` or `ts`; `PROFILE=natives`
times every native, intrinsic and loop hook). Figures are the medians of three runs taken alternately, each run's
own figure the median of its five rounds.

### The figures at the end of the stage

| `interp-bench.ts` | cold | warm | collections in the five rounds |
| --- | --- | --- | --- |
| TypeScript, JavaScriptCore, no JIT | 402 ms (394 402 402) | 1,292 ms (1,292 1,286 1,300) | 2, 55 to 58 ms |
| C loop, native host, no JIT | 396 ms (394 396 403) | 136 ms (135 136 137) | 4, 8 to 9 ms |
| TypeScript, Node | 42 ms (43 42 42) | 104 ms (106 103 104) | 2, 6 to 7 ms |
| C loop as WebAssembly, Node | 56 ms (56 56 60) | 64 ms (64 64 63) | 4, 7 to 8 ms |

Every run printed every program's output right. A warm round makes 25,795 exits for 20.03 M instructions (1.3 per
1,000), the same in the host and in Node: CALL 22,863, BUDGET 1,920, NO_ROOM 360, RETURNED 300, THROW_NEW 220,
MONITOR 60, RESOLVE 52, THROW 20. In the host that round is 54 ms inside the loop (2.7 ns an instruction, 39% of the
round) and 83 ms of JavaScript after its exits (3.2 µs an exit; a CALL exit 3.0 µs). A call of a C function from
JavaScript costs about 21 ns there.

Single instructions (`micro`, ns a turn over the empty loop; the empty loop's own turn first):

| | empty loop | add | static call | virtual call | `getfield` | `new Object` | native `hashCode` | synchronized call | `charAt` | `Integer.valueOf` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| TypeScript, JSC no JIT | 114 | 101 | 379 | 459 | 88 | 395 | 968 | 995 | 584 | 1,676 |
| C loop, native host | 4 | 3 | 11 | 14 | 3 | 7 | 9 | 15 | 11 | 50 |
| TypeScript, Node | 22 | 17 | 58 | 85 | 25 | 41 | 71 | 67 | 56 | 207 |
| C loop as WebAssembly, Node | 14 | 14 | 32 | 54 | 23 | 31 | 48 | 87 | 70 | 192 |

`micro` makes 25 collections: 1,210 ms in all in TypeScript without a JIT (48 ms each), 35 ms in C in the host (1.4 ms
each). Per program (`each`, ns an instruction, TypeScript without a JIT / the host / Node TypeScript / Node
WebAssembly): Arith 73 / 7 / 10 / 3, Arrays 47 / 3 / 5 / 2, Exceptions 82 / 17 / 37 / 5, Strings 72 / 7 / 11 / 4,
Collections 71 / 6 / 6 / 3, Reflect 83 / 15 / 7 / 5, Sorted 71 / 6 / 5 / 3.

**The bar for this measurement.** Set for the measurement on the Mac, on the benchmark's warm round: under 400 ms in
the native host (TypeScript without a JIT took 1,291 ms at the end of stage 1), and Node with the C loop no slower
than Node in TypeScript mode. Both are met: 136 ms in the host; 64 against 104 ms in Node.

**Section 5's "no browser slower".** Met on warm rounds and on both discs' start-up in Node (below). Not met on the
benchmark's cold round in Node: 56 against 42 ms, because a new JVM writes every class's and method's records and
checks each method's code before it runs. This is open: it is to be recovered, or accepted by the owner, before the
C loop is switched on in browsers. Section 5's gate on the television is not decided by these figures; the section 2
goals there are measured in the Apple TV app.

### Real discs (Java's time to the first playlist call)

The two local BD-J discs, BDJ_DISC_A and BDJ_DISC_B. In the host with the JIT off (`run.sh disc`); in Node with its
JIT (`tests/bdj/bench-startup.ts`).

| | BDJ_DISC_A | BDJ_DISC_B |
| --- | --- | --- |
| host, no JIT: C loop / TypeScript | 8,809 / 11,071 ms (1.26×) | 2,502 / 3,968 ms (1.59×) |
| host, no JIT, wall to the same point: C / TypeScript | 10,636 / 13,595 ms | 2,777 / 4,325 ms |
| Node, JIT: C loop as WebAssembly / TypeScript | 886 / 1,052 ms (1.19×) | 468 / 681 ms (1.46×) |
| instructions (C loop's count) | 43.06 M | 30.08 M |
| exits per 1,000 instructions | 8.9 | 10.6 |
| collections: C (C engine) / TypeScript (TypeScript engine), each | 6, 8.5 / 27 ms | 4, 7.8 / 28 ms |

Where the C engine's Java time goes in the host, from one run with every native timed (its own Java time 9,077 and
2,679 ms):

| | BDJ_DISC_A | BDJ_DISC_B |
| --- | --- | --- |
| inside the C loop | 161 ms (1.8%), 3.7 ns an instruction | 113 ms (4.2%), 3.8 ns an instruction |
| natives', intrinsics' and loop hooks' own work (JavaScript, as in the TypeScript engine) | 6,915 ms (76%) | 787 ms (29%) |
| exit overhead (the JavaScript around that work, resolution and class loading) | 1,949 ms (21%) | 1,747 ms (65%) |
| collector (C) | 52 ms (0.6%) | 32 ms (1.2%) |

| exit overhead by kind | BDJ_DISC_A | BDJ_DISC_B |
| --- | --- | --- |
| RESOLVE (61,135 and 57,822 exits; most of it class loading, which TypeScript mode pays too) | 1,080 ms | 1,039 ms |
| CALL, beyond the callee's own work (264,945 and 205,632 exits) | 673 ms (2.5 µs each) | 525 ms (2.6 µs each) |
| HOOK, beyond the hook (23,447 and 25,215) | 92 ms (3.9 µs each) | 76 ms (3.0 µs each) |
| INIT_CLASS (16,547 and 16,403) | 51 ms | 51 ms |
| RETURNED, MONITOR, NO_ROOM, BUDGET and THROW | 97 ms | 83 ms |

The rows sum to about 2% more than the total: natives run while a class loads are charged to RESOLVE and also taken
out of the CALL row with the rest of the natives' own work.

The own work of BDJ_DISC_A is mostly decompressing jars (`Inflater.inflateBytes`, 2.4 s), decoding and drawing images
(`drawImageN` 1.9 s, the `setPixels` and `PNGImageDecoder.produceImage` hooks 1.4 s, `Libbluray.updateGraphicN` 0.4
s), the same in both engines; BDJ_DISC_B's is class loading and decompressing.

**The benchmark's gain does not carry to real discs.** The C loop runs the benchmark's warm round 9.5 times faster
than the TypeScript interpreter without a JIT, and a disc's start-up only 1.26 and 1.59 times. The benchmark is
almost all instructions; a disc's start-up is not. The loop itself is a few per cent of a disc's Java time; the rest
is the natives' own JavaScript work, resolution and class loading, and the exits around them, which neither the loop
nor a faster exit removes. A menu key press, measured on the same discs with the host on 2026-12-15 before the exit
work below, took the same 22 to 26 ms in both engines: about 90,000 instructions at about 20 exits per 1,000.

### How each piece moved the figures

| Piece (2026-12-14 to 2026-12-15) | Figures, before → after |
| --- | --- |
| The driver complete, every suite in native mode | Node warm with the C loop 217 ms against 111 for TypeScript; 14.8 exits per 1,000 |
| Monitors in the block (C takes uncontended monitors and synchronized methods), a cheaper call of a native | Node warm 218 → 91 ms, cold 82 → 72 ms; exits 14.8 → 6.8 per 1,000 (MONITOR 120,717 → 81 a round) |
| The first twelve library calls finished in C | Node warm 91 → 77 ms; exits 6.8 → 2.8 per 1,000 |
| The native host, first measured | host warm 250 ms, cold 490 ms; 5.1 µs of JavaScript a CALL exit; a native `hashCode` 3,354 ns, against 1,122 in TypeScript without a JIT |
| The driver's exit path made lean (no argument arrays, records read directly) | host warm 246 → 188 ms; a CALL exit 5.0 → 3.4 µs; native `hashCode` 3,365 → 1,411 ns; Node warm 77 → 71 ms |
| The first disc start-ups in the host (on a loaded machine) | Java C / TypeScript: BDJ_DISC_A 10,165 / 12,170 ms, BDJ_DISC_B 3,041 / 4,340 ms |
| The collector in C | per collection without a JIT: the bench 20 → 2.3 ms, `micro` 49.5 → 1.4 ms, BDJ_DISC_A 36 → 9 ms, BDJ_DISC_B 33 → 8 ms; disc Java (C / TypeScript, a quiet machine) 9,083 / 10,780 and 2,894 / 4,120 ms |
| Exits cut: the marker frame pushed by C, the next pc from the caller's record, eight more library calls in C, a cheaper code check | host warm 187 → 145 ms; disc Java 9,083 → 8,824 and 2,894 → 2,612 ms; exit overhead 2,269 → 1,993 ms (−12%) and 2,078 → 1,796 ms (−14%) |

The exit work missed both of its bars: exit overhead was to fall by 40% and fell by 12% and 14%; Java's time was to
fall to 8,311 and 2,188 ms and fell to 8,824 and 2,612 (−2.9% and −9.7%). What it left is class loading and the
natives that do the host's work (decompressing, images, jar manifests, reads), which the exits cannot remove.

This table's figures were each taken when its piece was finished, against the figures just before it; its last row's
disc figures (8,824 and 2,612 ms; exit overhead 1,993 and 1,796 ms) come from the runs at the commit that ended the
exit work. The tables above are the medians of runs taken again at the stage's final commit, which changed only
`Unsafe`'s bounds: 8,809 and 2,502 ms, exit overhead 1,949 and 1,747 ms. Both reckon the overhead the same way (Java's
time less the time in C, the natives' own work and the collector, from one run with every native timed); the
difference between them is the spread between runs.

### Costs accepted

- TypeScript mode, JavaScriptCore without a JIT: +8.1% for stage 1 (accepted 2026-12-14), and a further +2.0% for
  monitors in the block (accepted 2026-12-15). Node with a JIT shows neither.
- The C loop allocates more than TypeScript mode over the benchmark's rounds (40 against 25 MB: the records and code
  it writes into the block) and collects twice as often, each collection far cheaper.

## 11. Decisions (the owner)

2026-12-14:

- The Apple TV app is meant to become a real part of the project, given that it is feasible; this work has its main
  user there.
- A long-lived branch that changes about 40 files of the BD-J package over weeks is accepted; other BD-J work waits
  or is merged into it.

2026-12-15:

- The further +2.0% of TypeScript mode without a JIT is accepted (section 10).
- The next stage moves natives into C or host code: image decoding and drawing, and decompression, which are most of
  a disc's start-up in either engine. It is designed separately.
