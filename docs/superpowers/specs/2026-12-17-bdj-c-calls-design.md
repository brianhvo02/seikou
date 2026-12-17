# BD-J: calls the C loop serves itself

Status: design approved by the owner on 2026-12-17; plan in `docs/superpowers/plans/2026-12-17-bdj-c-calls.md`.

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
