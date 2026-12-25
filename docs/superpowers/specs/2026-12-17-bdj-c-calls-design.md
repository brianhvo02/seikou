# BD-J: calls the C loop serves itself

Status: built (design approved by the owner on 2026-12-17; plan in `docs/superpowers/plans/2026-12-17-bdj-c-calls.md`).
Measured in section 8. The library check on the C loop and the Apple TV measurement are run with the owner.

## 1. Why

Where JavaScript has no JIT (the Apple TV app, Lockdown Mode), the C interpreter loop is no longer what Java's time
is spent in. Measured on the Mac host with JavaScriptCore's JIT off and the C loop, on 2026-12-17 (one run each,
`ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc <alias>`):

| | BDJ_DISC_A start-up | BDJ_DISC_B start-up | BDJ_DISC_B, the change after `ok` |
|---|---|---|---|
| Java's time | 2,513 ms | 1,914 ms | 993 ms |
| inside the C loop | 195 ms | 146 ms | 102 ms |
| after a `CALL` exit | 1,423 ms (268,066 exits) | 966 ms (209,148) | 636 ms (109,276) |
| after a `RESOLVE` exit | 605 ms | 561 ms | 20 ms |
| after a `HOOK` exit | 135 ms | 103 ms | 81 ms |

A `BUDGET` exit, which does nothing in JavaScript, costs about 0.7 µs; a `CALL` costs 3 to 8 µs. So the cost of a
handed-back call is not the exit but the interpreted JavaScript around the work: reading each argument out of the
values area, testing each reference, a context object and a try block per native, the checks on what a native
returns, the held-object scope, and then, for the natives whose kernels are already in C (`bdj_fill`, `bdj_blend`,
`bdj_inflate`, `bdj_crc32`), a call from JavaScript back into C. `BDGraphicsBase.drawSpanN(IIII)` costs about 8 µs a
call for a fill that takes nanoseconds.

The calls are concentrated: counted by target, the three windows hold 3,044 ms of `CALL` time (the per-kind counters
above say 3,025), and the top 60 targets hold 2,654 ms of it.
Sorted by what serving them in C would take:

| | targets | ms |
|---|---|---|
| a kernel already in C behind a TypeScript wrapper, or a C call that still declines some cases | 8 | 683 |
| fields, arrays and arithmetic, no allocation | 22 | 597 |
| one allocation | 4 | 204 |
| the scheduler, the loader, host I/O, data kept in TypeScript, or a call back into Java (the disc's own first calls among them) | 23 | 1,015 |
| `String.intern` | 1 | 83 |
| synchronized bytecode whose object has no monitor entry yet | 2 | 72 |

These figures are upper bounds on what moving a target saves: they include the work itself, which C still does.

## 2. Goals

- The loop serves the calls in the first three rows without leaving C, but for three targets that turn out to need
  data kept in TypeScript (section 3): about 1.4 s of the 3.0 s measured, as an upper bound.
- No behaviour changes: every C call has a TypeScript twin that stays the definition where the module is off (every
  browser today), and the two are compared by differential tests.
- The safety the verifier stage established holds: C tests every reference before it reads through it, returns only
  values of the method's declared type, and never reads or writes outside a Java object, the frame or its own areas.
- What moved is measurable: C calls are counted per call number, and the bench reports them beside the exits.

## 3. Not in this stage

- The scheduler in C (`Object.wait`, `notifyAll`, contended monitors), class loading and resolution in C, host I/O,
  `String.intern`. They are the fourth and fifth rows; the measurement after this stage says which comes next.
- Synchronized bytecode on an object with no monitor entry (the last row, 72 ms). Monitors are made only by
  TypeScript, which trusts its own copy of them; a hold recorded by C would have to be seen by another thread's
  `monitorEnter`, by `wait` and `notify`, by unwinding and by the return path. That is the scheduler's monitor code,
  and it moves with the scheduler or not at all.
- `Class.isAssignableFrom`, `Reflection.getClassAccessFlags` and `Reflection.getCallerClass`: a mirror's class and a
  class's access flags are kept in TypeScript, and the caller's frame is found by rules per method that the class
  record cannot express. They stay in TypeScript.
- Loop hooks (`HOOK`). They could be served the same way; they wait for the same measurement.
- Switching the C module on in browsers.
- The Apple TV app itself. It is re-measured with the owner when this stage is done.

What would make this a failure even if it is faster: a C call that answers differently from its TypeScript twin on
any input; a C call that trusts a reference, an index or a class it was handed; code derived from OpenJDK in the
LGPL module.

## 4. Approaches considered

1. **Widen the loop's existing C calls** (chosen). Each method record already carries a call number
   (`METHOD_C_CALL`), and at an invoke the loop asks a `switch` (`c_call` in `loop.c`) to serve the call, finishing
   it with no exit or leaving it to TypeScript with nothing changed. Twenty calls work this way. Its limits are what
   keeps the rest out: at most six argument slots, a 32-bit result, one allocation.
2. **A cheaper exit path in TypeScript** (a table of pre-bound functions, no context object). It would trim the 3 to
   8 µs but every instruction of it is still interpreted JavaScript; the floor stays above 1 µs a call and the
   kernels still need a second crossing.
3. **A table of function pointers per native.** Ruled out by the module's own rule that the loop makes no call
   through a pointer (the checker allows only zlib's table), which is part of how the module is shown safe.

## 5. The design

### 5.1 The calling convention

`c_call` is handed the call number, the base of the call's arguments in the values area and the method record, in
place of a copy of six slots. It answers one of three things:

- **done**: the result (one or two slots; a long or double takes two, laid out as a native's result is) is written
  where the call's result goes, and the loop continues after the invoke;
- **leave**: nothing has changed, and the loop exits with `CALL` as it does today;
- **run the bytecode**: nothing has changed, and the loop enters the method's own Java code as an ordinary call.
  This serves the cases a TypeScript intrinsic declines too (an `append` that must grow, `HashMap.hash` of a key that
  is not a String), which today cost an exit only to be told to run the bytecode. It is offered only where the
  TypeScript intrinsic's own answer in that case is to decline and the method's code is already written into the
  block and not rejected; before that it is **leave**.

A C call never throws and never blocks. Whatever would throw, block, load a class or need more than the rules below
allow is answered with **leave**, and TypeScript does it as now.

One call leaves after a change: `Inflater.inflateBytes`, on a zlib data or memory error, leaves after zlib has
consumed input and written into the caller's array, with the error parked in the stream (zlib's BAD or MEM mode), so
that the TypeScript native finds it and throws the same exception without inflating again. The end state equals the
one the TypeScript-only path reaches.

### 5.2 What a C call may assume, and what it must test

- Every reference argument is tested (`BDJ_REF_OK` and a live class record) before anything is read through it, and
  its class is tested against the class the call expects exactly as the TypeScript twin tests it: assignable to the
  class that declares the fields where the twin accepts any subclass (`BDGraphicsBase` is abstract; its receivers are
  `BDGraphics`), the exact class where the twin requires it, and never a subclass that overrides a method the call
  stands in for (a `Color` with its own `getRGB`). Anything else is **leave**.
- Every index and length is tested against the array it is used on.
- A call that returns a reference returns only an object it allocated itself, one of its arguments, a field whose
  declared type is the method's return type, or a class's mirror that already exists (a mirror not yet made is
  **leave**: TypeScript makes it).
- A call reads the classes' field offsets and ids from **parameters written per JVM**, reached from the method's or
  the class's own record and written by `tables.ts` when the classes are linked (the generalisation of what
  `CLASS_STRING_FIELDS` does for strings). They are never global to the block: several JVMs share one block, and a
  class id is reused after a JVM closes, so parameters that outlived their JVM would name another class's layout.
  Closing a JVM's tables clears them. A method keeps call number 0 until its parameters are complete and the classes
  its twin would initialise are initialised, by the mechanism the existing calls use (`waitingCCalls`).
- Allocation is through `bdj_alloc` only, at most once, as the last thing that can fail, and the object is stored
  where the call puts it (the result slot, or the receiver's field for a constructor) before the call returns. No collection can run inside C. A refused allocation is **leave** with
  nothing changed.
- A call charges its work to the slice's budget (work divided by eight, as the existing calls do), so a long fill or
  inflate cannot outrun a time slice unnoticed. `inflateBytes` is bounded per call by the caller's buffer, as today.
- A synchronized method never gets a call number, as now. Where the TypeScript twin tests that another object's
  monitor is free (the dirty area of a drawing call, the stream under `readInt`), the C call reads the shared monitor
  table for the same test and is **leave** when it is held.
- No call needs the frame a native would have had: natives that walk the stack are not in this stage.

### 5.3 The calls, in the order they are built

Each step is measured before the next (`run.sh disc` on both discs, the C calls counted).

1. The convention itself, with the twenty existing calls moved onto it and no new call: no behaviour or speed change
   expected. The counter per call number, and the bench printing it.
2. `drawSpanN(IIII)` and `drawImageN` end to end (the fill and blend kernels are already C), and the two CRC wrappers
   on `bdj_crc32` (`PNGImageDecoder.update_crc` and `CRC32.updateBytes`).
3. `Inflater.inflateBytes` once its stream is open (opening stays in TypeScript). The stream a Java handle names and
   its running checksum are kept in a TypeScript map today; they move into the block (a table from handle to the C
   stream, the checksum read from the stream's own state), and `getAdler`, `reset` and `end` read the same state, so
   a checksum asked for after a C-served call is the right one. If that cannot be done without a second copy of the
   state, the step is dropped.
4. The **run the bytecode** answer for what the existing calls decline.
5. The no-allocation set: `Manifest$FastInputStream.readLine`, `DataInputStream.readInt` and `readUnsignedShort`,
   `BigInteger.mulAdd`, `addOne` and `destructiveMulAdd`, `SHA.implCompress0`, `ByteArrayAccess.b2iBig`,
   `ASCIICaseInsensitiveComparator.lowerCaseHashCode`, `Attributes$Name.isValid`, `Rectangle.<init>(IIII)`,
   `DirectColorModel.getRGB(I)`,
   `UnixFileSystem.normalize` when it returns its argument, `HashMap.tableSizeFor`, `Integer.parseInt(String,int)`,
   `ArrayList.get`, `Unsafe.compareAndSwapLong` with its library-caller test, `BDRootWindow.isBackBufferClear`.
6. The one-allocation set: `String.<init>([BIILjava/lang/String;)V` for the charsets the TypeScript intrinsic serves,
   `Arrays.copyOfRange([CII)`, `Object.clone` of arrays, `Rectangle.intersection`.
A target is dropped from its step, and stays in TypeScript, if serving it needs a rule in 5.2 bent.

### 5.4 Where the C comes from

About half the TypeScript intrinsics being twinned live in `packages/bdj-classlib/intrinsics` under the GPL with the
Classpath exception, derived from OpenJDK. `bdj.wasm` is LGPL. Their C versions are written from what the Java
method is specified to do (its documentation and its observable results), never from the OpenJDK source or from the
derived TypeScript, as `pixels.c` and the existing `HashMap.hash` call were. SHA-1, big-integer multiply-and-add and
CRC-32 are published algorithms written from their specifications. The module's `NOTICE` says so.

The drawing calls are another case: their TypeScript derives from libbluray (LGPL-2.1-or-later). Their C goes
beside `draw.c` under LGPL-2.1-or-later with its porting line and its entry in the `NOTICE`'s derived files, not
into `loop.c`; the rectangle clipping they use is written from its specification, not from the class library's
helper.

### 5.5 Tests

For each new call number:

- a block in `tests/bdj/native-differential.test.ts`: the same Java, run on the TypeScript interpreter and on the C
  loop, gives the same result, heap and exceptions over seeded random and edge inputs, and the easy cases are shown
  to finish with no exit;
- forged arguments (dead references, wrong classes, indexes outside the array, a parameter block not yet written) in
  `tools/bdj-native/native-check.c` and `tests/bdj/native-arguments.test.ts`: every one is **leave** or **run the
  bytecode**, and nothing outside the Java objects, the frame and the call's own areas is read or written;
- `tables.test.ts` for the record's number and the parameter block.

For the stage: the BD-J suites on both interpreters, the collection stress run, `npm run bdj-native:check`, the
verifier's reproductions and fuzz on the C loop, both local discs' replays against their goldens, and the library
check on the C loop (`--native`) with every disc's verdict unchanged.

### 5.6 What is measured at the end

Java's start-up time on both discs and BDJ_DISC_B's menu change, on the Mac host with the JIT off, before and after,
with exits and C calls by kind. Then, with the owner, the same on the Apple TV, and from those figures the choice of
what follows: the scheduler's waits and wake-ups, resolution, the hooks, or the verifier's own cost.

## 6. Constraints carried

- `packages/bdj/native/layout.json` stays the one source of every offset and call number; `layout.h` and
  `layout.ts` are generated. `bdj.wasm` is rebuilt only with `npm run wasm:build:bdj`.
- The module makes no call through a pointer; its checker stays as strict as it is.
- The C module stays off in browsers, so nothing here changes what a browser runs.
- No defensive check is removed from the TypeScript side.
- Nothing from the owner's discs is named: the measurements name class-library methods only, with the disc's own
  code as one bucket.

## 7. Left to the builder

The parameter block's exact layout; how the counter is stored and read; the order inside steps 5 and 6; which edge
cases of each target are **leave** (anything the TypeScript twin handles by a slow path may be).

## 8. Measured

On the Mac host (Apple M5 Max, macOS 26.6) with JavaScriptCore's JIT off and the C loop, on 2026-12-17:
`ENGINE=c KEY=ok sh tools/bdj-bench/native-host/run.sh disc <alias>`, three runs of each disc on each side, the
sides alternating, one run at a time, each started with the 1-minute load average under 2 (1.1 to 1.7). "Before" is
the code at the stage's start (`a62bf2a9`, which holds only this design on top of `main`); "after" is the stage as
built. Medians of the three runs; the runs of a side lie within 2.5% of each other in Java's time and within 0.4% in
`CALL` exits. BDJ_DISC_A's run ends "timed out" with no change window, as before the stage: it has a start-up only.

| | BDJ_DISC_A start-up | BDJ_DISC_B start-up | BDJ_DISC_B, the change after `ok` |
|---|---|---|---|
| Java's time | 2,592 → **1,892 ms** (−27%) | 1,942 → **1,558 ms** (−20%) | 999 → **834 ms** (−17%) |
| inside the C loop | 199 → 291 ms | 148 → 143 ms | 108 → 177 ms |
| after a `CALL` exit | 1,492 ms (268,069) → **689 ms (95,541)** | 972 ms (209,234) → **592 ms (82,338)** | 631 ms (109,276) → **389 ms (46,349)** |
| after a `RESOLVE` exit | 608 → 619 ms (61,181 both) | 570 → 575 ms (57,726 → 57,729) | 21 → 22 ms |
| after a `HOOK` exit | 136 → 129 ms (23,447 both) | 108 → 101 ms (25,215 both) | 82 → 82 ms (10,434 both) |

Over the three windows the `CALL` time fell by 1,425 ms (3,095 to 1,670), the figure section 2 set as the upper
bound (about 1.4 s), and Java's time by 1,249 ms. Part of the work moved into the loop rather than vanishing: the
time inside the C loop rose by 92 ms on BDJ_DISC_A's start-up and 69 ms on BDJ_DISC_B's change, which are the
drawing- and inflate-heavy windows. `RESOLVE` and `HOOK` did not change, as nothing in this stage touched them.

The executed-instruction count rose (BDJ_DISC_A's start-up 43.7 M → 51.8 M), and the `BUDGET` exits with it, because a
C call charges `work >> 3` of the slice budget for the work it does (bytes inflated, pixels drawn, elements copied),
which TypeScript's natives never charged: it is accounting, not more Java run.

The stage's calls, done / left to TypeScript (medians of the three runs; the counts are the same in every run):

| call | A start-up | B start-up | B change |
|---|---|---|---|
| `BDGraphicsBase.drawSpanN(IIII)` | 27,550 / 0 | 1,080 / 0 | 10,878 / 0 |
| `BDGraphicsBase.drawImageN` | 240 / 0 | — | 129 / 0 |
| `Rectangle.<init>(IIII)` | 5,048 / 0 | 10 / 0 | 5,427 / 0 |
| `Rectangle.intersection` | 1,562 / 0 | 3 / 0 | 1,911 / 0 |
| `CRC32.updateBytes` | 267 / 0 | 298 / 0 | 24 / 0 |
| `PNGImageDecoder.update_crc` | 119 / 0 | — | 84 / 0 |
| `Inflater.inflateBytes` | 26,802 / 15 | 1,088 / 5 | 16,152 / 13 |
| `DataInputStream.readInt` | 14,994 / 909 | 15,711 / 909 | — |
| `DataInputStream.readUnsignedShort` | 7,066 / 720 | 11,350 / 720 | — |
| `Manifest$FastInputStream.readLine` | 12,694 / 50 | 17,784 / 56 | 4,446 / 14 |
| `String(byte[], int, int, String)` | 10,604 / 4 | 14,855 / 4 | 3,714 / 0 |
| `Arrays.copyOfRange([CII)` | 3,914 / 34 | 3,469 / 34 | 2,638 / 40 |
| `Object.clone` of an array | 2,420 / 346 | 2,270 / 292 | 633 / 241 |
| `BigInteger.mulAdd`, `addOne`, `destructiveMulAdd` | 6,528, 6,528, 2,358 / 0 | 4,352, 4,352, 2,358 / 0 | 1,088, 1,088, 8 / 0 |
| `SHA.implCompress0`, `ByteArrayAccess.b2iBig` | 2,149 each / 0 | 2,732 each / 0 | 683 each / 0 |
| `HashMap.tableSizeFor` | 4,328 / 0 | 6,021 / 0 | 1,496 / 0 |
| `lowerCaseHashCode`, `Attributes$Name.isValid` | 4,268, 4,260 / 0 | 5,960, 5,952 / 0 | 1,488 each / 0 |
| `UnixFileSystem.normalize` | 2,427 / 29 | 2,505 / 24 | 312 / 0 |
| `Integer.parseInt(String, int)` | 2,850 / 0 | 2,680 / 0 | 19 / 0 |
| `DirectColorModel.getRGB(I)` | 3,041 / 0 | — | 3,346 / 0 |
| `ArrayList.get` | 1,514 / 0 | 1,115 / 0 | 993 / 0 |
| `BDRootWindow.isBackBufferClear` | 2 / 0 | 1 / 0 | — |

The **run the bytecode** answer serves what three existing calls decline: `append(String)` 7,952 / 7,228 / 1,919
times in the three windows, `HashMap.hash` 6,306 / 8,115 / 1,925, `String(char[], int, int)` 2,181 / 2,876 / 2; each
now leaves the loop only on the method's first call, before its code is written.

What each step contributed, from the single runs after each step (the host's load differed between them, so the
times are rough; the exit counts are exact):

| step | `CALL` exits saved (A start-up; B start-up; B change) | `CALL` time saved |
|---|---|---|
| the convention, counters | none | none |
| the two CRCs | 383; 209; 186 | within noise |
| `Rectangle.<init>` and `drawSpanN` | 32,921; 1,093; 16,391 | A 290 ms, B change 44 ms |
| `drawImageN` | 283; 21; 89 | within noise |
| `Inflater.inflateBytes` | 26,846; 1,057; 16,164 | A 166 ms, B change 100 ms |
| run the bytecode | 16,439; 18,259; 3,846 | 13; 32; 8 ms |
| the no-allocation set (two steps) | 74,476; 82,891; 17,154 | 255; 220; 66 ms |
| the one-allocation set | 18,492; 20,600; 8,939 | 91; 91; 41 ms |
| `parseInt` in every radix | about 2,700 on each start-up | within noise |

What stays in TypeScript, and why:

- `Unsafe.compareAndSwapLong` (1,837 exits, 8 ms on A's start-up): its twin answers false without storing when the
  field is not a `long`, and C cannot tell the field's type from an offset. Dropped from step 5 by its own rule.
- The left cases above: a `DataInputStream` over a stream that is not exactly a `ByteArrayInputStream`, a
  `readLine` that needs a refill, each `Inflater`'s opening call, a clone that is not of an array (a class's own
  `super.clone()`), and any object over 256 bytes while the allocator's large free list is not empty
  (`docs/known-issues.md`).
- Section 3's list, now the largest of what is left. Of the `CALL` time after the stage (689, 592 and 389 ms), the
  largest targets are the class loader's natives (`defineClass1` 62 and 76 ms on the two start-ups, `forName0`,
  `findBootstrapClass`, `findLoadedClass0`, `getDeclaredFields0`), each method of the disc's own code entered for
  the first time (about 100 ms a start-up, one bucket), `String.intern` (29 to 31 ms a start-up, 18 ms in the
  change), reflection (`invoke0` 16 to 18 ms), stack traces (`getStackTraceElement`, `fillInStackTrace`, together 21
  to 28 ms), `StringBuffer.append(String)` (synchronized: 19 to 23 ms) and, in BDJ_DISC_B's change, the scheduler:
  `Object.notifyAll` 97 ms and `Object.wait(J)` 80 ms, 46% of that window's `CALL` time.

So what comes next, by these figures: at start-up `RESOLVE` (575 to 619 ms) now costs as much as all the handed-back
calls together, and the class loader's calls are the largest of those; in a menu change the scheduler's waits and
wake-ups are. The choice among resolution, the scheduler, the hooks and the verifier's own cost waits for the same
measurement on the Apple TV, with the owner.

## 9. A menu's own animation: Rectangle's field calls, and a collection's roots (2026-12-25)

Measured on BDJ_DISC_C, a UHD disc whose menu fades in and whose submenus slide: the Mac bench, the C loop, no JIT.
Its start-up is covered by the boot image design; this section is the menu once it is up.

**What a frame cost.** Opening the Settings submenu drew 46 frames at 10.8 ms of Java each, and four fifths of that
was the trip out of the loop for `java.awt.Rectangle`'s small methods, which the disc's own layout code calls some
3,500 times a frame (164,500 `CALL` exits in the change, 408 ms of its 510 ms).

**Seven calls finished in C** (`bdj_call_rectangle_fields`, one parameter table: the class and its four fields):
`isEmpty`, `Rectangle(Rectangle)`, `setBounds(Rectangle)`, `setBounds(int, int, int, int)`, `reshape`, `setSize` and
`resize`. Each is a read or a store of the four public fields, as the Java SE API documentation states it, so the C
is written from that and from the differential test. `setBounds` (both) and `setSize` are finished only on a
`Rectangle` itself: the class library's own code reaches `reshape` and `resize` through them, which a subclass may
override, so a subclass's call is left. The others take any subclass, since nothing overridable lies behind them. A
null argument is left, and throws as before.

**Four intrinsics left to their bytecode on the C loop** (`BYTECODE_ON_LOOP` in `tables.ts`, taken out of the native
table by `Jvm` when it runs on the loop): `add(Rectangle)`, `translate`, `union` and `intersects`. Their arithmetic
has overflow rules that are the class library's own, so no C was written for them; the class library's bytecode
running inside the loop costs less than the trip out to the TypeScript intrinsic did. Off the loop nothing changes.

| Settings submenu opening | Frames | Java a frame | `CALL` exits |
|---|---|---|---|
| Before | 46 | 10.8 ms | 164,500 |
| Seven calls in C | 102 | 4.7 ms | |
| And four left to bytecode | 126 | 3.8 ms | 2,123 |

The menu's first fade went from 2.1 to 1.9 ms a frame. The plane's hash at rest and after each of four changes is
the same in every variant.

**A collection's roots.** One collection landed inside that animation and took 13 to 25 ms, of which the C mark and
sweep was 2 to 4 ms: the rest was TypeScript listing some 30,000 roots, one closure call each. Three changes:

- A root source may hand a list of roots it has checked before to the collector whole (`RootSource.roots`' `many`),
  which copies it in one step. The interned strings are kept as such a list, and so are the tables' kept objects.
- The tables' kept list was read afresh from every record whenever a table had been made since the last collection,
  which is always while a disc starts or a menu first draws. A new table is now appended to the list, and the list is
  read afresh only when records end (a JVM closes) or a directory is replaced. A table made and then not entered
  stays alive until that next reading. Under the stress mode every collection checks that the list lacks nothing the
  records name.
- The monitors' root loop tests a monitor's own words before asking whether its threads are alive.

Collections in the same run of BDJ_DISC_C (ms): 4.3, 6.7, 8.6, 9.1, 10.5, 10.4, 25.4, 14.9, 19.8, 13.2 before; 4.1,
6.0, 5.7, 5.6, 5.7, 5.6, 16.2, 8.9, 9.8, 7.3 with the first two changes. What is left is the loader's and the
monitors' roots (1 to 2 ms each) and the C mark and sweep.

**When a collection runs.** The submenu's animation allocates 10.4 MB (115,000 objects, the disc's own rectangles),
and a collection was due after a quarter of the live size, 10.25 MB here: so every opening met one in the middle.
Now one is due after half the live size, at least 16 MB (the rule for a nearly full heap is unchanged), and the
scheduler collects ahead of need when every thread waits and none wakes within 100 ms, if 4 MB has been allocated
since the last (`collectAtRest`). In the same run the collections fall before the first drawing, just after the menu
stands still and just after the submenu has opened; none falls inside the fade (its longest gap between frames went
from 12 to 5.7 ms) or inside the submenu's animation.

**On the Apple TV (2026-12-25, the owner watching).** The lag is much less noticeable, with a little left against
a computer. The app's log of 167 menu frames: 79 came a display refresh apart, 59 one refresh late, 29 later; Java
took 11 ms a frame in the middle and 5 to 8 ms in the smooth runs; the app's frame loop 5 ms. Java gets about 9 ms of
each 16.7 ms refresh there (the frame loop's 4 to 5 ms and a 3 ms margin come off), so a frame that needs more slips
a refresh. That build logged a line for every drawing and sampled every thread on every frame after a key, in the
frames being judged; the app now does so only with `--trail`, and prints one line of the gaps otherwise. The start
took 8.3 s to the first drawing, 6.0 s of it Java (between slices 2.5 s, `CALL` 2.8 s, `RESOLVE` 1.2 s).

**The buffered image.** Each frame of this menu is drawn into a `DVBBufferedImage` and that image drawn whole onto
the screen's graphics, which `drawImageN`'s C call left to TypeScript (about 1 to 2 ms a frame on the television).
The call now draws a `BufferedImage` (or a subclass) through its peer and exactly a `DVBBufferedImage` through its
image, as libbluray's `BDGraphicsBase` does. Their class ids and field offsets are parameters the call does not wait
for (`CCall.later`): 0 in the table until the class is linked, then written in, so a disc that never makes such an
image still gets the call. In the same run every `drawImageN` is finished in C (1,253, none left), and the submenu
opening's time outside the loop went from 189 to 116 ms.

**`fillRect` in one call.** With the trips out trimmed, the television's log put Java at 8 to 15 ms a menu frame, two
thirds of it inside the loop, and a count by method (`PROFILE=count`, the last key's change) put about 85% of the
bytecode in the disc's own classes and 6.8% in `BDGraphicsBase.fillRect`, whose rows each call `drawSpanN`.
`C_CALL_FILL_RECT` draws every row at once after making, for all of them, each test `drawSpanN`'s call makes, so
nothing is drawn unless all is; anything else is `C_BYTECODE`, the method's own code (its intrinsic only declines).
It follows the method's own arithmetic: the intersection as `Rectangle.intersection` gives it, and a row loop whose
end does not fit an int left to the bytecode, which may run without end. The foreground may be exactly a `Color`,
libbluray's `AlphaColor` or `DVBColor`, or any subclass whose vtable still holds `Color.getRGB` (this disc's own
colour class). On the Mac the submenu opening went from 527,000 to 301,000 instructions a frame and from 3.99 to
3.76 ms of Java a frame, with the same pictures: the instructions saved were cheap, and what is left inside the loop
is mostly the pixels themselves, some sixteen fills and a whole-screen copy a frame.

**The pixels.** A probe of that opening's kernel calls found three things taking nearly all the pixels: whole-screen
`BLEND_SRC` copies at an extra alpha of 1, each pixel through `applyComposite`'s float multiply and conversion for
no change; fills of a clear colour under `SRC`; and fills of a clear colour under `SRC_OVER`, which change nothing.
The kernels now take `alphaBlend`'s first two answers once for a fill (a clear colour is no work, an opaque one a
plain store), and `bdj_blend` of 1,024 pixels or more works `applyComposite`'s 256 answers out once, by the same
function, and looks each pixel's up; where every alpha keeps its value and the arrays are two, `BLEND_SRC` copies
the row. The answers are the same by construction and by the kernel tests (every source alpha against every
destination alpha for each extra alpha, and a buffer drawn onto itself, made large enough to take the table). The
opening's time inside the loop went from 2.75 to 1.57 ms a frame and its Java from 3.76 to 2.55 ms, and it drew 195
frames in the time it had drawn 134.

**The blend itself.** On the television 73% of animated frames then came a refresh apart (50% before), and a probe
there put the kernels at about 4.6 ms of a frame's 6 to 9 ms inside the loop: 0.6 ms of fills, 0.7 ms for the
whole-screen copy and 3.3 ms in some thirty smaller `SRC_OVER` blends. Replaying that session's keys on the Mac
showed why: on those pages nearly every blended pixel has a source and a destination alpha that are both partial,
so `alphaBlend`'s three divisions run for each. They share one divisor (at most 65025) and each quotient is at most
255, so the kernel multiplies by the divisor's reciprocal, `2^40 / divisor + 1`, kept from pixel to pixel while the
alphas repeat; exact for every numerator the blend can make (checked at each quotient's boundary for every divisor,
and by the kernel tests). On the Mac the over-blend went from 0.54 to 0.46 ns a pixel on those keys, with the same
pictures at 28 points; the television's pixels cost about eight times the Mac's, more than its processor explains,
so its gain may be bounded by memory.

Time inside the C loop is native code on the television too; only what leaves the loop pays the 3 to 3.5 times.
