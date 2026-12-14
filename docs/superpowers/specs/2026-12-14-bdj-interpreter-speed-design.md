# BD-J interpreter speed where JavaScript has no JIT — Design Spec

## 1. Why

Seikou's JVM runs Java one bytecode at a time in a TypeScript interpreter (`packages/bdj/src/jvm/interpreter.ts`).
Where the JavaScript engine has a JIT, that costs about 7 ns per Java instruction, and BD-J menus feel immediate. Where
it has none, the same work costs about 12 times more:

- the Apple TV app (JavaScriptCore in an app has no JIT): on an A12 the interpreter runs about 3 million Java
  instructions a second, a menu move of about 290,000 instructions takes 90 to 220 ms, and one disc takes 27 s from
  start to its first menu drawing;
- Safari in Lockdown Mode, and other browsers without a JIT;
- in part, start-up on iPhones and iPads, which miss the 10 s cold-start bar by 0.8 to 1.6 s (roadmap).

The heavy loops (inflate, PNG rows, span blending, the plane copy) have been moved out of Java on the Apple TV spike;
what remains is ordinary Java (lists, hash maps, strings, calls) with no single hot spot. The only lever left is the
cost of each instruction.

## 2. Goals and non-goals

Goals:

- Fewer JavaScript steps per Java instruction in the interpreter, measured in JavaScriptCore with its JIT off.
  Target: the benchmark's warm run (§4) from 1,747 ms to under 800 ms, its cold run from 417 ms to under 300 ms.
- No slower where a JIT exists (Node and JavaScriptCore with their JITs on, `tests/bdj/bench-browser.ts`).
- Identical behaviour: every conformance program, bdj-trace golden and replay test unchanged.
- Keep a native interpreter (Swift for the Apple TV, or WebAssembly) possible, and know what it would cost (§6).

Non-goals:

- A second JVM. A native interpreter is assessed here, not built.
- New Java features, or changes to what Java sees (verifier, class loading order, exceptions, threads).
- The JIT (`jit.ts`): it stays as it is unless a stage needs a change it can't take (§5, open question).

## 3. Measured so far

`tools/bdj-bench/interp-bench.ts` runs the conformance programs (`tests/bdj/conformance/`), checking each one's output
against HotSpot's. Cold: a new JVM boots and runs all nine once. Warm: the seven that print the same on a second run,
20 times in one JVM (19.6 M Java instructions, one call every 17).

| Engine | Cold | Warm | Per instruction (warm) |
| --- | --- | --- | --- |
| Node, JIT on | 49 ms | 134 ms | 7 ns |
| Node, `--jitless` | 350 ms | 1,751 ms | 89 ns |
| JavaScriptCore, JIT on | 41 ms | 130 ms | 7 ns |
| JavaScriptCore, JIT off (`run-jsc.sh`) | 417 ms | 1,747 ms | 89 ns |

All on an M-series Mac. A simple JavaScript step costs about 1.3 ns with the JIT off, so a Java instruction is about 40
of them. A V8 profile with no JIT puts about 70% of the time in the instruction loop (dispatch, operand decoding, the
budget count, constant lookups), about 13% in calls (a frame object and two arrays made per call, arguments copied),
and the rest in zip inflating and class-file parsing (start-up only). A disc's start-up (`tests/bdj/bench-startup.ts`)
gives the same picture: Java 1.15 s with V8's JIT, 9.5 s without.

## 4. Approaches considered

- **Tune the TypeScript interpreter (chosen).** One JVM, every host gains, each step measured and kept only if it
  helps. Realistic ceiling: 10 to 15 JavaScript steps per instruction, so 2 to 3 times faster.
- **The JIT.** It turns bytecode into JavaScript, which only pays where JavaScript itself is compiled; with the JIT
  off it measured no faster on the TV, and its compile time slowed start-up.
- **A native interpreter.** Far faster per instruction (§6), but it needs the heap moved out of JavaScript objects.
  Kept open, decided after stage 3 on measurements.

## 5. Design: the stages

Each stage is one or more commits on `bdj-interpreter-speed`, kept only if `run-jsc.sh` improves and no test changes.
Measured results go in §8 as they land.

### 5.1 Pre-decoded code (quickening)

On a method's first run, its bytecode is copied into an `Int32Array` (`JMethod.quick`) laid out **at the same pcs as
the bytecode**: an instruction's opcode word sits at its original pc and its decoded operands in the words after it
(every instruction is at least as many bytes long as the words it needs). Exception tables, line numbers, stack
traces, a frame's `pc` and the JIT's exits keep their meaning unchanged.

- Operands are decoded once: local indexes, signed constants, branch targets as absolute pcs, `tableswitch` and
  `lookupswitch` into a side table.
- Constant-pool references are resolved lazily, as now, and the instruction is then rewritten in place to a quick
  form that carries what was resolved, through a per-method table of resolved objects (`JMethod.refs`):
  `getfield`/`putfield` become a slot (narrow or wide); `invokevirtual` a vtable index; `invokestatic` and
  `invokespecial` the target method; `getstatic`/`putstatic` the class's static array and slot, but only once the class
  is initialised (until then the instruction keeps its checking form). `ldc` of a resolved constant becomes a load
  of the value. Failures still raise where and when they do now (`LoadPending`, linkage errors at execution).
- The interpreter's switch runs on the quick array; the bytecode stays for the JIT, the class-file readers and
  reflection.

### 5.2 Cheaper calls

One value array per thread holds every frame's locals and operand stack; a frame is a window on it (`base`, `sp`) and
a small record (`method`, `pc`, `nextPc`, `lock`). The caller's top `argSlots` values become the callee's first locals
with no copy (the JVM's frame layout allows it). Frame records are reused, not made per call. `method` and `pc` keep
their meaning for stack traces and reflection (the only readers outside the interpreter and the JIT). Intrinsics
already take `(stack, base)` and keep working with the thread's array. The JIT's reads of a frame's `stack` and
`locals` move to the window.

### 5.3 The time slice counted at branches and calls

The budget count runs on every instruction now. It moves to backward branches, calls and returns: straight-line code
is bounded by its method's length, so preemption stays timely and the scheduler's `preempted` flag is still honoured at
the same places.

### 5.4 Combined instructions

The benchmark counts adjacent instruction pairs; the most frequent (for example `aload_0` then a quick `getfield`,
`iload` `iload` then a compare-and-branch) get combined quick forms, written into the quick array where the pair
occurs and no branch lands between them. Chosen from counts, not guesses.

### 5.5 Later, only if measured

`long` values are BigInts, slow in every engine. Changed only if the warm benchmark or a disc's profile shows long
arithmetic as a real share.

## 6. A native interpreter: what it would take

Measured with JavaScriptCore's JIT off (the same loop in both): WebAssembly 156 ms, JavaScript 230 ms. WebAssembly is
interpreted too, but at about 0.5 ns a step against 1.3 ns, and a Java instruction needs fewer steps in WebAssembly
than in JavaScript. An estimate, not yet measured: 5 to 10 ns per Java instruction for a WebAssembly interpreter in
that mode, against 89 ns now; a Swift interpreter, compiled ahead of time, a few nanoseconds. With a JIT, WebAssembly is
compiled and faster still. Lockdown Mode is believed to turn WebAssembly off (to be checked), so there only the
TypeScript interpreter helps.

The obstacle is not the loop but the **heap**. Objects are JavaScript objects (`JObject.fields`, arrays as typed
arrays in `JArray.data`), and 31 files of natives and intrinsics read and write them directly. A native loop must
reach objects at native speed, so the heap would move into WebAssembly memory (or Swift's), with its own garbage
collector and roots, and the natives would go through an accessor interface. WasmGC is the other route (objects as
garbage-collected structs), but JavaScript can't read their fields without exported accessors, and whether
JavaScriptCore runs it with its JIT off is unknown.

What this plan does to keep the route open:

- **The quick format (§5.1) is the native loop's input.** A flat `Int32Array` with a table of resolved references
  is what a WebAssembly or Swift loop would execute; it is designed with that in mind (no JavaScript-only operands in
  the words; references by index into the table).
- **The frame layout (§5.2), one value array per thread with windows, is the native layout too.**
- **An inventory, not a refactor:** the list of every place natives touch object internals, with counts, goes in
  §8, so the accessor work can be sized. Nothing is moved behind accessors until a native loop is chosen.
- **The decision point:** after §5.2, if the warm benchmark stands well short of its target, or a menu move on the
  Apple TV still takes over 100 ms, the next step is a prototype WebAssembly loop for the `Arith` program (no
  objects), timed in JavaScriptCore with the JIT off on the Mac and on the TV, before any heap work.

## 7. Testing

- `tools/bdj-bench/run-jsc.sh` and `interp-bench.ts` (outputs checked on every run) before and after each stage.
- The conformance suite (`tests/bdj/conformance*.test.ts`, JIT off and forced), the interpreter and JIT unit tests,
  the bdj-trace goldens and the replay tests, all unchanged.
- New unit tests for each quick form: the instruction before and after quickening gives the same result, including
  a field or method whose class fails to load, a static access before and during class initialisation, and a branch
  into the middle of a combined pair.
- `tests/bdj/bench-startup.ts` on the local BD-J discs and `bench-browser.ts` in Chrome and WebKit, so hosts with a
  JIT don't slow down.
- On the Apple TV spike: start-up and menu-move times on the two BD-J discs measured so far.

## 8. Measurements and status

| Stage | JSC no JIT cold | JSC no JIT warm | Node JIT warm | Notes |
| --- | --- | --- | --- | --- |
| Baseline | 417 ms | 1,747 ms | 134 ms | |

Open questions for the owner:

- The JIT measured no faster on the Mac, the iPhone and the Apple TV. Keep it (adapting it to each stage), or
  retire it to simplify the interpreter's changes?
