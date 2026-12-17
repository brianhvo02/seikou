# A typed bytecode verifier for BD-J — Design Spec

Status: built. Approved by the owner on 2026-12-16; the verifier is on by default since 2026-12-17 (section 13,
the last entry). The plan is docs/superpowers/plans/2026-12-16-bdj-typed-verifier.md.

It follows `2026-12-14-bdj-native-interpreter-design.md` (the block and the C loop) and
`2026-12-15-bdj-natives-in-c-design.md` (whose section 4.3a says what containment rests on until this lands).
Section 12 lists what the owner decided.

## 1. Why

Java's objects live in one block of memory and a reference is a byte offset in it. Both interpreters, the TypeScript
one (`packages/bdj/src/jvm/interpreter.ts`) and the C loop (`packages/bdj/native/loop.c`), carry out bytecode without
knowing what type a slot holds. A disc's classes are untrusted input, so a title can today:

- use an int as a reference, or store one into a field, a static or an array, where a native or a collection reads it
  later as an object;
- hand a live object of one class to code that reads it as another (a field read past its end is its neighbour's
  bytes; a field write changes its neighbour);
- through either, write the runtime's own records, which lie in the same block: the heap's header, the monitor table,
  the class and method records, the methods' quickened code and the threads' records. Once the code in the block can
  be rewritten, the structural check it passed proves nothing;
- name any member of any class, private ones included, since resolution checks no access. `sun.misc.Unsafe` and the
  method-handle internals are reachable that way.

What limits the damage today is a set of point defences: the C loop tests every address it forms against the
objects' bounds, the driver tests each reference it hands to TypeScript, `Unsafe` is bounded to the object it names,
and natively the block sits before a 4 GiB guard reservation. They contain a fault; they do not make the heap
well-typed, and the TypeScript interpreter has none of them. A verifier is the cure the Java platform itself uses:
prove, before a method runs, that every value is used as what it is. Then a forged reference cannot be made.

## 2. Goals, non-goals, anti-goals

Goals

1. No bytecode a disc supplies can produce a reference that is not null or a live object of the static type the
   verifier gave its slot, in either interpreter. Every gap of section 3 is closed, each shown by a test that fails
   today.
2. Every disc of the owner's library that works today works the same. The number of real classes and methods refused
   is counted before anything is switched on, and the owner sees it. A method HotSpot accepts and the verifier
   refuses is a bug that is fixed before switch-on; the one exception is a subroutine shape that cannot be proved
   safe (7.3), which stays refused.
3. Java start-up stays inside the budget of section 7.9 on the Mac host with no JIT, and is no slower with one.
4. One set of rules for both interpreters and both builds, with HotSpot's accept or reject as the reference.

Non-goals

- The type-checking verifier with `StackMapTable` (section 6.1 says why it is not needed).
- Removing any defensive check of the C loop, the driver or the natives (section 7.7).
- A cache of verdicts between runs (section 6.3).
- BD-J's own security model: signed applications, permission request files, the disc root certificate. libbluray
  enforces none of it and neither do we (`docs/known-issues.md`).
- Switching the C module on in browsers. `docs/known-issues.md` weighs that again once this has landed.

Anti-goals

- A verifier that accepts what it does not understand. Where a rule is not implemented the method is refused.
- Two verifiers that can disagree unnoticed.
- Code copied or paraphrased from HotSpot, GNU Classpath, JamVM or any other JVM. The verifier is written from the
  Java Virtual Machine Specification, Java SE 8 edition (chapter 4.10 for verification, 4.9 for the constraints on
  code, 5.3.4 for loading constraints, 5.4 for linking and access, chapter 6 for each instruction), as
  `code-check.ts` was. HotSpot is used only as a black box that answers accept or reject.

## 3. What is checked today

Read from the code on 2026-12-16.

| Where | What it checks | What it leaves |
|---|---|---|
| `classfile.ts` | Magic, version 45 to 52, constant-pool tags, that a name is a Utf8 and a class a Class, truncation. | Access flags, descriptors, duplicate members, attribute contents. `StackMapTable` and the older `StackMap` are skipped unread. |
| `loader.ts` | The file names the class asked for, no second definition, circularity, a superclass is no interface and an interface is one. | Final classes subclassed, final methods overridden, loading constraints. |
| Resolution (`interpreter.ts` `resolveClass`, `resolveField`, `resolveMethod`; the driver uses the same) | The member exists; static against instance for fields and `invokestatic`; `new` of an abstract class or an interface. | Every access check: private, package, protected, a write to a final field, a class that is not public. `invokevirtual` on a static method. |
| `native/code-check.ts`, with the C module only, at a method's first run | Structure: defined opcodes, instruction boundaries, branch, switch and handler targets, locals below `max_locals`, constant kinds, operand stack depths on every reachable path, no falling off the end. `ret` may go only to a pc that follows a `jsr`. | Types. A return of the wrong kind passes and becomes an instruction that throws when it runs. |
| The TypeScript interpreter | Nothing before a method runs. An undefined opcode throws `VerifyError` when reached. | Everything else. Its operand stack is a JavaScript array when it runs the threads, so depth and local faults stay inside JavaScript; its field and array operations write the block unchecked. |
| The C loop | Every address formed from a reference lies inside the objects; a class id read from an object has a live record; null, array bounds, array store, `checkcast`; a selected method takes and leaves the call site's slots. | The class of the object behind a reference. A field's offset is applied to whatever object is there. |
| The driver | A reference argument, receiver, returned value or thrown value handed to TypeScript is null or a live object. | Its class. A value stored by bytecode into a field or an array is not tested when stored. |

Gaps, each confirmed against that code:

1. A reference made from an int, a float or half of a long, used directly or stored by `putfield`, `putstatic` or
   `aastore`.
2. A live object of the wrong class reaching a field access, an invoke, an array instruction, `athrow` (any object
   can be thrown) or `monitorenter`.
3. Stack underflow and overflow, locals out of range, a branch into the middle of an instruction and falling off the
   end: closed for the C loop by the structural check, open in the TypeScript interpreter, which runs no check.
4. Uninitialised objects: `new` with no `<init>`, `this` used before `super()`, a constructor that returns without
   calling one.
5. A return instruction of another kind than the method's descriptor. 10 methods in the owner's library have one
   (2 distinct).
6. No member access checks, and no check of final classes and methods.
7. A `ret` through a local that holds something other than a return address: the C loop tests it against the
   method's ret targets, the TypeScript interpreter jumps to whatever number is there.
8. The C loop reads a thread record's values offset and limit unchecked at entry. A forged store of a long can
   misalign them.
9. What quickening assumes: a quick form's operand words (a field's byte offset, a static slot's address, a class
   id, a method id) are trusted, and they are right only for an object of the class the constant named. The
   TypeScript interpreter's methods run without a frame (a getter, a setter, an array's length) read the receiver the
   same way. The quickened code is itself in the block, so gap 1 can rewrite it.
10. Other ways a reference is written, which a bytecode verifier does not see: `Unsafe.putObject` and
    `compareAndSwapObject` (bounded to the object, typed by kind, not by class), the method-handle internals
    `linkTo*` and `invokeBasic` (their caller test can be passed by a class defined through `Unsafe.defineClass`), and
    any native that reads a parameter as a class its descriptor does not promise.
11. Type confusion across class loaders: two loaders may define one name differently and nothing checks that a
    descriptor means the same class on both sides of a call.

## 4. Measurements

Taken on 2026-12-16 by throwaway probes that print counts, class-file versions and opcode numbers only. Stage 1
(section 9) puts a counting tool in the tree.

**Class files.**

| Corpus | Classes | Major versions | Methods with code | Bytes of code | `StackMapTable` | `jsr` / `ret` |
|---|---|---|---|---|---|---|
| `rt-bdj.jar` | 2,917 | 52: all | 27,604 | 1,431,276 | 11,951 methods; no method with a branch or a handler lacks one | 0 / 0 |
| `libbluray-j2se.jar` | 759 | 48: 726, 49: 33 | 3,989 | 161,531 | none | 0 / 0 |
| `libbluray-awt-j2se.jar` | 33 | 48: 33 | 527 | 19,083 | none | 0 / 0 |
| The owner's library, every copy (176 discs, 1,303 jars) | 146,353 | 45: 80,235, 46: 32, 47: 66,086 | 1,195,520 | 71,898,856 | none | 3,288 / 1,409 |
| The same, distinct class files | 59,516 | 45: 36,901, 46: 20, 47: 22,595 | 518,804 | 33,188,178 | none | 1,059 / 473 |
| The two local discs, distinct | 1,332 | 45: 75, 47: 1,257 | 13,258 | 974,475 | none | 50 / 25 |

- No disc class in the library is newer than version 47. None can carry a `StackMapTable`. 4,863 methods (2,544
  distinct) carry the older `StackMap` attribute of the CLDC preverifier, which is not the same thing and is ignored.
- `jsr` appears in 1,307 methods of 979 classes on 58 of the 176 discs (421 methods of 309 classes, distinct). No
  `jsr_w` and no wide `ret`. At most 6 `jsr` in a method. 112 of those methods (54 distinct) have more than one `ret`
  and 10 (2 distinct) have none, so subroutines that leave without returning exist in real code.
- The existing structural check accepts every one of the 1,195,520 disc methods and the 32,120 library methods. It
  marks 10 disc methods (2 distinct) for a wrong-kind return and none in the library.
- 8 disc classes on 4 discs extend `java.lang.ClassLoader` directly; 12 classes on 5 discs carry the string
  `setAccessible`; no disc class names `sun.misc.Unsafe`; none has `invokedynamic`.

**A start-up** (open to the first playlist call).

| | BDJ_DISC_A | BDJ_DISC_B |
|---|---|---|
| Class library: classes loaded / methods with code in them / bytes | 1,708 / 20,194 / 1,061,924 | 1,628 / 19,406 / 1,008,648 |
| Class library: methods run / bytes | 6,597 / 448,690 | 6,201 / 417,174 |
| Disc and generated classes: loaded / methods with code / bytes | 262 / 3,508 / 268,627 | 282 / 4,059 / 322,981 |
| Disc and generated classes: methods run / bytes | 885 / 101,868 | 777 / 99,140 |
| Structural check, Mac host, JIT off, C loop (`PROFILE=link`, the wrapper's cost included) | 7,998 methods, 177 ms | 7,456 methods, 158 ms |
| Java time to that point in the same profiled run | 2,523 ms | 1,926 ms |

The first four rows are from Node with the TypeScript interpreter (a method counts as run once it has quick code), the
last two from `ENGINE=c PROFILE=link sh tools/bdj-bench/native-host/run.sh disc <alias>`, one run each. The same
structural check over the same methods takes 50 and 44 ms in Node with its JIT, cold. Without a profile the Java
time is 2,395 and 1,838 ms (medians of three, the natives design's section 8).

So: the class library is 81% of the code a start-up runs; a start-up runs a fifth to a quarter of the disc methods
it loads (885 of 3,508 and 777 of 4,059; 38 and 31% of their bytes); and the structural check alone already costs 7
to 8% of Java's start-up time without a JIT, about 0.3 µs a byte of code (the bytes were counted in the other run,
so the rate is approximate).

**Estimated before it was built.** A typed data-flow in TypeScript carries a type for every local and stack slot
through every instruction, with merges and assignability tests. Estimated at 5 to 10 times the structural check per
byte, so 1.6 to 3.2 µs: 160 to 320 ms for the 100 KB of disc code a start-up runs, 0.7 to 1.4 s for the class
library's share, on the Mac host with no JIT. In C, estimated at 3 to 10 ms for the disc code. An Apple TV is taken as
three times slower than the Mac host, as in the earlier designs; nothing here was measured on one.

**Measured once built** (section 13, "The verifier over the library, and its cost"): the TypeScript verifier takes
0.69 and 0.60 µs a byte over the disc and generated code a start-up runs (70 ms for 102 KB on BDJ_DISC_A, 60 ms for
100 KB on BDJ_DISC_B, Mac host, JIT off), 2.6 to 3.1 times the structural check a byte, not 5 to 10. On its own that
is over 2% of start-up on both discs. The C port's entry condition, which counts the structural check the C loop
would stop running for the class library (118 and 105 ms, a saving not yet built and found only on the C loop), is
not met; on the TypeScript interpreter, which runs no structural check and which every browser runs today, the
verifier is all added cost.

## 5. Constraints

- Written from the specification (section 2). The file headers say so, as `code-check.ts` does. New files are
  LGPL-3.0-or-later.
- The repository is public. No disc, file, class or method name from the library or `fixtures/local` appears in code,
  tests, documents or commit messages. Tools that read those folders print counts, versions and opcode numbers; a
  rejected class is reported by the hash of its bytes and the reason.
- Both interpreters and both builds of the C module behave the same; `tests/bdj/object-access.test.ts` still decides
  which files may know the storage.
- The C loop makes no call back into TypeScript, and a class a verifier needs may have to be loaded by Java code (a
  disc's class loader), which suspends.
- Start-up on the television: Java start-up under 5 s is the goal of the C loop's design. It is not yet met by
  estimate (2.4 s on the Mac host is about 7 s at three times), so the verifier has almost nothing to spend.

## 6. Approaches

### 6.1 Which verification

**A. The type checker with `StackMapTable`** (specification 4.10.1). One linear pass; the class file states the
types at every branch target and the verifier only checks them. It applies to version 50 and later. Measured: no disc
class qualifies. It would serve only `rt-bdj.jar`.

**B. Type inference by data-flow** (4.10.2). The verifier computes the types itself, merging at branch targets until
nothing changes. It is the only rule the specification gives for versions below 50, which is every disc class
measured. It costs more per method (a fixed point rather than one pass, and class hierarchy lookups at merges) and it
must handle `jsr` and `ret`, the hardest part of the specification.

**Chosen: B only, for every class-file version.** Inference is needed whatever else is built, and it is
sound for newer files too: where the type checker accepts a declared type at a merge, inference computes one at least
as precise. A disc class of version 50 or later is verified by inference with its `StackMapTable` ignored (and
refused if it holds `jsr` at version 51 or later, as the format requires). Stage 1 confirms the claim on
`rt-bdj.jar`: inference must accept all 27,604 of its methods. If it does not, A is added for the build-time check of
the library only.

### 6.2 What is verified

**A. Everything, class library included, at run time.** The plainest claim. It costs the library's share at every
start-up: an estimated 0.7 to 1.4 s on the Mac host without a JIT in TypeScript, for code that is the same bytes
every time.

**B. Disc classes at run time; the class library at build time.** The three jars are ours, built by
`npm run bdj-classlib:build` and committed. A test verifies every method of every class in them with our verifier,
and the build records HotSpot's verdict with `-Xverify:all` beside the conformance outputs. At run time a class
whose bytes came from the boot class path's jars is not verified again, and its methods also skip the structural
check (which found no `jsr`, no wrong return and no rejection in them; the test asserts all three), which gives back
about 130 to 145 ms of the 158 to 177 ms measured.

The trust B needs: the jars a player loads are the jars the build verified. They ship inside the app, or come from
the site's own origin beside the interpreter's JavaScript, and are trusted exactly as that code is. No hash is
checked at run time (hashing 5.8 MB without a JIT costs more than it protects). What is trusted is the source of the
bytes, never `loader === null`. No such fact exists in the code today, and section 7.1a says what changes to make
one: a class defined by any other route (`ClassLoader.defineClass`, `Unsafe.defineClass` with any loader,
`defineAnonymousClass`, proxies, reflection's generated accessors, lambda forms) is verified like a disc's.

**Decided: B.** The class library is verified at build time and trusted at run time by the boot-jar flag of 7.1a,
with no hash at run time.

### 6.3 When

**A. At link, the whole class** (what the specification says: verified before initialised). A class with one bad
method never runs at all, as on HotSpot. It verifies methods that never run: 2.6 to 3.3 times the bytes measured.

**B. At a method's first execution** (lazy, per method). The C loop has one place for it, `codeFor`; the TypeScript
interpreter has several, named in section 7.1a. It verifies only what runs. A method is still never entered
unverified, so the safety claim is the same, on the four conditions of 7.1a. It differs from the specification in what a
program can see: `VerifyError` comes from the first call of the bad method, not from the class's first use, and a
class whose bad method is never called works. That is more lenient than HotSpot, never less safe. The class-level
rules (a final class subclassed, a final method overridden) are cheap and stay at link.

**C. Ahead of time with a cache** keyed by the hash of the class bytes, kept in the store under
`packages/bdj/src/store`. A verdict depends on more than the class's own bytes: on every class it names and their
superclasses, as the disc's loader resolved them. So a cached verdict must record those assumptions and each must be
checked again when it is used, and the hash must be collision-resistant and computed before the verdict is trusted.
It helps only the second start of a disc. Not in this stage; the design leaves room for it (the verifier is a pure
function of the method and the facts it asked for, section 7.1).

**Decided: B.** Each method is verified at its first execution.

### 6.4 Where it runs

**A. TypeScript.** It is needed in any case: browsers run without the C module. With a JIT its cost is small (the
structural check takes 50 ms cold in Node for a whole start-up). Without one it is the estimate of section 4.

**B. C, in `bdj.wasm` and the native build.** Fast everywhere. But it is a second implementation; a verifier takes
untrusted bytes, so a memory fault in it is itself the kind of hole it exists to close (contained in WebAssembly, and
natively only as far as it keeps the loop's base-plus-offset discipline); and it cannot load a class, so it must
return to TypeScript with the name it needs and be run again.

**Decided: A first, B only if the budget is missed.** The TypeScript verifier is the reference. Stage 1 measures it
on the Mac host with no JIT over the methods a start-up runs, and stage 3 measures it again inside the player. If
stage 1's figure is over the budget of section 7.9, the C port is built as its own stage, proven by giving the same
verdict and the same reason as the TypeScript one on every method of every corpus (518,804 distinct disc methods
and the class library) and on the broken-class corpus, and fuzzed under the sanitizers `native-check` already
uses.

## 7. Design

### 7.1 The shape

`packages/bdj/src/jvm/verify/` holds the verifier: original code, no knowledge of the block. Its entry takes a
method (code, limits, exception table, descriptor, flags, constant pool, its class) and a small interface of facts
about classes, and answers one of: accepted, with what `codeFor` needs (the ret targets); rejected, with a reason;
or "this class must be loaded first", by name. It never throws for bad input and never loads anything itself.

`code-check.ts`'s first two passes (instructions, targets) run first and unchanged. Its third pass, operand stack
depths, is replaced by the typed data-flow, which computes the depths as it goes.

One function, `verified(m)`, stands between every caller and a method's code. It answers from the verdict kept on
the method, or runs the verifier. A "must be loaded" answer becomes the loader's pending load, as an unresolved
constant does today, and the method is verified again from its start once the class is there (a disc method that
runs is about 120 bytes on average). It is called before anything of the call exists: no frame pushed, no monitor
taken, the caller's instruction still to run, which is the state resolution already leaves when a load is pending.

The verifier is switched per JVM: `JvmOptions.verify` is `off`, `count` (it reaches its verdict, counts and logs a
rejection, and lets the method run as today) or `on`. The rules of 7.5 and 7.6 follow the same switch: counted
under `count`, thrown under `on` (the author's call). Tests choose; the default is `off` until stage 3, `count`
from stage 3 and `on` from stage 5. The branch merges to main only after stage 5, so no build that reaches people
ever runs `count`.

### 7.1a What makes lazy verification sound

Goal 1 holds when four things hold. Each is a list the builder completes against the code and a test keeps.

**(a) Every way into a method's bytecode calls `verified` first.** Read from the code today:

- the TypeScript interpreter's `call()`, which runs `tinyOf` on the class file's raw bytes before anything else.
  `tinyOf` verifies the method before it reads a byte, and the constructor it chains to (which it reads and never
  enters) the same way;
- `call()`'s own frame, `callFrame`, and the in-place calls of the quick invoke forms, which reach a method only
  after `call()` has classified it (`plain`);
- `complete()`'s `Invoke`, through which everything that is not an invoke instruction enters Java: a native's or an
  intrinsic's upcall, reflection (`Method.invoke`, `Constructor.newInstance`), method handles and call sites, class
  initialisers, a thread's `run`, the runtime's own calls into the stack. Finalizers never run in this JVM;
- `quicken`, which every frame passes before its first instruction, asserts the verdict rather than making it, since
  it runs where a pending load cannot be taken;
- with the C module, `codeFor`: the loop enters a method only through a code address that `codeFor` alone writes,
  and the driver's `callExit`, `callFromExit`, `callMethod` and `codeDuringRun` all go through it. The driver has no
  frameless path.

A test walks a class of methods that each fail verification through every entry above and requires `VerifyError`
with none of their instructions carried out.

As built (`verify/verified.ts`; `tests/bdj/verify-entries.test.ts` walks each entry on both interpreters), the list
completed against the code:

- `call()` verifies the method before `tinyOf` reads a byte of it. `tinyOf` does not verify the constructor it chains
  to: it takes the frameless shape only when that constructor has passed already (`isVerified`), and otherwise
  leaves the call to a frame, through which the first call of that constructor reaches `call()` and is verified
  there. A shape is then made on a later call; nothing is read from unverified code.
- `callFrame` and the quick invoke forms' in-place calls are reached only after `call()`; the in-place forms are
  taken only for a method `callFrame` marked `plain`.
- `complete()`'s `Invoke` verifies after its `AbstractMethodError` and `StackOverflowError` checks and before the
  monitor and the frame: a load it waits for completes first and the `Invoke` is made again (`verifying`).
- `quicken` asserts the verdict; reaching it unverified is an internal fault, an `Error`.
- With the C module, beyond the list: the driver's own completion of an `Invoke` (`completeNative`, which the loop's
  calls into natives and their upcalls take) verifies as `complete()` does, before `codeDuringRun`; `callMethod`
  (reached from `callExit` and `callFromExit`) verifies before the method's record and code; and
  `executeMethodNative`, the driver's entry for tests, verifies before `codeFor`. Every other caller of `codeFor`
  (`callFromExit`'s read of the caller's code, `quickenInBlock`, the handler and line lookups) reads a method that
  is already running.
- Also beyond the list, two ways the interpreters took that bypassed what verification proves: the TypeScript
  interpreter's `ret` and wide `ret` now jump only to one of the method's ret targets (the verifier's, or the
  structural check's when nothing verified the method), else `VerifyError`; and the handler search's match by name
  for a catch type its loader has not loaded passes the entry over under `on` only. Under `on` no method runs
  before its verification has resolved each of its catch types: one that cannot be loaded is NoClassDefFoundError at
  the call, as HotSpot answers (corpus cases `missing-catch-type`, `missing-catch-type-nothing-thrown` and
  `missing-catch-type-then-caught`: the method never runs, even when nothing is thrown or a later handler would
  catch), so a by-name entry is not met there. Under `off` and `count` the match by name stays: under `count` a
  method whose verification could not load a class (a catch type, or one the flow needed) runs exactly as under
  `off`, counted once as a `verify` refusal, and its later handlers still catch. The reason is the failure's own
  (`loadFailure`, by the class of what the load threw, its superclasses walked): `missing-class` for
  NoClassDefFoundError, `class-circularity`, `class-format`, `class-change` (IncompatibleClassChangeError),
  `linkage` for any other LinkageError, `catch-type-not-class` for a catch type that is no `Class` constant, and
  `load-failed` for anything else; an IllegalAccessError is an access refusal already counted by its own check.
- Reflection's accessors (`JClass.reflectionAccessor`) are trusted, not verified, but their catch types are
  resolved before they first run under `count` and `on`, so that their handlers are found by class (a serialization
  constructor's accessor wraps what the constructor throws in InvocationTargetException, as under `off`). A load
  that resolution waits for is taken and the call made again, as for a verified method; under `count` a failure there
  is counted as above and the accessor runs as under `off`.
- A Java class loader's answer to `loadClass(name)` is a class of that name or none: any other class (a primitive
  class included) is NoClassDefFoundError for the name when a constant is being resolved, and ClassNotFoundException
  when `Class.forName` asked, as HotSpot answers each (§5.3.2: the loader must return a class of the name asked;
  checked in `Loader.loadVia`), so the verifier never meets a name it loaded and still lacks. This check is made in
  every mode, and `Class.forName`'s answer is the one place where `off` changed: it was NoClassDefFoundError there too.
- `codeFor` runs the structural check for no class of the boot jars (their code was verified when the library was
  built), except a test's stand-in for one (`Loader.defineLibraryClass`, `JClass.libraryStandIn`), whose code no
  build verified; a method the verifier accepted takes its ret targets from the verdict and is not checked again.

**(b) Every reference that reaches verified code from somewhere other than verified bytecode is null or of its
declared class.** Verified code trusts its inputs: parameters (proved by the caller), fields and array elements
(proved by whoever stored), and what a call returns. The sources that are not verified bytecode:

- what a native, an intrinsic, a loop hook or a native's continuation returns, the results of `invokeBasic` and
  `linkTo*` included (lambda forms are evaluated in TypeScript). Enforced by a checked return path: where such a
  result is put on a Java stack and the method's descriptor (for a signature-polymorphic call, the call site's)
  returns a class or array type other than `Object`, the value must be null or an instance of it, else
  `VerifyError` from the call. The return class is resolved once per method; a final class costs one comparison of
  class ids, any other a walk of superclasses. Estimated at 0.1 to 0.3 µs a test without a JIT, on at most the
  264,945 and 205,632 call exits a start-up makes (most return no such type): under 30 to 80 ms at the very worst,
  counted inside the budget of 7.9 and measured in stage 4;
- what TypeScript stores into a typed field, static or array (`object.ts`'s setters). Enforced by audit and by
  stress mode: under `BDJ_GC_STRESS` every reference stored through `object.ts` is tested against the field's or
  the array's declared class, and every BD-J suite runs in that mode. No cost outside it;
- what reflection hands back is `Object`-typed and needs a `checkcast` to be used as more; what a native gets back
  from Java it called (`callJava`, an `Invoke`'s continuation) reaches bytecode only as that native's own result,
  through the checked return path;
- parameters of a method entered through `Invoke`: reflection tests each argument and the receiver against the
  method's types today; the driver's `checkReferences` and the TypeScript `complete()` gain the same test of class
  for every `Invoke`, whoever made it;
- `Unsafe` and method handles, section 7.7.

The audit of each list is stage 4's, and its result is written into this document.

As built (`jvm/boundary.ts`; `tests/bdj/verify-boundary.test.ts` drives each case through both interpreters under
`on`, `count` and `off`), the list completed against the code. Every test below is counted under `count`
(`Jvm.refuse`) and thrown only under `on`; under `off` none is made, and a method's tests are made once
(`JMethod.boundary`, at its first test):

- **The checked return path.** A method's declared result class is resolved once, in the defining loader of its class
  (for a method standing for a signature-polymorphic call site, the caller's: `JMethod.siteLoader`). No test is made
  for a primitive, `void`, `Object`, an interface, or an array whose element class is an interface (any array of
  references as deep passes). A class its loader has not loaded is tested by name against the object's class, its
  superclasses and interfaces; a class of the bootstrap loader that the boot jars lack has no instance, so only null
  is of it. No test loads or makes a class (an interface not yet loaded is known from its class file's flags in the
  boot jars, an array class not yet made is tested by name): loading can collect, when a class's tables find no room
  in the C loop's block, and the values being tested are held by nothing yet (found by the stress run of the
  media-time tests on the C loop). The test is made, `VerifyError` from the call under `on` (reason `wrong-return`), where the result is put
  on a Java stack: by the TypeScript interpreter for a native's or an intrinsic's value and an `Invoke`'s
  continuation's, and by the C loop's driver for the same three. A loop hook writes locals, not a result: each
  reference it writes is tested against the local's descriptor (the method's own for its arguments, the hook's `refs`
  for the rest), reason `wrong-hook-local`.
- **What TypeScript stores.** Under stress mode, `object.ts`'s `setRef`, `setValue`, `setRefAt` and `setStatic` test
  the reference against the field's or the array's declared class, by name as above (`checkStored`), and throw an
  `Error` naming both. Three writers are not TypeScript's choice and use the unchecked `putValue`, `putStatic` and
  `putRefAt`: bytecode's `putfield` and `putstatic` (what the verifier proved, and `aastore`'s own run-time test) in
  both interpreters, and `Unsafe`, which makes its own test first (below). Every other caller is checked: 23 calls
  in 11 files of `packages/bdj/src` (`jvm.ts`, `loader.ts`, the natives of `lang`, `invoke`, `reflect`, `fonts`, `net`,
  `libbluray` and `util`, and two intrinsics); the class library's intrinsics make none. The whole BD-J suite passes in stress mode with the tests in place.
- **An `Invoke`'s arguments.** Every `Invoke`, whoever made it, has its receiver (an instance method's, not
  `Object`'s or an interface's) and each reference argument tested against the method's parameter classes before the
  frame is made, reason `wrong-argument`: in `complete()` and in the driver's `completeNative`, beside the tests of
  null and of a reference's validity the driver already made. A value that is no reference at all (not a number,
  such as a long's `bigint`) where a reference is declared is refused the same way. Bytecode's own invoke
  instructions are not tested again: the verifier proved them.
- **Reflection** keeps its argument and receiver tests, which were already made against the parameter types with
  `IllegalArgumentException`.

**(c) A name means one class on both sides of every link**: loading constraints, section 7.5.

**(d) Resolution keeps the rules the verifier leans on**, section 7.6: a Methodref never names an interface and an
InterfaceMethodref never names a class, static and instance members are not confused, and access is checked.

**The boot-jar flag.** `JClass` gains `fromBootJars`, set in one place: `loadBoot`'s definition of bytes that the
boot class path's jars returned. Everything that today asks `loader === null` to mean "the class library's own
code" asks the flag instead: the binding of intrinsics and loop hooks in `loader.ts`, the skipping of verification,
the caller tests of 7.7. A definition into the bootstrap loader by another route (`Proxy.defineClass0` and
`Unsafe.defineClass` with a null loader, `defineAnonymousClass` with a boot host) is allowed and left unflagged
(the author's call): the class library does this itself (each start-up measured defines three classes of version
50 with no loader, a version no jar holds), so refusing would break it, and unflagged costs such a class only its
verification and any intrinsic of the same name. Two rules keep the two kinds apart: such a definition is refused
with `LinkageError` when the boot jars hold a class of that name, loaded yet or not; and a constant of a flagged
class never resolves to an unflagged class made from a class file (`NoClassDefFoundError`), so nothing defined at
run time can stand in for a class the library names.

### 7.2 Types and the data-flow

The types are the specification's: int, float, long and double with their second halves, null, a reference to a
loaded class or array class, an uninitialised object by the pc of its `new`, the uninitialised `this` of a
constructor, a return address by the subroutine it belongs to, and an unusable value. One 32-bit word a slot. States
are kept at branch targets and handler entries and recomputed between them.

Each instruction's rule is chapter 6's: what it requires of the operands and what it leaves. A method starts with
its descriptor's types in its locals. Two states merge slot by slot: equal types stay, two references become their
nearest common superclass (section 7.4), anything else in a local becomes unusable, and stacks of different depths,
or with a slot whose two types have nothing in common, are a rejection (HotSpot refuses these whether or not the
slot is used; section 13). A handler's entry takes the locals of every instruction its range covers and one stack slot of its catch
type, which must be a `Throwable`. Only reachable code is typed, as inference has always done; unreachable code has
passed the first two passes and never runs.

What it enforces, against section 3: values used as their type only (gaps 1, 2, 9); depths and locals (3, now in
both interpreters); initialisation (4); the return instruction and the returned value's type (5); the protected rule
of 4.10.1.8, which needs the receiver's type (part of 6); a `ret` only through a return address (7).

### 7.3 Subroutines

A third of the discs measured have `jsr`, so it is implemented, by the specification's own scheme (4.10.2.5): each
instruction has the list of subroutines it is inside (outermost first), each entry of the list the set of locals
touched since that subroutine was entered, and a `ret` gives each continuation the caller's own types for the locals
the subroutine left alone. Inlining each subroutine at its call sites before verifying was considered and not
chosen: it must refuse shapes that old compilers produced (the subroutines measured with no `ret`, or several), and
what is verified would no longer be the code that runs.

That merge at a `ret` is sound only if the `ret` goes to the instruction after the `jsr` that began the activation
it is leaving. A return address typed only by its subroutine does not prove it (the address may be left over from an
earlier call from another site), and the specification's text leaves several cases open. So the verifier proves
this invariant, and the rules below are what make it provable:

> At an instruction whose list holds subroutine S, a slot typed "usable return address of S" holds the address
> after the last `jsr S` executed (S's activation), a local not marked in S's level holds the value it had when
> that `jsr` ran, and of two subroutines of the list the first has the earlier activation.

- A return address is typed by its subroutine (the `jsr`'s target). Only `jsr` makes one. `astore` may put it in a
  local, the stack instructions may copy it, nothing may load it back from a local. Two of different subroutines
  merge to unusable in a local and refuse the method on the stack, as any two types with nothing in common do.
- `jsr S` with S already in the list is refused (no recursion, as the specification says). On entry to S, every
  slot already typed as a return address of S is dead: an earlier activation's address cannot survive into this
  one. A dead address is still its subroutine's, as a type.
- `ret` through a local needs a usable return address of some S in the current list. Its successors are the
  instructions after every `jsr S` followed. Each takes, of that `jsr`'s list, the subroutines the `ret`'s list
  still holds before S (one the `ret`'s list lost was abandoned inside S and may have been entered again, so the
  `jsr`'s frame no longer speaks of its activation); the untouched locals from that `jsr`; the touched ones and
  the stack from the `ret`. A return address stays usable there only for a subroutine of that list. So an
  address is usable until its activation ends and never after: it cannot be returned through twice. A subroutine
  called from inside another and from outside it therefore leaves the outer one's address dead after its `ret`:
  the outer subroutine may end by `return`, a branch or an exception, and not by its own `ret` on that path.
- An object made by `new` and not yet initialised is hidden from a subroutine: in the frame a `jsr` hands on,
  every slot that holds one is unusable. After the return a local the subroutine did not touch has the caller's
  type again, the object not yet initialised as before; a touched local or a stack slot holding one the
  subroutine made is unusable. So every slot typed by one `new` still holds one object that no constructor has
  run on, and a constructor cannot run twice through a copy the subroutine left alone, because the subroutine
  could not run it once. `this` of a constructor is not hidden: a subroutine may make the constructor call on it,
  the call is marked in every level of the list as a touched local is, and an untouched copy is initialised
  after the return when the `ret`'s frame says the call was made on every path, as the call had it when no mark
  says it was made on any, and unusable otherwise.
- A `ret` that leaves several levels (through the address of an outer subroutine from inside an inner one) is
  allowed by the same rule: the invariant holds for the outer subroutine, and the inner ones' addresses die with
  it.
- An instruction reached with two different lists (a subroutine left by `goto`, by falling into shared code, or
  never left by `ret` at all, as in the methods measured with none) takes the subroutines both lists hold, in the
  order both have them. The subroutines dropped are abandoned: their return addresses become unusable, and what
  either path touched stays counted as touched for the subroutines that remain. (The specification does not say;
  the author's call. The longest common prefix, the first design, was not kept: with it the verdict depended on
  the order instructions were visited in, because a `jsr` met first with a longer list hands the subroutine a
  list that a later, shorter one shares no prefix with. Dropping a subroutine from anywhere in the list only
  forgets, so the invariant holds of the ones that stay.)
- A local is touched when it is read or written (HotSpot was measured to count a read: a local of two classes at
  two calls, only read by the subroutine, has the classes' common type after it, not each call's own).
- An unusable return address is still a value: it may be popped, copied and stored, as HotSpot allows; only `ret`
  refuses it.
- A handler's entry is such a merge over every instruction its range covers. A handler wholly inside a subroutine
  keeps the subroutine and may `ret`; one whose range also covers code outside drops it.

By induction over a run: the latest `jsr S` killed every older address of S, nothing but that `jsr` made a new one,
and S is in the list only while that activation has neither returned nor been abandoned on any path. With the
invariant proved, the interpreters need no test at `ret` for the proof to hold. The C loop keeps its ret targets
bitmap and the TypeScript interpreter gains it, as defence only (the author's call): the bitmap allows any address
after any `jsr` and proves nothing itself.

Rules that are not needed by the proof are there because HotSpot was measured to behave so, and the verdict is
to be HotSpot's wherever that can be proven safe:

- A subroutine has one `ret` instruction.
- The order instructions are followed in is HotSpot's: the first one whose frame changed at or after the
  instruction following the last one executed, going round the code. A `jsr S` is judged recursive by the list it
  has when it is followed, so the verdict depends on the order (measured: the same subroutine and calls are
  accepted or refused by where the calls stand in the code). For the same reason a `jsr` does not give the
  instruction after it a frame; the subroutine's `ret` is followed again and gives it.
- A stack slot made unusable (an object not yet initialised, across a `jsr` or a `ret`) takes anything that meets
  it later, and a stack holding one may not change at any instruction reached again: every slot must be covered
  by the type it first had there (an interface type covers any object). HotSpot keeps a frame at every
  instruction, so the rule is applied inside blocks too, for stacks with such a slot only; without one a change
  inside a block can refuse nothing.
- After a return, whether a constructor has called another constructor is what the `ret`'s frame says.

When HotSpot accepts a shape these rules cannot prove, the anti-goal wins: the method is refused, and stage 1
counts such methods among the 421 distinct ones. A difference in that direction is listed case by case in the
HotSpot corpus; one in the other direction (we accept, HotSpot refuses) is a bug.

### 7.4 Assignability, class loading and interfaces

Whether a value of class S may be used as class T follows 4.10.1.2: yes without loading anything when the names are
equal or T is `Object`; otherwise T is loaded, and if it is an interface the answer is yes for an object of any
class, for an array of a primitive type, and for an array of references only when T is `Cloneable` or
`java.io.Serializable` (HotSpot 8, measured; section 13); otherwise S is loaded and its superclasses are walked.
Arrays compare by component. A merge of two different classes loads both.

So verification loads classes that execution might load later or never, as HotSpot's does, and a disc's class
loader sees those requests earlier.

**Catch types are loaded first.** Every catch type of a method is resolved when the method is verified (it must be
shown a `Throwable`), and the resolved class is kept in the constant's place. `handlerFor` in `interpreter.ts` today
matches a catch type its loader has not loaded yet by name against the exception's superclasses; that would let a
handler's stack slot hold a class other than the one the method's loader gives the name. That path goes: after
verification the constant is always resolved, for the class library the boot path never suspends, and the C loop's
exception table never holds an unresolved entry for a verified method.

**A class that cannot be loaded.**

- At run time, for the code verified there: the method is not entered, and the call throws what the load threw
  (`NoClassDefFoundError` as a rule), which is also HotSpot's answer. No verdict is kept, so a later call tries
  again; a loader's class path can grow. Nothing is assumed about a class that is not there. A method that names a
  missing class is therefore refused even where the path that names it would never run; stage 1 counts them.
- At build time, for the class library: `rt-bdj.jar` is trimmed, and its classes name 793 classes the jars do not
  hold (830 library classes name at least one; 37 more names appear only in descriptors). The boot loader can never
  load such a name, so for the code of the boot jars its type has no instances: **a value of a missing class is
  treated as null is** (assignable to every reference type, merging with another class to that class), **and only
  null or a value of a missing class is assignable to one.** A library class whose superclass or interface, at any
  distance, is missing cannot link either and is the same kind of class; the test lists those and skips their own
  methods. A missing interface as a target takes only null too, which follows from the rule. With it the
  build-time exit (every method of every linkable library class accepted) is reached. (The owner's ruling,
  2026-12-16. The first form of this rule let anything into a slot of a missing class and nothing out, and refused
  1,411 library methods: a missing exception class thrown or caught, a missing subclass returned as its present
  superclass. Section 13 has the count.)

  **What the rule rests on.** A slot of a missing class holds null because nothing in the boot jars' code can make
  an instance (`new`, a cast of a non-null value, `anewarray`'s element and a catch all resolve the class first and
  fail) and the verifier lets nothing else be assigned to one. That leaves the values that come from outside that
  code. **No non-null value may ever enter a library slot whose type is a missing class**, and there are four ways
  in, each closed by later work:

  1. A disc's class of the same name, defined by a disc's loader, passed to a library method, stored to a library
     field, or returned from a disc's override of a library method. Closed by loading constraints (7.5): when a
     reference from a class outside the boot jars resolves a field or method of a boot-jar class, or a class
     overrides a boot-jar class's method, and the descriptor names a class the boot loader cannot load, that is a
     constraint violation (`LinkageError` under `on`, counted under `count`) if the other loader has, or later
     defines, a class of that name.
  2. A native method, or TypeScript code acting for one, that returns or stores a non-null value where the
     descriptor names a missing class. Closed by the boundary audit (7.1a (b), 7.7): the checked return path takes
     "the declared class cannot load" as "the value must be null".
  3. An exception matched to a catch type that is a missing class by its name. Closed when the match-by-name path
     of `handlerFor` goes (above).
  4. A class defined at run time into the bootstrap loader under a missing name: `Unsafe.defineClass`,
     `Proxy.defineClass0` and `defineAnonymousClass` with a null loader put a class among the boot loader's, and
     `loadBoot` answers the classes it already holds before it looks in the jars, so the name then loads for the
     boot loader and the type has instances. The same route would make one of the 90 library classes that cannot
     link linkable, by defining its missing supertype. Closed by the work on the boot-jar flag and the loader
     (7.1a): a class defined into the bootstrap loader at run time may not take a name the boot jars' classes name
     and the jars do not hold, nor the name of any class the jars hold.

  The rule is for the build-time verification of the boot jars' classes only, and only the facts made from the jars
  (`jarFacts`) ever answer a class as one with no instances. For a disc's own methods at run time the first point
  stands unchanged.

Interfaces are `Object` to the verifier, as the specification has it, since inference cannot name the interfaces a
merged value implements. So an interface-typed slot may hold any object (where paths meet, an interface and an
array are `Object`, and `Object` is a receiver for `invokeinterface`), and the guarantee of goal 1 is for class
and array types. Section 7.7 says what that requires at run time.

### 7.5 Loading constraints

A verifier compares class names as one loader resolves them. If class D calls a method of class C and the two
loaders define a name in the descriptor differently, D's proof and C's are about different classes, and the result
is type confusion without any forged value (5.3.4). The loaders libbluray's stack makes delegate to their parent
first and cannot do this. A loader the disc writes can: 4 discs of 176 define one.

In this stage: the constraints of 5.3.4, recorded when a field or method reference resolves across two loaders and
when a method overrides one from a class of another loader, and checked when either loader comes to define the name
(or at once, when both already have). A violation is `LinkageError`, as on HotSpot. It is a table in `loader.ts`, in
TypeScript only; the C loop never resolves.

### 7.6 Access checks at resolution

In this stage, because the proof needs them. With no access checks a title can read the private static that holds
`Unsafe`, or call a package-private method-handle primitive, and both write the block outside any rule the verifier
enforces.

- `resolveClass`: the class is public or in the same run-time package (name and loader), else `IllegalAccessError`.
- `resolveField` and `resolveMethod`: public, protected, package and private, by 5.4.4. Java 8 has no nest mates;
  inner classes go through the accessors their compiler made.
- `putfield` and `putstatic` on a final field from outside its class: `IllegalAccessError`.
- `invokevirtual` on a static method, `invokestatic` on an instance one, `invokespecial` and `invokeinterface`
  misuse: `IncompatibleClassChangeError`.
- A Methodref whose class is an interface, and an InterfaceMethodref whose class is not, are
  `IncompatibleClassChangeError` (5.4.3.3, 5.4.3.4). `resolveMethod` checks neither today. The proof needs it:
  `invokevirtual` on a method an interface declares now falls back to `selectMethod(rc, m) ?? m` with no test that
  the receiver implements the interface, and the verifier, to which an interface is `Object`, would not object.
  With the rule, `invokevirtual`'s Methodref names a class, the verifier proves the receiver is of that class, and
  a method that class inherits from an interface is one the receiver implements.
- `ClassLoader.checkPackageAccess`: the VM calls it, as the JDK expects of a VM, when a class defined by a loader
  resolves another class, so that under libbluray's security manager the JDK's own rule for restricted packages
  (`sun.*` among them) is applied by the same Java code as on HotSpot. Our VM never calls it today. (The author's
  call: it is what the reference does, and it counts as one more thing stage 1 measures before it is on.)
- At link: a final class subclassed or a final method overridden is `VerifyError`.
- Exempt, as the class library itself arranges: classes generated by reflection (subclasses of
  `sun.reflect.MagicAccessorImpl`) and classes defined by `defineAnonymousClass`, which take their host's access.

Stage 1 counts what these would refuse in the library before they are switched on. Obfuscated code that breaks
access rules would have failed on HotSpot, which libbluray uses, but the players discs were tested on are not
HotSpot.

### 7.7 What stays a run-time check

The specification leaves these to run time, and both interpreters keep every one of them after this stage:

- null, wherever a reference is used; array bounds; a negative array size; division by zero;
- `checkcast` and `instanceof`;
- array store (`aastore` against the array's real component type), and `bastore` and `baload` telling a `boolean[]`
  from a `byte[]`;
- the receiver of `invokeinterface` implements the interface, else `IncompatibleClassChangeError`; an abstract
  method selected, `AbstractMethodError`. The TypeScript interpreter tests this; the C loop selects nothing for such
  a receiver and TypeScript throws. Since an interface is `Object` to the verifier this test carries the proof for
  every interface call, so `invokevirtual` gets it too wherever the method resolved is declared by an interface
  (implied by 7.6's rule, and kept as a test all the same: the author's call);
- monitor state: structured locking is not verified (the specification makes it optional), so `monitorexit` by a
  thread that does not own the monitor, and a method that returns holding one, are run-time matters;
- stack depth in frames, and memory.

Because interface types are `Object`, three more hold, and stage 4 audits them: a native, intrinsic or loop hook
whose parameter's declared type is an interface or `Object` tests the object's class before reading through it (the
driver's and `guardedHook`'s tests stay for those); the C loop's interface call selects nothing for a receiver that
does not implement the interface (it does today); and a default method never reads a field of `this` except through
the checks above (it cannot: an interface has no instance fields).

What a bytecode verifier does not see is closed beside it (gap 10). `Unsafe.putObject` and `compareAndSwapObject`
test the value against the field's or the array's type, and reflection keeps its argument and receiver tests.
`Unsafe`'s natives, `linkTo*` and `invokeBasic` refuse a caller that is not the class library's, where the caller
is:

- for an invoke instruction, the class whose frame carried it out. It passes when flagged (7.1a), or when it is an
  anonymous class whose host is flagged: lambda forms call `Unsafe` directly, and only the class library can make
  one, since `defineAnonymousClass` is itself one of these natives;
- through `Method.invoke` or `Constructor.newInstance`, the class `Reflection.getCallerClass` would answer: the
  frames of reflection and its accessors are passed over, so a disc that calls `Unsafe` reflectively is the caller;
- through a method handle the frame that reaches the native is a lambda form's, which passes, so the test is made
  earlier, when the handle's member is resolved (`MethodHandleNatives.resolve`, which is given the lookup class): a
  member of `Unsafe` resolves only for a flagged lookup class in `java.lang.invoke` or `sun.misc` (the author's
  call; the builder confirms it against the class library's own use, with the conformance suite's method-handle
  programs).

These tests are one barrier of four between a disc and `Unsafe`. The others: the private field that holds the
instance (7.6's access check), `checkPackageAccess` on `sun.misc` (7.6), and `Unsafe.getUnsafe`'s own test of its
caller's loader, which is Java code and depends on `Reflection.getCallerClass` being right. Reflection's
`setAccessible` gives a disc no fifth way round: libbluray's security manager refuses it (section 11).

**Which of today's defensive checks can go: none in this stage.** They cost little (the whole C loop is about
6% of a disc's Java start-up time, 150 of 2,523 ms and 110 of 1,926 ms, and the checks are a part of that) and they
are what stands behind a verifier bug. The C loop also gains one: it validates the thread
record's values offset and limit at entry (gap 8), which is two comparisons a run. Candidates for a later,
separately measured stage are the driver's test of every reference argument at each exit, which is where the cost
is, and the hooks' guards.

**As built.** The audit, completed against the code:

- *Natives, intrinsics and loop hooks with a parameter whose declared type is an interface or `Object`*, listed from
  the live tables of a JVM with the runtime's natives and the class library's intrinsics (502 natives, 58 intrinsics,
  9 hooks; 95 natives, 3 intrinsics and 1 hook have such a parameter), each with the test it makes before reading
  through it:
  - `Unsafe` (48: every get, put, compare-and-swap, `copyMemory`, `setMemory`, the monitors and `unpark`): the caller
    test, then the offset's own test of the object (a field slot of its class, an element of an array of the right
    kind, a static of its class) before any read or write; `putObject`, `putObjectVolatile`, `putOrderedObject` and
    `compareAndSwapObject` also test the value against the field's or the array's type (`storeFits`; `VerifyError`,
    reason `unsafe-store-class`, under `on`).
  - `java/lang/reflect/Array` (19): `checkArray` and `element` test that the object is an array and of the kind asked;
    `set` tests the value against the component type (`IllegalArgumentException`).
  - `System.arraycopy`: both objects tested as arrays of compatible kinds, and each element against the destination's
    component type unless the source's is a subclass of it, as before.
  - `sun/reflect/ConstantPool` (14): **found open by the audit**. Java code may make a `ConstantPool` of its own
    (its constructor is public) whose pool is null or any object, and the natives read through it as a `Class`: with
    a null pool the virtual machine failed with a fatal error. Now, by the owner's ruling, it throws in every mode
    and never reads through the pool (`poolClass`): a null pool is `NullPointerException`, as a null dereference is
    in Java, and nothing is counted (HotSpot's own native dereferences the pool unchecked, so there is no answer of its
    to copy); any other object that is no `Class` mirror (reached only through `Unsafe` or `setAccessible`, since
    reflection filters the field out) is a refusal, `VerifyError` under `on` and `IllegalArgumentException` under
    `count` and `off`, counted under `count` (reason `wrong-argument`). Whether a disc can name
    `sun.reflect.ConstantPool` under libbluray's security manager was not measured.
  - `NativeMethodAccessorImpl.invoke0`: reflection's receiver and argument tests.
  - `MethodHandleNatives.init`: dispatches on the object's class (`Method`, `Constructor`, `Field`, else
    `InternalError`).
  - `AccessController.doPrivileged` (4): finds `run()` in the object's own class (`AbstractMethodError` when none),
    as HotSpot does; the method found is the receiver's own, so the `Invoke`'s receiver test passes.
  - `Class.isInstance`, `System.identityHashCode`, `Thread.holdsLock`: read only the object's header, valid for any
    object.
  - `Thread.stop0`: hands the object on as the thread's pending throw; its one caller is `Thread.stop(Throwable)`,
    typed, and the native is private.
  - `Compiler.command`, `AWTEvent.nativeSetSource`, `PlainSocketImpl.socketSetOption0`: do not read the object.
  - Intrinsics: `String.equals` compares the other object's class with `String`'s before reading it; `HashMap.hash`
    reads only null or a `String` (the class flag) and declines anything else to the bytecode; `BDGraphicsBase.drawImageN`
    does not read its `ImageObserver`. The hook on `DataInputStream.readUTF` reads only its two array locals, whose
    descriptors (`[B`, `[C`) its guard and the hook-local test check.
- *The C loop's `Unsafe` calls* (`C_CALL_UNSAFE_GET_OBJECT`, `PUT_OBJECT`, `CAS_OBJECT`) answer only when the calling
  method's class carries `CLASS_IS_LIBRARY` (set from `isLibraryClass` when its record is written), and a put or a
  compare-and-swap only when the value is null or assignable to the array's component (`bdj_is_assignable`); anything
  else is left to the TypeScript native, which makes the tests above. `native-check.c` runs a stranger's call and a
  value of another class through each and requires the call to be left alone.
- *The C loop's values area* (gap 8): `bdj_run` gives its bad-thread exit (the exit of a run at depth 0), before it
  reads a value, unless the thread record's values area is the payload of a live table object (its start bit set,
  its class `HEAP_TABLE_CLASS`, `TABLE_PAYLOAD` bytes before the area) whose length word covers `THREAD_VALUES_LIMIT`
  slots below `HEAP_TOP`, the limit is at most `THREAD_MAX_SLOTS`, and the object is neither the thread's record nor
  its frames' table. Which thread's table it is the record cannot say (a table names no owner): a forged record
  naming another live table long enough still runs, over that table's words, as a forged store may write any table.
  `native-check.c` and `tests/bdj/native-arguments.test.ts` forge eleven records each (misaligned, in the header, past
  the top, too long, near 4 GiB, another live object's payload, the middle of the thread's table, its record, its
  frames, one slot past its table) and require the block unchanged.
- *The caller tests.* `isLibraryClass` is: from the boot jars; or an anonymous class whose host is; or, beyond what
  the list above says, a class the class library spins into the bootstrap loader with no host under a name only it
  gives (`BoundMethodHandle$Species_*`, `bootGeneratedName`), whose code calls `invokeBasic`. Defining either of the
  last two takes `Unsafe`, whose natives refuse every other caller. A refused caller gets `IllegalAccessError` (reasons
  `unsafe-caller`, `handle-internals-caller`). The caller is found below the native's own marker frame; reflection's
  frames are passed over only when their class is the library's or reflection's generated accessor, so a disc's
  class extending `MethodAccessorImpl` is the caller (counted under `count`, as `on` refuses the class at link).
  `invokeBasic` and `linkTo*` are tested where bytecode calls them; resolution already refuses them to every class
  but the library's in `java.lang.invoke`, in every mode, so a disc meets that refusal first.
- *A lambda form's calls are the class library's.* Lambda forms run in TypeScript, with no frames of their own, so
  the frame below a native a form reaches is the disc's that called the handle. The calls a form makes for a member
  already resolved (`callMember`, and its own `invokeBasic` and `linkTo*`) are marked the library's (`Invoke.library`,
  `NativeContext.library`) and pass the caller tests: a disc's own handles (`findVirtual(String, "length")` called
  exactly or with `invokeWithArguments`, `findStaticGetter`, `findStaticSetter`) give their values in every mode with
  nothing counted, as HotSpot does. The barrier for `Unsafe` is where a handle's member becomes a `MemberName`'s
  target: `resolve` gives a member of `Unsafe` only with no lookup class, when a class of the library called it
  (`MemberName.Factory`; a `Lookup` passes none only when it is the library's trusted one), and `init` (from a
  reflective `Method`, `Constructor` or `Field`, `Lookup.unreflect`) and `getMembers` only with no class outside the
  library on the stack. A lookup class is never trusted, since a disc chooses it: `Lookup.in` moves a disc's lookup to
  `sun.misc.Unsafe` or any other public class of `sun.misc` (keeping only public access), so a rule that trusted
  `sun.misc` lookup classes let a disc's `findVirtual(Unsafe, "getInt")` resolve. Each refusal is `unsafe-member`
  (`IllegalAccessException` through `Lookup`, `IllegalAccessError` from `unreflect`).
- *Constants a verifier never sees resolved*: a method handle constant (`ldc` of a `MethodHandle`) and a bootstrap
  method's `Class` argument now resolve their class, field or method as `ldc` of a class and the invoke instructions
  do, with the access checks and the loading constraints recorded (7.5, 7.6); under `off` nothing changes.

### 7.8 A rejection

A method the verifier refuses throws `java.lang.VerifyError` in the calling thread, from the invoke that would have
entered it, with the reason as its message, each time it is called. This is the path a rejected structural check
takes today. A class-level rejection is thrown at link. A method that needs a class that cannot be loaded throws
what the load threw, not `VerifyError` (7.4). The other rules throw what the specification names:
`IllegalAccessError`, `IncompatibleClassChangeError`, `LinkageError`.

**What the viewer sees.** A title whose start dies of a refusal falls back to the title picker as any failed BD-J
boot does (`VerifyError` is already error code `verify`, named in the `bdj-failed` notice). An application that
catches the error carries on, and until now the viewer would see a menu misbehave with no word why. So the first
refusal of a session also raises a notice, code `bdj-verify`, whose text names the cause: "This disc's Java menu
broke a safety rule (*reason*), and that part of it was stopped. If the menu doesn't work, choose a playlist." The
reason is the verifier's own short, fixed wording (section 10) or the name of the rule of 7.5 or 7.6 that threw;
it never holds a class or method name (the author's call: the thrown error's message and Java's log carry those).

The notice travels as `bdj-storage` does, so the engine still imports nothing from `@seikou/bdj`: the JVM reports
a refusal to its runtime through `JvmOptions.onRefused`; the BD-J worker posts `{ type: 'verifyRefused' }` with
the kind and reason once per session, never after a stop or a failure; the session hands it to
`BdjSessionDeps.onVerifyRefused`; and the `Player` shows the notice once per disc open. The message type, the
session's dependency and the notice's code and text live in the engine (`bdj-types.ts`, `protocol.ts`). The page
shows it as it shows every notice. `docs/troubleshooting.md` gains its entry and `CHANGELOG.md` its line in the
stage that switches the verifier on.

The runtime also counts refusals and keeps the first reason (`Jvm.verifyStats()`, and telemetry
`bdj.verifyRejected`), so a test can tell a disc that misbehaves because of the verifier from one that misbehaves
for another reason.

**Before switch-on.** There is no release in counting mode. Two things stand in its place. First, the library
check (`npm run bdj-library:check`, about 80 minutes) runs over every disc with `verify: 'count'`, in both
interpreter modes, refusing nothing; its report holds counts and reasons, each refused class by the hash of its
bytes, never a name, and goes to the owner. Every refusal in it of something HotSpot accepts is fixed first, the
unprovable subroutine shapes of 7.3 apart; the owner hears before switch-on if the count of those is not small.
Second, stage 1 has already run the verifier offline over every method of every distinct class in the library,
run or not, so the check's report should hold no surprise.

### 7.9 Start-up budget and how it is measured

Budget: on the Mac host with the JIT off and the C loop, Java time to the first playlist call rises by no more than
2% on each local disc (48 ms on 2,395 ms; 37 ms on 1,838 ms), medians of three runs alternating with the commit
before, without a profile. In the default mode with a JIT (`tests/bdj/bench-startup.ts` in Node, and
`sh tools/bdj-bench/run-jsc.sh` cold and warm), no slower beyond the spread between runs.

The estimates of section 4 say the TypeScript verifier probably misses this budget, by 15 to 190 ms on the Mac
host (160 to 320 ms for the disc's code, less the 130 to 145 ms the class library no longer spends in the
structural check). The estimate is not a measurement: stage 1 times the verifier over the methods a start-up runs,
and that figure decides whether the C port (stage 6) is built. Its entry condition is: the verifier's measured
time over those methods, less the measured saving, is more than 2% of the disc's Java start-up on either local
disc. `PROFILE=link` gains the verifier's
entry among the functions it times, with its calls, its milliseconds and the bytes of code it read, split by
whether the class came from the boot jars.

## 8. Testing

- **Against HotSpot.** A corpus of small class files, each broken in one way, with HotSpot 8's verdict under
  `-Xverify:all` recorded by the class library's build beside the conformance outputs. The oracle exists: the
  build's image has OpenJDK 8, which verifies versions 45 to 49 by inference. Two practical points: the image has
  no Node and `tests/helpers/jvm-asm.ts` writes only version 52, so the assembler gains a version, the corpus is
  generated on the host by a script and committed as bytes (a test keeps the bytes equal to what the script
  makes), and the image only runs them. The corpus covers every gap of section 3, every instruction's operand
  rules, merges, handlers, initialisation (every way to misuse `new` and `this`), subroutines (nested, shared, left
  without `ret`, left by `goto`, a `ret` across two levels, a stale address, a handler inside and across one, a
  local touched and not touched), protected access, each rule of 7.6, and a class that names a missing one.
  "Equal to HotSpot" means: accepted by both, or refused by both with an error of the same class
  (`VerifyError`, `NoClassDefFoundError`, `ClassFormatError`, `IllegalAccessError`, `IncompatibleClassChangeError`,
  `LinkageError`). The class counts; the message does not; nor does when it is thrown, since HotSpot refuses the
  class at link and we refuse the method at its first call. The cases where the verdicts differ on purpose (a
  subroutine shape we cannot prove, 7.3) are listed in the test one by one.
- **The class library.** Every method of every linkable class of the three jars is accepted, in a test, by the
  rule of 7.4 for missing classes, with no `jsr`, no wrong return and no structural rejection among them. HotSpot
  cannot boot on the trimmed jar, so its verdict on the same classes is recorded against the full JDK's `rt.jar`
  with the libbluray jars on the class path; ours must accept whatever it accepts there.
- **The reproductions.** Each forged-reference case the earlier reviews wrote down becomes a test with
  `verify: 'on'`, in both modes, that ends in `VerifyError` with no instruction of the offending method carried
  out and no native entered: an int passed as a reference to a native; a forged value stored by `putfield`,
  `putstatic` and `aastore` and read by a native later; a long stored over a thread record; a wrong-class receiver
  at a field access, an invoke and an array instruction; `athrow` of an object that is no `Throwable`; `ret`
  through an int; an object used before its `<init>`.
- **Every entry.** The test of 7.1a (a): each way into bytecode refuses an unverifiable method.
- **Fuzz.** `tests/bdj/native-fuzz.test.ts` makes random methods today and requires that nothing outside the frame
  changes. It gains the stronger property: a method the verifier accepts never leaves a non-reference in a
  reference slot, a field or an array, in either interpreter, and never changes an object it was not given. A
  second fuzz mutates valid class files (the conformance jar's) a byte at a time and requires only that the verifier
  ends with a verdict.
- **Both interpreters, every suite**, as now, and under collection stress, where every stored reference is checked:
  with the verifier on, stress mode must never find a bad one in accepted code.
- **The library**, offline over every distinct class (stage 1), then the library check in counting mode before
  switch-on and again with the verifier on (7.8, section 9).

## 9. Stages

Each ends with every BD-J suite passing in both modes and its figures written into this document.

1. **Measurement only. Nothing in the player changes.** A counting tool in `tools/bdj-library/` (counts, versions,
   opcode numbers and hashes only) and a first TypeScript inference verifier run offline over the class library and
   the 59,516 distinct disc classes, each disc's classes resolved among its own jars and the class library. The
   HotSpot corpus and its recording. A timing of that verifier over the methods a start-up runs, on the Mac host
   with no JIT. A test of whether disc code under libbluray's sandbox can call `setAccessible` on a private member
   of the class library. *Exit:* this document holds the number of methods and discs refused, by reason (a missing
   class and each subroutine rule of 7.3 apart); the subroutine methods that pass; what the access rules and
   `checkPackageAccess` would refuse; the verifier's measured cost per byte and whether stage 6 runs. The owner
   is told the counts, and hears at once if the subroutine methods refused are not few.
2. **Access and class-level checks** (7.6), under `JvmOptions.verify`. *Exit:* the HotSpot corpus's access cases
   agree with `verify: 'on'`; with `count` nothing a disc sees has changed.
3. **The verifier in both interpreters, counting by default** (7.1 to 7.4; `JvmOptions.verify`, 7.1a's entries
   and flag), the class library's build-time test, and the structural check dropped for flagged classes. *Exit:* the
   HotSpot corpus agrees; the budget of 7.9 is measured in the player.
4. **The rest of the proof**: loading constraints (7.5), the checked return path and the stress-mode store test
   of 7.1a (b), the closures of 7.7 for `Unsafe`, method handles and natives, the audit of interface- and
   `Object`-typed parameters, the thread record's validation, the fuzz properties. *Exit:* with `verify: 'on'`,
   each reproduction and the every-entry test of section 8 passes in both modes; every BD-J suite passes with
   `verify: 'on'` in both modes and under stress; with the default nothing a disc sees has changed (goldens and
   plane hashes); the audit's lists (7.1a (b), 7.7) are in this document; the checked return path's cost is
   measured against 7.9.
5. **Switched on.** First the library check in counting mode, both interpreter modes, and its report to the owner
   (7.8); what HotSpot accepts is fixed. Then the default becomes `on`: `VerifyError` is thrown and the
   `bdj-verify` notice shown, with its help entry and changelog line. `docs/known-issues.md` loses its statement
   that both interpreters trust bytecode and gains what is left open. *Exit:* the library check's verdicts with the
   verifier on equal the run before; goal 3 holds. The branch may merge to main after this stage and not before.
6. **The C port**, only if stage 1 measured the budget missed (7.9's entry condition). It comes before stage 5 when
   it runs. *Exit:* identical verdicts and reasons on every corpus; the budget met.

## 10. Left to the builder

- The representation of a verifier state and how few are kept; the worklist's order.
- The exact reasons' wording (they are compared between the two implementations if stage 6 happens, so they are
  short and fixed).
- Which run-time generated classes a start-up defines and by which route (measured: 3 of version 50 with no loader
  and 4 of version 49 with one, on each local disc; not identified), and that each passes or is exempt by 7.6.
- How `VerifyError` for a method of a class already initialised reads in a stack trace.
- Where the counting tool lives and how the library check reports rejections without a name.
- Whether a rule of 7.5 or 7.6 raises the `bdj-verify` notice. It does as designed; if the counting run shows
  discs that trip an access rule and catch the error as a matter of course (HotSpot would throw it too), the notice
  is kept to the verifier's own refusals, and the report to the owner says so.

## 11. Risks

- **Real code refused.** Old compilers and obfuscators produce code HotSpot's inference accepts and a first
  implementation does not: odd subroutines, merges of unrelated types that are never used, dead code after an
  obfuscator's opaque branch. Stage 1 exists to find this before anything depends on it, and the counting run of
  the library check (7.8) finds what stage 1 missed before a viewer can.
- **A wrong accept.** The verifier is the proof; a bug in it is silent. The HotSpot corpus, the fuzz property and
  the defensive checks that stay are the answer, and they are why none of those checks goes in this stage.
- **Class loading order.** Verification loads classes earlier than execution would. A disc that depends on the
  order would behave differently; the library check is where that would show.
- **The budget.** The estimates may be wrong in either direction. The decision between TypeScript and C waits for stage
  1's measurement, and the C port is one more stage if it goes against TypeScript. Measured (section 13): the
  verifier alone over the disc code a start-up runs (70.4 and 59.5 ms on the Mac host, JIT off) is over 2% of
  start-up (48 and 37 ms) on both local discs. The C port's entry condition is not met only because it counts a
  saving that is projected, not built: the C loop's structural check of the class library's methods (117.6 and
  104.7 ms), which nothing skips yet (`codeFor` checks every method it writes; the trust flag that lets it skip
  the boot jars' comes with the verifier's entry into the interpreters). That saving exists only where the C loop
  runs. The TypeScript interpreter runs no structural check (`quicken` copies the code as it is), so there the
  verifier is all added cost and the budget is missed on both discs; every browser runs the TypeScript interpreter
  today (`bdj-worker-entry.ts` gives the worker no `nativeModule`; turning the C loop on in browsers is the last task
  of the C loop's stage-2 plan, not done on this branch). On the C loop, once the saving is built, what is left of
  the budget must also hold the checked return path (7.1a, estimated 30 to 80 ms) and the reading of class files
  the verifier makes its loader load earlier (3.7 and 5.4 ms, excluded from the timings): BDJ_DISC_A keeps 11.6 to
  61.6 ms in hand, BDJ_DISC_B between 3.0 ms over and 47.0 ms in hand.
- **The sandbox.** Disc code under libbluray's security manager may not call `setAccessible` on a private member of
  the class library, nor even look one up. Measured on 2026-12-16 with a probe Xlet (`tests/bdj/xlets/probe.jar`,
  source in `tests/bdj/xlets/src/bdjweb/probe/`) on a disc of its own: under the harness (libbluray on HotSpot),
  `getDeclaredField` of `String`'s private `value` throws `java.security.AccessControlException`
  (`RuntimePermission "accessDeclaredMembers"`), so `setAccessible: denied java.security.AccessControlException`; and
  `setAccessible(true)` on a public field of the same class is refused too (`ReflectPermission
  "suppressAccessChecks"`). In ours the three answers are the same, with the same permissions named, in both
  interpreter modes. So the access check on `Unsafe`'s private field cannot be passed by reflection from a disc, as
  long as the security manager stays installed and the caller tests behind it are right. To repeat it: copy
  `fixtures/synthetic/disc-bdj-store` to a scratch folder, replace its `BDMV/JAR/00000.jar` with `probe.jar` and its
  `BDMV/BDJO/00000.bdjo` with one `buildBdjo` (`tests/helpers/bdjo-builder.ts`) writes for jar `00000`, HAVi
  configuration 1 and one application (control code 1, an organisation of its own, initial class
  `bdjweb.probe.AccessProbeXlet`); run `tools/bdj-trace/run.sh <folder> --seconds 15` and read the probe's `logN`
  lines on stderr, and `replayBdj(<folder>, { log })` (`tests/bdj/replay.ts`) with and without `BDJ_NATIVE=1` for ours.
- **ReflectionFactory.** `sun.reflect.ReflectionFactory` hands out accessors that skip access checks and
  constructors that skip a class's own. Probed on 2026-12-16 in ours (`tests/bdj/verify-boundary.test.ts`, under
  libbluray's `BDJSecurityManager`, a disc class of its own loader with a protection domain of no permissions, under
  `on` and `count`, both interpreters): naming it in the disc's code and calling `getReflectionFactory` is
  `AccessControlException` (`RuntimePermission "reflectionFactoryAccess"`, its own check); `Class.forName` gives the
  disc its `Class` (libbluray's package rules allow it), but finding `getReflectionFactory` by reflection, through
  that `Class` or one the class library hands over, fails earlier with NoClassDefFoundError for
  `java/io/OptionalDataException`, which the trimmed class library leaves out and which listing the class's methods
  needs. So a disc reaches neither the factory nor its accessors, by name or by reflection. The probe was not run
  under HotSpot, whose full class library holds `OptionalDataException`.
- **Subroutines.** The rules of 7.3 are stricter than the specification's text where it is silent. Real methods
  they refuse stop working once the verifier is on; stage 1 counts them before that. Counted (section 13): none of
  the 421 distinct methods with a `jsr` in the library copies is refused.
- **Classes the trimmed class library lacks.** A method whose verification needs a class neither the disc nor the
  class library holds (402 distinct methods of 207 classes on 68 discs; section 13) is refused at run time with
  whatever loading that class throws, even when the path that needs it never runs. HotSpot accepts most of them
  only because the JDK holds the platform classes our jars leave out.
- **The class library's own generated code.** Reflection's serialization constructor accessors (made at run time by
  the class library's generator, `JClass.reflectionAccessor`) call a superclass's constructor on an object of
  another class, which no verifier following 4.10 accepts; each local disc's start-up runs one. Unless such classes
  are trusted as the class library is, switching the verifier on breaks them (section 13).

## 12. Decided by the owner

On 2026-12-16.

1. Each method is verified at its first execution (6.3).
2. The class library is verified at build time and trusted at run time by the boot-jar flag; no hash is checked at
   run time (6.2, 7.1a).
3. TypeScript first; a C port only if the budget is missed (6.4).
4. The budget is 2% of Java start-up (7.9). The estimate says the TypeScript verifier probably misses it, so stage
   1's measurement decides whether stage 6 runs.
5. Access checks at resolution, with `checkPackageAccess`, and loading constraints are in this stage (7.5, 7.6).
6. The verifier enforces as soon as it is switched on; no release runs it in counting mode. Before switch-on the
   library check runs over every disc in counting mode and its report goes to the owner; after it, a refused
   method throws `VerifyError` and the player shows the `bdj-verify` notice (7.8).
7. A method HotSpot accepts and the verifier refuses is a bug to fix, except a subroutine shape that cannot be
   proved safe, which stays refused. Stage 1 counts those, and the owner hears before switch-on if they are not
   few.
8. No defensive check is removed in this stage (7.7).
9. The branch merges to main only after the verifier enforces (stage 5).

## 13. Measured as it landed

**Stage 1: the measuring tools, the corpus and the oracle** (2026-12-16).

- `npm run bdj-library:classes -- [--distinct]` (`tools/bdj-library/classes.ts`) reproduces section 4's class-file
  table exactly: `rt-bdj.jar` 2,917 classes, 27,604 methods, 1,431,276 bytes, 11,951 with a `StackMapTable`;
  `libbluray-j2se.jar` 759 / 3,989 / 161,531 (48: 726, 49: 33); `libbluray-awt-j2se.jar` 33 / 527 / 19,083; none
  with `jsr`, a structural rejection or a wrong return. The library, every copy (176 discs, 1,303 jars): 146,353
  classes (45: 80,235, 46: 32, 47: 66,086), 1,195,520 methods, 71,898,856 bytes, `jsr` 3,288, `ret` 1,409, 1,307
  methods with a `jsr`, no structural rejection, 10 methods with a wrong return. Distinct: 59,516 classes (45:
  36,901, 46: 20, 47: 22,595), 518,804 methods, 33,188,178 bytes, `jsr` 1,059, `ret` 473, 421 methods with a `jsr`,
  2 with a wrong return.
- The corpus (`scripts/make-verify-corpus.ts`, `tests/bdj/verify/`): 233 cases in 237 class files (236 in 240 since the three cases of a class named as an array type, below), at versions 45,
  47, 49 and 51; 40 of them valid. HotSpot 8 under `-Xverify:all` (`tools/bdj-classlib/oracle.sh`) accepts 70 and
  refuses 163 (166 of the 236: three more `ClassFormatError`): 137 `VerifyError`, 6 `ClassFormatError`, 5 `NoClassDefFoundError`, 6 `IllegalAccessError`, 9
  `IncompatibleClassChangeError` (the counts are `tests/bdj/verify/hotspot.json`'s). Version 45 is written as 45.3:
  HotSpot reads a 45.0 to 45.2 Code attribute with narrower fields and refuses the assembler's as malformed.
- Verdicts the rules of section 7 should know of:
  - HotSpot refuses a subroutine with two `ret` instructions ("Multiple returns to single jsr"; `subroutine-two-rets`,
    two branches of the subroutine). A handler inside a subroutine with a `ret` of its own was refused the same way
    while the corpus was built, so `subroutine-handler-inside` joins its handler to the subroutine's one `ret`, and is
    accepted. Section 4's 112 methods with more than one `ret` must then hold them in different subroutines, or
    HotSpot refuses them too.
  - HotSpot accepts a subroutine left by `goto` and one left by `return` with no `ret`, a `ret` that leaves two
    levels, and a handler covering code inside and outside a subroutine that does not `ret`.
  - Each stale return address (Review Focus 1: in a local, on the stack, copied by `dup`, through a handler) is
    refused, as an unusable local at the `ret`.
  - HotSpot accepts an uninitialised object kept on the stack across a backward branch
    (`new-across-backward-branch`), and a method that names a missing class on a path that never runs
    (`missing-class-not-run`); section 7.4 refuses the second on purpose.
  - Putting a final static field of the class's own outside `<clinit>` is accepted (Java 8 checks only other
    classes); an abstract method in a class that is not abstract is accepted.
- The class library under HotSpot (`tests/bdj/verify/hotspot-library.json`): 3,706 of the 3,709 classes of the three
  jars link and are accepted, none refused. The 3 left are libbluray's `java.io.DefaultFileSystem`,
  `FileInputStream` and `FileInputStream$1`, whose names `rt-bdj.jar` also holds: HotSpot cannot start with
  libbluray's (they need libbluray's natives), so the JDK's are linked in their place and those three are recorded
  as `shadowed`.
- The sandbox probe: section 11.

**The verifier's core: types, merges and every instruction, without subroutines** (2026-12-16).

- `packages/bdj/src/jvm/verify/` holds the inference verifier as a pure function (`verifyCode`), with `jarFacts` for
  code verified where no loader runs. Nothing in the player calls it. `jsr`, `jsr_w` and `ret` answer `unsupported`
  where the code can reach them.
- The corpus: 182 of the 233 cases are compared (every family but `subroutine`, `access`, `class` and `missing`,
  less six cases of family `valid` that are subroutines) and all 182 agree, with no exception listed: 123 refused
  where HotSpot throws `VerifyError`, 54 accepted with it, 4 refused as `structure` where it throws
  `ClassFormatError`, 1 accepted where it throws `IllegalAccessError`. Since the three cases of a class named as an
  array type joined them: 185 of 236 compared, all agreeing (7 `ClassFormatError` refused as `structure`, by the
  one rule for malformed class files; no case is mapped by its id).
- The class library (`tests/bdj/verify-library.test.ts`): 3,709 classes; **31,693 methods accepted, none refused**;
  427 methods of 90 classes that cannot link skipped; 31,693 + 427 = 32,120 (27,604 + 3,989 + 527). 793 missing
  classes named. Every class HotSpot accepted (3,706) that links here is accepted whole.
- The rule for missing classes, measured before the owner ruled (7.4): as first written (assignable to itself and
  `Object` only, anything assignable to it, merging to `Object`) it refused 1,411 methods in 425 linkable classes
  (`not-assignable` 1,124, `handler-type` 255, `return-type` 32), every one over a class the trimmed jar lacks.
  Treating only missing classes as having no instances left 20 (a class that implements a missing
  interface, returned or passed as that interface); treating classes that cannot link the same way left none. A wildcard in both
  directions also left none and was rejected as unsound.
- Time: the 31,693 library methods (1,596,782 bytes of code) verify in about 0.3 s on the Mac host under Node, the
  slowest under 2 ms.
- **The worst case, and the bound on it.** The first figure recorded here (instructions x exception table entries,
  6.3 s at the format's limits) was measured on `nop`s, which change no local, and was wrong by orders of
  magnitude. The review measured two routes on the verifier as first committed:
  - stores x handlers x `max_locals`: every store under a handler merged the whole frame into every covering
    handler's entry. 1,000 x 1,000 x 1,000 took 855 ms, linear in each factor: about 33 hours at the format's
    limits, from a class file of 600 KB.
  - with no handler at all, a chain of k classes held in k locals and shifted one place by each pass of a loop: k
    passes of k merges of k superclass steps. 45 / 298 / 2,275 ms at k = 500 / 1,000 / 2,000.

  `FRAME_BUDGET` bounds memory only. Both are now bounded:
  - A handler's entry takes the whole frame once after the frame changes as a whole, and after that only the locals
    stored to since. Stores under handlers cost stores x handlers: 1,000 x 1,000 x 1,000 takes 10 ms.
  - **The work budget.** The flow counts its work: a word merged, copied or scanned, an exception table entry
    looked at, a superclass stepped over and a character of a name or descriptor read for the first time count one
    each; a dimension of two array types passed counts three; an instruction eight. Past `WORK_BUDGET` =
    16,777,216 the method is refused as `unsupported` ("the method needs more work than the verifier does for
    one"), checked at every instruction and inside any one instruction's merges. The largest count a class-library
    method needs is **95,783** (a method of 17,954 bytes and 82 locals; the test pins it); the budget is **175
    times** that. Tests assert the count, not the clock.
  - **Every operation costs what it counts.** The budget as first built left three kinds of work out, which the
    second review measured: array types compared name by name (two names of 60,000 characters under 255
    dimensions: 33 s accepted at 13% of the budget), merged name by name (1.2 ms a merge), and the scan `new`
    makes of all of `max_locals` (6.6 s accepted at 19%). Now a type is a number: the table of a verification
    reads a name once, an array type holds its component's number, and a constant's class, member and
    descriptor types are kept by the constant's index, so no instruction, merge or check reads a name again;
    the first reading is counted by its length, and `new` counts the slots it scans. Those three routes are now
    refused at the budget after 34 ms, 46 ms and 13 ms. Verdicts, reasons, pcs and details are unchanged: no
    difference from the build before on the 32,120 library methods, every method of the 233 corpus cases and
    300,000 random methods.
  - **Time at the full budget**, in Node on the Mac host, for the worst method of each kind of work found:
    stores under 65,535 handlers 55 ms (the most found); merges of 255-dimension arrays of a 400-class chain 46 ms;
    stores under 300 handlers 45 ms; assignability between 255-dimension arrays 34 ms; calls with a long chain's
    receiver and arguments 20 ms; superclass walks of a 2,000-class chain 14 ms; `new` under 65,535 locals 13 ms.
    The chain shifted through its locals is accepted at k = 250 in 9 ms and refused from k = 500 after 16 ms.
    Outside the count, each done once and bounded by the method's size: the scan for leaders and the exception
    table's ranges. `ClassFacts.lookup` and `protectedIn` are asked once a name and once a member reference a
    method; what they cost is the facts' to bound.
  - **The structural check is outside the count, and is not bounded by the method's size.** It reads every
    descriptor the code names, so it is bounded by the bytes of the constants the code names, which a class file
    can make large: 250 distinct descriptors of 60,000 characters cost 74 ms in `checkStructure` alone, and 2,000
    of them (120 MB of constants) 3.6 s, after which `verifyCode` ran the structural pass again (1.9 s) before the
    flow refused the method (the third review's measurement). A descriptor its process-wide cache
    (`descriptorSlots`) holds under another string object is compared whole at every call that names it: 21,000
    calls of one of 63,503 characters take 28 ms. That cache also grows with every distinct descriptor and is never
    emptied. `verifyCode` now takes the structural check's answer from a caller that has run it, so the pass need
    not run twice. The answer keeps the method it judged, and `verifyCode` uses it only for that method (the
    very code, constant pool and exception table arrays, the same sizes, descriptor and hooked gotos, `starts` as
    long as the code); any other answer is passed over and the pass runs, so no method is typed on another's
    structural guarantees.
  - **What the facts answer is held to the shape of a class** (the fourth review: two legally named classes whose
    superclass the facts named `[I` merged to `int[]`, and `aload_1; iconst_0; iaload` on the merged value was
    accepted; not reachable through `jarFacts`, reachable once run-time facts exist, since `Loader.link` resolves
    a `super_class` of `[I` to the array class). Every class the facts give is checked with its whole chain of
    superclasses before anything is read from it (`ClassTable.admit`): it has the name asked for; unless opaque it
    has a class's name (4.2.1), and is named `java/lang/Object` exactly when it has no superclass; an opaque class
    has none; a superclass is neither opaque nor an interface; the chain does not come back to itself. A method
    whose verification meets a class that breaks this is refused as `structure`. The routes a name the facts
    answer took to a type or a comparison, each closed and tested: the common superclass of a merge (`wordOf` of
    each chain entry, which also answers Object for an array's name whatever was admitted); `assignable`'s target
    class, handed in by a caller; the chain of the method's class for the protected rule, whose array-named entry
    made the facts be asked for an array type; the class `protectedIn` answers, whose name gave its package and
    told Object for an array's `clone` (Object is now the class the loader gives for the name, by identity); a
    class answered under another name than asked; a chain through an interface or an opaque class, or one that
    never ends (which walked for ever). The protected rule still tells a package by the declaring class's name,
    now a checked class name; the loader is not in `ClassInfo`. The walk is counted by the names' lengths; the
    library's largest work count is unchanged at 95,783. A class's fields may not contradict each other either
    (the fifth review: an opaque interface took any value in, as an interface, and gave it out as any class, as
    an opaque class): an opaque class is no interface, is not Object and has no array's name; an interface's
    superclass is Object; no class answered has a component. A `ClassInfo`'s fields never change once answered
    (`types.ts` says so); the verifier does not lean on that for an accept: `admit` reads each superclass once,
    a merge refuses an opaque class or an interface it meets on a chain, and no walk of a chain is longer than
    the number of classes admitted.
  - `new` counts `max_locals + sp` for its scan, so a method of 65,535 locals is refused for the budget after
    about 255 `new`s. The disc-library run must report any method this refuses.
  - `FRAME_BUDGET` is 4,194,304 words (16 MB) for one method: the number of leaders reached times
    (`max_locals` + `max_stack` + 2). It can refuse legitimate code with many branch targets and many slots (65,535
    locals allow 63 leaders; 1,000 locals and 1,000 stack slots allow 2,095).
  - **The run over the disc library must report** its largest work count, and every method refused for the work
    budget or for `FRAME_BUDGET`, since either refuses code that is not wrong.
- Owed by later work:
  - **Before the verifier enters the player** (the stage that puts it in both interpreters): count the descriptor
    bytes the structural pass reads against the work budget, or cap a constant's and a class file's size where a
    class is defined; run the structural pass once for a method, handing its answer to `verifyCode`; bound the
    process-wide `descriptorSlots` cache or scope it to a class. A handed-in structural answer is tied to its
    method by the identity of the `code`, constant pool and exception table arrays, not by what they hold, so
    nothing may write `code` between the check and the verification: both run after the load-time pass that
    puts the loop hooks in. And `jarFacts` does not make a class whose superclass is an interface opaque (it
    links by the jars' names alone), so a method whose verification looks such a class up is refused as
    `structure`; the run-time facts will answer the same for one this loader linked. The counting run over the
    disc library reports every `structure` refusal that is about a class's shape.
  - **A class's name is checked where the class is defined**, owed by that stage and by the loader work: neither
    `parseClassFile` nor `Loader.define` checks that `this_class` and `super_class` are class names (4.2.1), and
    `ClassLoader.defineClass` with a null name takes the file's. A class named `[I` made `this` an `int[]` to the
    verifier, which accepted `aload_0; iconst_0; iaload` in its instance method: a wrong accept from the first
    build, found by the third review. The verifier now refuses every method of a class whose name or superclass's
    name is not a class name, as `structure`, and three corpus cases hold it to HotSpot (`class-named-int-array`,
    `class-named-object-array` and `superclass-named-array`: `ClassFormatError`, each for the bytes). The oracle
    defines a class file that claims an array's name directly and with no name given: `Class.forName` answers
    such a name with the array type and never asks a loader, and `defineClass` given the name throws
    `NoClassDefFoundError` from the JDK's own Java code before the VM reads a byte, whatever the file holds (the
    first recording of the two cases was that, and not HotSpot's verdict). Every other recorded verdict that is
    no `VerifyError` was checked the same way: each is thrown by the VM as it defines or links the case's class,
    or by the case's own method as it runs, none by the oracle's reflection, and each is the same with and
    without a name given. The check belongs at
    definition, where a name that is refused never becomes a class at all.
  - **Loading constraints (7.5)** owe way 1 of 7.4's condition: a descriptor of a boot-jar member, reached from a
    class outside the boot jars (a reference or an override), that names a class the boot loader cannot load is a
    violation when the other loader has or later defines that name.
  - **The boundary audit (7.1a (b), 7.7)** owes way 2: on the checked return path, and for a native's or
    TypeScript's store, "the declared class cannot load" means "the value must be null". A library native whose
    descriptor returns a missing class is this case.
  - **The end of `handlerFor`'s match by name** owes way 3.
  - **The boot-jar flag and the loader (7.1a)** owe way 4: a class defined at run time into the bootstrap loader
    (`Unsafe.defineClass`, `Proxy.defineClass0`, `defineAnonymousClass` with a null loader; `loadBoot` answers what
    the boot loader already holds first) must not take a name the jars lack, or a missing class gains instances
    and a library class that could not link becomes linkable.
  - **The run-time facts** must never answer a class as one with no instances; only `jarFacts` does.
  - **Subroutines (7.3)** owed the six `valid` cases the comparison required to answer `unsupported`; they are
    compared now (below).
  - **Access checks (7.6)** owe `protected-not-subclass`, which HotSpot refuses with `IllegalAccessError` at
    resolution and the verifier rightly accepts, beside the family `access` (`class-not-public-other-package`,
    `final-field-put-other-class`, `package-method-other-package`, `private-field-read`, `private-method-call`).
- Calls made while building: a stack slot whose two paths disagree became unusable instead of failing the merge
  (7.2) until the subroutine work measured HotSpot on it and made it a rejection (below); the protected rule tells a run-time package by the
  class's name, since the facts carry no loader, and applies when the member's declaring class is in another
  package.
- Where the verifier accepts more than the specification's text, each on the safe side, and what it leans on:
  - An uninitialised object in a local of code a handler covers may be initialised by the handler (4.10.2.4 forbids
    the local). Nothing later is leaned on: the object has its class's layout from `new`, nothing but a constructor
    call may use it, and no slot can hold the type when its `new` runs again (the argument at the top of
    `flow.ts`). What can happen is a constructor run on an object another constructor call left half made.
  - A handler around a constructor's call of `super(...)` or `this(...)` may call it again and then return. The
    frame at the handler says no constructor was called, so the return still needs a call on that path; a
    superclass's constructor may run twice on one object. Nothing later is leaned on.
  - `putfield` on `this` before the constructor call checks that the reference names the method's own class, not
    that the field is declared in it (4.10.2.4); a field of a superclass named through the class passes. It leans
    on field resolution (5.4.3.2) finding the field in the class or above, so the object has it, and on the
    value's type being checked against the descriptor here. Making it exact needs the class's field list, which
    the verifier's input does not carry.
  - `invokespecial` of a method (not a constructor) through a reference that names any interface passes, whether
    or not the class implements it, because an interface is `Object` to the verifier. It leans on what every
    interface-typed value leans on: the run-time checks of 7.7 and method resolution at the call.
  - `VerifyInput.major` is read for one rule only (`jsr`, `jsr_w` and `ret` from version 51 are `jsr-version`):
    `invokedynamic`, and `ldc` of a class, method type or method handle, are typed the same at every version. Whether the instruction or constant exists at the class file's version is
    left to the class-level checks (7.6) and to resolution.

**Subroutines: `jsr`, `jsr_w` and `ret`** (2026-12-16).

- `verify/subroutines.ts` holds the lists; `flow.ts` the rules of 7.3, with the proof they rest on at its top.
  `verifyCode` answers `unsupported` only for a method over the work or frame budget.
- The corpus is 408 cases (412 class files; HotSpot accepts 149): the first 28 subroutine probes and 8 on stacks
  that meet with different types, then 136 more on return addresses, objects not yet initialised, constructors,
  recursion, levels and unusable stack slots. 379 are compared (every family but `access`, `class` and `missing`)
  and all agree, with **no case refused on purpose**: 224 refused with `VerifyError`, 144 accepted, 7
  `ClassFormatError` refused as `structure`, 1 accepted where HotSpot throws `IllegalAccessError`, and 3 that
  HotSpot answers with a plain `LinkageError` (below). No verdict recorded before changed.
- What HotSpot 8 was measured to do, each a corpus case, where the specification's text does not decide:
  - refuses a second `ret` instruction for one subroutine;
  - counts a read as touching a local;
  - hides the caller's objects not yet initialised from a subroutine: refuses a subroutine that reads one from a
    local or calls its constructor, on any path; accepts one in a local the subroutine leaves alone, initialised
    after the return, also when another call of the subroutine has another type there; accepts one on the stack
    at a `jsr` or a `ret` that is only popped, and refuses its use. (An earlier entry here said HotSpot refuses
    one on the stack at a `jsr`: that was a mis-measurement; it refuses the use.)
  - refuses a constructor run on one object twice through a copy the subroutine left alone
    (`new-twice-through-untouched-copy`): the rule that hides the object is what refuses it;
  - refuses return addresses of two subroutines that meet on the stack, also when one is dead; accepts them in a
    local (unusable there), and two activations of one subroutine on the stack;
  - lets a dead return address be popped or stored, and refuses a `ret` through it or through a copy;
  - judges recursion by the order it follows instructions in (the `recursion-*` cases: the same subroutine with a
    branch out to a call is accepted when the call stands before the next call in the code and refused when it
    stands after);
  - accepts a subroutine called from inside another and from outside it, and refuses the outer subroutine's own
    `ret` after such a call (`two-levels-*`, `three-levels-and-two-*`);
  - accepts a subroutine called again after being left by `goto`, a `ret` across two levels, a call of a
    subroutine after another was left without a `ret`;
  - refuses stack slots of int and reference, int and float, long and two ints, two `new`s, a `new` and null
    where paths meet, used or not; accepts two classes there as their superclass;
  - with an unusable slot on the stack, accepts anything meeting that slot later and refuses any change of the
    stack, at every instruction (`unusable-slot-*`);
  - in a constructor, takes "has called another constructor" after a return from the `ret`'s frame alone
    (`constructor-subroutine-before-and-after-super` is refused at its `return`).
- A differential run against HotSpot (a scratch generator, not in the repository: programs over `jsr`, `ret`,
  `astore`, `aload`, `iload`, `dup`, `swap`, `pop`, `ifeq`, `goto`, `athrow`, `new`, constructor calls and
  handlers, loaded under `-Xverify:all` and linked, never run), over 105,000 class files in three runs, one of
  them of constructors: 33,779 refused by both, 68,993 accepted by both, **none accepted here that HotSpot
  refuses with `VerifyError`, none refused here that HotSpot accepts**. Every shape the earlier runs disagreed on
  is a corpus case now.
- `LinkageError: Illegal class file encountered` (2,228 of those class files, all accepted here): HotSpot's
  verifier passed them and a later pass of its own, which only methods with a `jsr` get, did not. It follows code
  no verifier reaches: a handler over code nothing reaches, the instructions after a `jsr` whose subroutine never
  returns, a `jsr` as the last instruction. Measured: with every instruction our flow does not reach replaced by
  `return`, and handlers over none of the reached code dropped, HotSpot accepts all 2,228. None is a wrong accept.
  Three corpus cases hold the shapes; the comparison pins their ids.
- The class library: 31,693 accepted, 0 refused, 427 skipped (90 classes that cannot link), no method unsupported;
  the most work for one method is 95,784: one more than before, because choosing the next leader to follow, now
  a search going round the code, is counted (the library has no `jsr`; nothing else moved).
- The disc library (176 discs, 59,516 distinct classes, run from a scratch script that prints counts only, each
  class's names resolved against its own jar first): **all 421 distinct methods with `jsr` or `ret` are
  accepted**, and all 518,383 without. (A first run resolved every name against a disc's jars in one fixed order
  and refused 3 methods, 1 `not-assignable` and 2 `handler-type`: artefacts of a name with two definitions in one
  disc's jars.) The most work for a method with a subroutine is 216,668; for any method 851,496.
- Cost: a `jsr`, the instruction after it and a `ret` each keep a frame, and a return is worked out from two kept
  frames, so nested subroutines cost frames and not paths. A nest of k subroutines, each called twice from the one
  outside it (2^k paths down), measured 1,400 units of work at k = 4, 5,328 at 8, 22,834 at 16, 127,438 at 32,
  758,979 at 64 and 5,069,908 at 128 (about k^2.7); from 200 deep it is refused as `unsupported` at the work
  budget, and at 3,000 deep at the frame budget, each in under 20 ms. Many calls of one subroutine cost one
  return each: 5,000 calls in a frame of 400 locals take 12.5 M units (18 ms), and 13,000, all a method's code
  can hold, stop at the budget.
- Each rule was removed in turn and the tests run: every removal fails a unit test or a corpus case, the hiding
  of objects not yet initialised among them (an earlier entry here called a comparison at the return redundant;
  it was not).
- **What a handler is given** (after the second review; each a corpus case, `handler-over-*` and
  `constructor-handler-*`). The frame before every instruction it covers, and nothing of what a store, `iinc` or
  `ret` does as its last act (HotSpot accepts a handler that reads the old type after a store that is the last
  instruction covered). Two instructions give it a second frame: a constructor call, with every slot of the
  object it is called on unusable (HotSpot: "Accessing value from uninitialized register"; 4.10.1.9), `this` of a
  constructor included, so a handler over `super(...)` may only throw; and a `jsr`, with the caller's objects not
  yet initialised unusable as the subroutine has them. Before this a handler could call a constructor again on
  an object whose constructor had thrown, when the call was the last instruction covered.
- **Arrays and interfaces** (`interface-*`, `cloneable-*`, `serializable-*`): HotSpot refuses an array of
  references (of arrays too) as the receiver of `invokeinterface`, as an argument, a field's value or a return
  value of an interface type other than `Cloneable` and `java.io.Serializable`, by component as well
  (`Object[][]` is no `Runnable[]`); accepts an array of a primitive type as any interface; accepts `checkcast`
  and `aastore` of anything; holds the receiver of an `invokeinterface` that names a class to that class; and
  where an interface and an array meet makes `Object`, which it accepts as a receiver. The verifier does the
  same, and the test of a slot that must be covered under an unusable stack slot is this assignability.
  `flow.ts`'s header says what the interpreters must keep because of it: the search of the receiver's own class
  at every `invokeinterface`, before any table is indexed by the interface.
- The corpus after it: 490 cases (494 class files; HotSpot accepts 199), 461 compared, all agree, none refused on
  purpose: 256 `VerifyError` refused, 194 accepted, 7 `ClassFormatError`, 1 `IllegalAccessError`, 3 `LinkageError`.
- A second differential with a wider alphabet (the above and `long`, `pop2`, `dup2`, `tableswitch`, strings,
  interface-typed slots through `checkcast` and `invokeinterface`, arrays of strings and of an interface with
  `aaload`, `aastore`, `arraylength`), 70,000 class files in three runs, one of constructors: 27,571 refused by
  both, 41,399 accepted by both, 1,030 `LinkageError` after HotSpot's verifier passed, **0 accepted here that
  HotSpot's verifier refuses, 0 refused here that it accepts**.
- The class library is unchanged by these rules: 31,693 / 0 / 427, most work 95,784. The disc library (own jar
  first): all 421 methods with `jsr` or `ret` and all 518,383 without are still accepted; the most work for one
  method rose from 851,496 to 1,348,872 (the second frame a constructor call gives each handler over it), for one
  with a subroutine from 216,668 to 217,348.
- Owed elsewhere. The structural check (when it is wired in before the flow): a handler whose `handler_pc` is 0
  over a range nothing reaches is accepted here and is a `ClassFormatError` in HotSpot ("Illegal exception table
  handler"); and code nothing reaches that falls off the end of the method is refused here as `structure` where
  HotSpot's verifier accepts it. The measurement stage: a disc class's names are to be resolved against its own
  jar first, as above.

**Access checks at resolution, and the class library known by where its bytes came from** (2026-12-16).

- `JvmOptions.verify` (`off`, `count`, `on`; `BDJ_VERIFY` in tests and tools; `off` by default) and
  `Jvm.verifyStats()`. A refusal is counted once per rule a class breaks (by kind, reason and class hash).
- The corpus's families `access` and `class` with `protected-not-subclass`, 24 cases, run in a JVM with `verify: 'on'`
  as the oracle runs them (a loader whose parent is the bootstrap loader, then `run`), with the bytecode verifier's
  verdict first: all 24 agree with HotSpot by the class of the error, in the TypeScript interpreter and on the C loop
  (6 `IllegalAccessError`, 9 `IncompatibleClassChangeError`, 3 `VerifyError`, 2 `ClassFormatError`, 4 accepted).
- BDJ_DISC_A and BDJ_DISC_B started through `tests/bdj/replay-player.ts` to their second playlist selection, with
  `BDJ_VERIFY=count` in both interpreters and with `BDJ_VERIFY=on`: **nothing refused** (no kind, no reason), and both
  select the same two playlists as with the switch off.
- What Java defines into the bootstrap loader while it runs, measured over the conformance programs and the BD-J
  suites: only `java/lang/invoke/BoundMethodHandle$Species_*` (Unsafe.defineClass), `com/sun/proxy/$Proxy<n>`
  (Proxy.defineClass0) and anonymous `<host>$$Lambda$<n>` classes of boot hosts. These three shapes are the only names
  such a definition may take (`bootGeneratedName`); none of the names the boot jars' constant pools and descriptors
  give and the jars lack matches them. Every other name, and any name the jars hold, is a refusal (LinkageError under
  `on`).
- A class loader other than the bootstrap loader is refused a `java` package by the class library's own
  `ClassLoader.preDefineClass` (SecurityException) whatever the switch; Unsafe.defineClass into such a loader did not
  ask it, and is now a refusal too. Defining in another boot package (not `java`) stays allowed; the run-time package
  is told by name and loader at resolution, and the bytecode verifier's protected rule, which tells it by name alone,
  is closed at resolution for a protected instance member of a boot-jar class reached from a package of the same name
  in another loader.
- With `BDJ_VERIFY=on`, four of the BD-J suites' tests throw `IllegalAccessError`: three in
  `tests/bdj/native-differential.test.ts` (an `invokespecial` of another class's private method; reads of
  `Unsafe.theUnsafe`, a private field, from a class of the test's) and one in `packages/bdj/src/session.test.ts` (a call
  of `java.lang.Shutdown.halt`, a package-private class, from a class of the test's). Each is code Java forbids,
  rightly refused; under `off` and `count` every test passes as before.
- A class's superclass and superinterfaces are class references of the class (§5.3.5, §5.4.3.1): for a class from
  anywhere but the boot jars, each must be accessible to it, else a refusal (`superclass-not-accessible`,
  `superinterface-not-accessible`; IllegalAccessError under `on`), and for a class of a loader with a protection
  domain `ClassLoader.checkPackageAccess` runs on each. Without this a disc's class could extend the class library's
  package-private `sun.reflect.MagicAccessorImpl` and so take no access check at all.
- Only reflection's own accessors skip the access checks: the class library's subclasses of `MagicAccessorImpl` (from
  the boot jars), and a class `Unsafe.defineClass` defines into an instance of the library's
  `sun.reflect.DelegatingClassLoader` under a name its accessor generator gives (`JClass.reflectionAccessor`). A disc
  reaches neither: Unsafe is the class library's (`getUnsafe` asks for a caller of the bootstrap loader, `theUnsafe` is
  private), and DelegatingClassLoader is package-private in a restricted package. A class's name or superclass grants
  nothing on its own.
- An instance initialisation method is looked up in the named class only (§5.4.3.3): `invokespecial X.<init>` that
  only a superclass of X declares is a refusal (`class-change/init-not-declared`; NoSuchMethodError under `on`).
  The corpus owes a case for it, with HotSpot's verdict.
- The table's natives are bound only to methods of classes from the boot jars: a class of another loader that takes a
  library class's name (`sun/misc/Unsafe` in a loader of its own) is refused them (`access/native-outside-library`;
  UnsatisfiedLinkError under `on`). Every other decision that asked `loader === null` to mean the class library (the
  loop's C calls and String fields, `@CallerSensitive`, the java.lang.invoke package's own callers, the graphics
  intrinsics' classes, the frames reflection skips) asks `fromBootJars` instead, the java.lang.invoke one also taking a
  class its host is a library class of, or a species the library spins (`bootGeneratedName`). Tests whose made-up
  classes stand in for the class library (registered natives, java.lang.invoke's package-private methods) define them
  through `Loader.defineLibraryClass`, which nothing under `packages/bdj/src` calls.
- An anonymous class of a boot host takes the host's own name followed by `$$Lambda$` and a number, never a name in
  another package.
- Under `count`, ClassLoader.checkPackageAccess and the installed security manager's Java code run where nothing ran
  before (at resolution and as a class links): classes may initialise earlier and the timing changes, though no result
  does. A proxy of a non-public interface of the class library would now be LinkageError under `on` (the proxy's name
  is in the interface's package, which `bootGeneratedName` does not take).
- Owed before `on` becomes the default:
  - `invokevirtual` of a static method on the C loop under `off` and `count` still stops the JVM (the driver's old
    fatal error; the two tests that would show it are skipped there); under `on` it is IncompatibleClassChangeError.
  - Four tests run code Java forbids and fail under `BDJ_VERIFY=on`: three in `tests/bdj/native-differential.test.ts`
    and one in `packages/bdj/src/session.test.ts` (listed above). They need `verify: 'off'` or rewriting.
  - The boundary work owes the access checks of the classes a method-handle constant and a bootstrap method's
    arguments name (`natives/invoke.ts`), which resolve without `checkClassReference`.

**Loading constraints** (2026-12-16).

- The table is `packages/bdj/src/jvm/constraints.ts` (`LoadingConstraints`), held by the `Loader` and used only when the
  JVM verifies anything (`count` or `on`; under `off` it stays empty). Per class name, sets of loaders that must give
  the name one class, closed under transitivity, each with the class one of them gives it. Recorded, all or none,
  when a field or method reference resolves to a member a class of another loader declares (each class name of the
  member's descriptor; a signature-polymorphic method takes none), and as a class links, for every pair of a method
  the interpreters may select on an instance of it and a method a call may have resolved to, declared by classes of
  two loaders (each class name of the resolved method's descriptor). The pairs come from `selections` (loader.ts),
  which asks the code the interpreters select with (the vtable for invokevirtual, `findMethod` for invokespecial from
  a subclass, `selectMethod`'s choice for invokeinterface, invokevirtual of an interface's method, the C loop's
  interface tables and reflection), and pairs only what the new class changes from its superclass, which linked
  first: each vtable entry it replaces with the superclass's entry there; each method it declares with the nearest
  instance method of the name a superclass declares; for each name it declares, or an interface new to it declares,
  the choice with every superinterface's method of the name. The constraints being an equivalence per class name,
  these chains bind every declaration up the hierarchy to what runs, so a default
  method taking the place of an inherited interface's method, a superclass's method satisfying a new interface, and
  an override two levels up with a class of a third loader between are all constrained; an abstract class is checked
  again at each subclass, and an interface, never a receiver's class, records none. A link's work is linear in the
  hierarchy for each method the class declares or takes on with a new interface (counted in `selectionWork`, and held
  to that bound by a test): a hierarchy of 3.9 MiB of class files (a chain of 900 classes of 50 methods, then 3000
  interfaces with defaults of 20 shared names taken on by one class) links that class in 10 to 26 ms under `count` and
  `on` (2 ms for the measure itself); the former derivation took 1.8 s for a tenth of it. The C tables take 9 to 11 s
  for that class in the C loop, with the switch off too: theirs, not this. `I.super.m()` is an invokespecial
  resolved to the default itself, so the resolution's constraint covers it. The check runs after the class is made
  and before anything but its loader's class list has it; a refusal forgets it, and a link failing after the record
  undoes the record. Checked then, and whenever a loader of a set comes to give the name a class: at a definition
  and when a Java loader's `loadClass` answers. Refusals: `loading-constraint/field-reference`, `method-reference`,
  `override`, `class-defined`, `class-loaded`, `initiated-twice`; LinkageError under `on`. A refused resolution is not
  cached and records nothing.
- **A loader's class of a name never changes.** Under `on`, once a loader's table gives a name a class it keeps it
  (`Loader.record`, the table's one writer, says so and checks it). Two ways could change it, each refused
  (`initiated-twice`, LinkageError), the first record kept, counted under `count` and replacing the record as under
  `off`: a second load of the name in flight beside the first (another thread, or a `loadClass` that loads the name
  through itself, for `resolveIn` and `Class.forName` look for a recorded answer only before a load starts) whose
  different answer comes last; and a loader given another loader's class of the name (it delegated) then defining
  its own (5.3.5's first step: the loader is already an initiating loader of the name). Defining a name twice is
  LinkageError in every mode; `findLoadedClass` and every array class of the name read the same record. Nothing
  between the checks and the record runs Java code: a class load a link waits for is thrown out and the definition
  made again from its start.
- A class made and then refused (an override, a definition) leaves the class list, and its class id and its statics
  object's are released once a collection finds no object with them: a loop of refused definitions keeps nothing.
- **The class library's missing names (way 1 of 7.4).** The bootstrap loader's side of a constraint is decided as it
  joins one: the class it has, else the class it loads from the jars then (defined and linked, never initialised, no
  Java code asked), else "none can ever be loaded" when the jars lack the name or its class cannot link (the jars are
  fixed). A set marked so admits no class from any of its loaders. So a disc's class of a name the library lacks is
  refused when it would cross into the library's code: passed to a library method, returned from one, read or stored
  through a library field, or returned by a disc's override or implementation of a library method, whichever of the
  link and the disc's definition comes first. Names the library defines into the bootstrap loader at run time
  (`bootGeneratedName`) are left undecided until defined. Loading the bootstrap side early is what 5.4 allows (a class
  may be loaded at any time before the action that needs it, its errors thrown at that action); 5.3.4 alone, with
  the bootstrap side never loaded, is satisfied vacuously, and HotSpot over these jars would run such a program. That
  is the one place this rule refuses more than 5.3.4: a disc class standing where the library's code names a class it
  does not have. On HotSpot with a whole JDK the name is the JDK's class, so the same link is a constraint against
  it; here the library has none, and the library's code was verified as if none could exist.
- Size: one entry per name and loader recorded, the names from descriptors of members linked across loaders and the
  loaders defining loaders of linked classes, so bounded by what is loaded; a merge copies at most the loaders of one
  name. The loaders it names are roots, as the loader table's are (classes are never unloaded, so a defining loader
  lives as long as the JVM). BDJ_DISC_A's start-up to its second playlist selection records 184 entries, BDJ_DISC_B's
  163.
- Both interpreters resolve through `resolveField` and `resolveMethod`; the C loop and the frameless path use only
  what those cached, so a constraint is recorded before any call site is quickened, and a class defined after it is
  refused at its definition. Method selection (vtables, the C loop's interface tables) uses methods whose overrides
  were constrained as their classes linked.
- BDJ_DISC_A and BDJ_DISC_B started through `tests/bdj/replay-player.ts` to their second playlist selection, under
  `BDJ_VERIFY=count` and `on`, in both interpreters: **nothing refused**, the same selections as with the switch off
  (ret [1,1]), start-up times within the run-to-run spread (A 7.1 to 8.6 s, B 3.2 to 3.7 s).
- What the "none can ever be loaded" rule refuses beyond 5.3.4, in the reviewer's words: any disc whose loader defines
  a class under a name the trimmed jars lack or cannot link and links to a library member whose descriptor mentions
  it, including passing only null or ignoring the return value, and loaders linked transitively. The owner is
  deciding the policy.
- An over-refusal (the reviewer's P10): a disc class declaring a method of the name and
  descriptor of a package-private method of a library superclass in another package, which it does not override, is
  still constrained against it (the pair comes from `findMethod`, which invokespecial from a subclass would select).
  Sound, and a refusal only for a disc that also has its own class of a name in that descriptor.
- **Open route until the verifier runs in the interpreters:** `handlerFor` (interpreter.ts) decides an exception
  handler's catch type by its name, not by resolving it in the catching class's loader. A class of loader 2 thrown
  into loader 1's code is caught by a handler naming that class, and once loader 1 defines its own class of the name
  the handler's code, verified against loader 1's class, reads the caught object's fields at loader 1's layout (the
  reviewer's probe reads an int from an Object field). Resolving the catch type, which the verifier's integration
  brings, closes it.
- Owed: method handles resolved by `MethodHandleNatives.resolve` (natives/invoke.ts) record no constraint between the
  lookup's types and the member's declaring loader (5.4.3.5); the corpus owes HotSpot's verdict on two-loader cases
  (a parameter, a return, a field, an override, a definition after the link), which its one-loader oracle cannot run.

**The verifier over the library, and its cost** (2026-12-16).

- `npm run bdj-library:verify` (`tools/bdj-library/verify-all.ts`) runs `verifyCode` over every method with code of
  every class file of the library copies, each class's names resolved among its own jar first, then its disc's other
  jars, then the class library (`jarFacts`). A class met again (by hash) is verified again on any disc whose jars
  answer one of the questions its verification asked otherwise (the shape of each class looked up and each
  protected-member answer), so every verdict is the one its own disc's jars give, whatever order the discs come in:
  176 discs give 59,553 contexts for 59,516 class files. It writes `$BDJ_LIBRARY_DIR/verify.md` (counts, reasons,
  class hashes, disc ids) and `verify-refused.tsv` (for each class refused on some disc, a line for each context it
  was judged in, with the first disc that gives it). A method whose verification is answered a class the jars cannot
  give (`jarFacts`'s opaque class) is counted as `missing-class`, apart from the verifier's reasons, with the
  verifier's own verdict kept beside it: at run time the loader decides it. The whole run takes 16 to 17 s in Node.
  Putting the class library before the disc's jars (as a parent-first loader resolves) changes no verdict on any of
  the 679,523 methods counted disc by disc, though one local disc carries 71 class files under names the class
  library holds.
- **The library copies** (176 discs, 59,516 distinct class files, **518,804 distinct methods**): 518,402 accepted;
  **no method refused for any of the verifier's reasons**: `structure`, `wrong-type`, `not-assignable`,
  `uninitialised`, `constructor`, `handler-type`, `protected`, `stack-*`, `return-*` 0; the subroutine rules
  `return-address` 0, `recursive-jsr` 0, `subroutine` 0, `jsr-version` 0; `unsupported` 0. **All 421 distinct methods
  with a `jsr` are accepted.** The most work for one method is 1,348,872, 12.4 times under `WORK_BUDGET`; no method
  comes within ten times of it, and none is refused for the work or the frame budget.
- **Missing classes**: 402 methods of 207 classes on 68 discs. 214 methods (59 classes, 21 discs) are of a class
  whose superclass chain or interfaces the jars cannot give, so the class never links and the methods never run; 187
  (148 classes, 66 discs) need a class that neither the disc's jars nor the class library hold, and 1 a class the
  library holds and cannot link. The verifier itself accepts all 402 with the missing classes taken as having no
  instances: none hides a refusal of its own. 17 of them, all in one class, are accepted on another disc whose
  jars hold the class it needs (counted by context since the first build of the tool, which verified a class once
  on the first disc that had it and so made these counts depend on the discs' order; the distinct counts above did
  not move). Of the names missing, 14 are in the platform's packages (classes the trimmed library leaves out) and 6
  elsewhere (counted by a probe that printed counts only).
- **HotSpot on every class with a refused method** (`tools/bdj-classlib/oracle.sh discs`: each class linked under
  `-Xverify:all` in a loader over its disc's jars in the tool's order, its own first, with the JDK and libbluray's
  jars below, once for each context it was judged in; the copies mounted read-only; hashes and verdicts printed,
  nothing else; a control class must come back `VerifyError` through the same path, and a HotSpot run that fails
  twice or a class left without a verdict fails the run): 208 lines, 193 accepted where ours counts a missing class,
  14 `NoClassDefFoundError`, and the one context where ours accepts the class of the 17 methods above, accepted; the
  same on two runs. Every class HotSpot accepts
  needs only platform classes the full JDK holds and our jars do not (144 of the 148 that need an absent class, 47 of
  59 whose own superclass chain is missing there, and 2 whose missing link is an interface or deeper); every class
  that needs a missing class outside the platform's packages is refused by HotSpot as well. **No verifier bug found**:
  nothing to fix in `flow.ts`, no corpus case added.
- The local discs, every jar under `BDMV` (BACKUP included), through `verifyDisc` from a probe that printed counts
  only: BDJ_DISC_A 5,285 methods, 25 `missing-class` (20 of a class that cannot link), no other refusal, 8 `jsr`
  methods accepted; BDJ_DISC_B 7,973 methods, 6 `missing-class`, 13 `jsr` methods accepted (its BACKUP jar is not
  its `JAR` jar: 6,996 methods, 5 `missing-class`, 8 `jsr` in `BDMV/JAR` alone). The verifier's own verdict is an
  accept for all 31.
- **Timed** (`ENGINE=c PROFILE=verify sh tools/bdj-bench/native-host/run.sh disc <alias>`: the Mac host, JavaScriptCore
  with the JIT off, the C loop; the methods that had run by Java's first `selectPlaylist`, verified once each after the
  run with facts answered from the classes their loaders hold, a class not yet loaded read from its file and that
  reading timed apart; five runs of each disc alternating, medians, spread between runs at most 2% (15% for the
  3.7 ms of reading)). Names already loaded are answered with the class the disc's loader has (what it resolved,
  whatever its delegation); a name not yet loaded is read from the boot jars before the disc's (parent-first). On
  both discs no name read so is held by both, and the disc's loader holds no class of its own under a name the
  bootstrap loader also has, so a child-first loader would change no verdict:

  | | BDJ_DISC_A | BDJ_DISC_B |
  |---|---|---|
  | Java start-up to the first `selectPlaylist` | 2,493 ms | 1,891 ms |
  | Disc and generated methods run / bytes | 979 / 102,362 | 854 / 99,556 |
  | Verifier over them (`disc.ms`) | 70.4 ms (0.69 µs a byte) | 59.5 ms (0.60 µs a byte) |
  | Structural check over the same (`structuralDiscMs`, paid today) | 25.0 ms | 22.5 ms |
  | Class library methods run / bytes | 7,019 / 450,476 | 6,602 / 418,816 |
  | Verifier over them (`boot.ms`; not to be paid once the boot jars' classes are trusted) | 357.6 ms (0.79 µs a byte) | 324.6 ms (0.78 µs a byte) |
  | Structural check over them (`structuralBootMs`: the projected saving, C loop only) | 117.6 ms (0.26 µs a byte) | 104.7 ms (0.25 µs a byte) |
  | `disc.ms` less the saving | −47.3 ms | −45.4 ms |
  | Class files read for names not yet loaded (excluded above) | 28, 3.7 ms | 38, 5.4 ms |
  | Budget, 2% of start-up | 48 ms | 37 ms |

  The verifier costs 2.6 to 3.1 times the structural check a byte (2.8 and 2.6 on the disc code, 3.0 and 3.1 on the
  class library's), not the 5 to 10 times estimated (section 4). **The C port's entry condition is not met** on
  either disc: the verifier's time over the disc code less the saving is below zero. That rests on a saving that is
  projected, not built: `codeFor` still runs the structural check on every method the C loop writes, the boot
  jars' included, until the trust flag the verifier's entry into the interpreters adds lets it skip them; and the
  saving exists only on the C loop. **On the TypeScript interpreter**, which runs no structural check and which
  every browser runs today (`bdj-worker-entry.ts` gives no `nativeModule`; the C loop's stage-2 plan turns it on in
  browsers in its last task, not done here), the verifier is all added cost: 70.4 against 48 ms and 59.5 against
  37 ms, over the budget on both discs on this host (with a browser's JIT, section 7.9's budget is "no slower than
  the spread", not measured here). On the C loop, with the saving built, the budget left must also hold the
  checked return path (estimated 30 to 80 ms, 7.1a) and the reading above: BDJ_DISC_A then keeps 11.6 to 61.6 ms,
  BDJ_DISC_B between 3.0 ms over and 47.0 ms in hand. Handing `verifyCode` the structural check's answer would
  take off the 25 and 22.5 ms run twice. The methods are the ones `PROFILE=link`
  counted in section 4 (7,998 and 7,456, class library and disc together); its 177 and 158 ms for the structural
  check include its wrapper's cost, where these (142.6 and 127.2 ms together) are timed in one loop.
- **Refused among what a start-up runs**: on each disc one method, `uninitialised` at an `invokespecial`: a
  serialization constructor accessor that the class library's reflection made at run time
  (`sun/reflect/SerializationConstructorAccessorImpl`'s subclass, `newInstance`), whose code calls a superclass's
  constructor (`java/lang/Object.<init>`) on an object it made of another class. No verifier following 4.10 accepts
  that; the class library generates it on purpose. Every disc method a start-up runs is accepted (964 and 839), and
  the 14 methods of anonymous classes on each; none needs a missing class. The stop rule (a method a local disc's
  start-up runs refused) is met by that generated class, not by disc code: the owner decides whether classes the
  class library's generator makes (`JClass.reflectionAccessor`) are trusted as the class library is.
- The sandbox answer is section 11's (measured on 2026-12-16 with the probe Xlet), unchanged by this work.

**Every method verified before its first run** (2026-12-16).

- `verify/verified.ts` sits at every way into a method's bytecode (7.1a (a), as built). The JVM's default is now
  `count`: every method of a class not from the boot jars is verified at its first call, a refusal is counted and
  the method runs as before; only `on` throws. The class library's code is trusted (`fromBootJars`), as are the
  accessors its reflection generates for itself (`reflectionAccessor`, set only where the library's own
  `DelegatingClassLoader` is given a class through Unsafe); a disc class named like one, or extending
  `SerializationConstructorAccessorImpl`, is verified like any other (tested).
- The verifier is given the structural check's answer, made once per method and kept across a load the verification
  waits for. The structural check now counts its work in the verifier's unit (bytes of code, exception table
  entries, and each distinct descriptor's characters once: later namings find the same string in its cache), and the
  two share `WORK_BUDGET`. Nothing writes a method's code (`JMethod.code` is read-only, hooks applied at
  construction) between the check and the verification.
- The structural check refuses an exception handler whose entry is pc 0 as a format error. HotSpot 8 answers
  `ClassFormatError` for one whether its range is reached or not (four corpus cases, majors 45 to 49; with the entry
  past pc 0 the same shapes are accepted). Refusals HotSpot reports as `ClassFormatError` (code length, arguments past
  `max_locals`, an empty handler range, a handler entry off an instruction or at pc 0) are thrown as that error under
  `on`. The disc library run (`bdj-library:verify`) is unchanged by it: 518,804 methods, no refusal but the 402
  `missing-class`.
- The loader refuses a class whose name or superclass name is an array type when it is defined (`ClassFormatError`,
  every mode): the three corpus cases that ended in a fatal error or a disagreement now agree with HotSpot.
- **The corpus, live**: every one of the 496 cases loaded in a class loader of a JVM with `verify: 'on'` and its
  method called, in the TypeScript interpreter and on the C loop: the class of the error thrown (or none) is
  HotSpot's for all, with the three cases HotSpot answers with a plain `LinkageError` judged as the static comparison
  judges them (two accepted, the `jsr` at the code's end refused).
- An interface-typed slot may hold any object, an `int[]` included: the verifier proves only "a reference" for it, so
  the invokeinterface receiver search, the same search for an invokevirtual, getfield or putfield whose named class
  is an interface, and checkcast, instanceof and aastore's store check all stay tests at run time.
- **Timed on the Mac host** (`ENGINE=c sh tools/bdj-bench/native-host/run.sh disc <alias>`, JavaScriptCore with the
  JIT off, the C loop; `startup.javaMs`, Java's time to the first `selectPlaylist`; three runs alternating, medians,
  range in brackets). The commit before has the default `off`, and its own `count` brings the loader's checks of the
  earlier work (access, constraints, hashes), so it was measured both ways:

  | | BDJ_DISC_A | BDJ_DISC_B |
  |---|---|---|
  | Commit before, `off` (its default) | 2,600 ms (2,546–2,664) | 1,972 ms (1,961–2,002) |
  | Commit before, `count` | 3,019 ms (2,999–3,063) | 2,404 ms (2,399–2,413) |
  | This commit (`count`, its default) | 2,986 ms (2,947–3,014) | 2,364 ms (2,360–2,383) |
  | Net of this work (this commit less the commit before under `count`) | −33 ms | −40 ms |
  | `verified` (`PROFILE=link`): disc methods verified / bytes / ms | 1,165 / 193,896 / 101.4 ms | 1,064 / 250,547 / 101.7 ms |
  | `verified` for boot-jar methods: verified / answered at once | 0 / 7,022 | 0 / 6,626 |
  | `checkMethodCode` calls (`PROFILE=link`; 7,998 and 7,456 before, 177 and 158 ms) | 1 | 1 |
  | Budget, 2% of start-up | 48 ms | 37 ms |

  Judged net, this work is under budget on both discs: the verifier's 101 ms is outweighed by the structural check
  no longer run on the class library. A further 3.7 and 5.4 ms of class files read earlier is inside these figures.
  Moving the default from `off` to `count` costs 419 and 432 ms on these discs, which is the cost of the earlier
  work's loader checks under `count`, not of the verifier, and is not within the 2% figure.
- **The TypeScript interpreter** (`npx tsx tests/bdj/bench-startup.ts <disc> 3`, Node with its JIT, `javaMs`, three
  rounds alternating): BDJ_DISC_A cold 1,202 ms against 1,128 under `count` and 1,095 under `off` before; warm 854
  against 820 and 763. The interpreter runs no structural check, so the verifier is added cost there (74 ms cold), as
  section 7.9 and the stage-1 figures said. `disc-bdj` is within the spread (cold 236 against 236 and 219).
  `sh tools/bdj-bench/run-jsc.sh` (JavaScriptCore, JIT off, the conformance programs): cold 665 ms against 663 under
  `count` and 419 under `off`; warm 1,348 against 1,345 and 1,340: no slower than `count` beyond the spread.

**What the verifier cannot see** (2026-12-16).

- Built as 7.1a (b) and 7.7 record: the checked return path, the class test of every `Invoke`'s arguments, the hook
  locals' test, stress mode's test of every reference TypeScript stores, the caller tests of `Unsafe` and the
  method-handle internals, `MethodHandleNatives.resolve`'s refusal of `Unsafe` members, `Unsafe`'s test of a stored
  reference's class, the C loop's `CLASS_IS_LIBRARY` gate and its check of the values area, method handle constants
  and bootstrap `Class` arguments resolved with access checks and loading constraints, and the class test the
  audit added to `sun/reflect/ConstantPool`'s natives. The hash of a class file defined at run time is taken in C when
  the module is present (`bdj_fnv64`, equal to `fnv64Hex` over random buffers and every length from 0 to 40, tested),
  on the bytes as defined; without the module TypeScript hashes as before.
- **Timed on the Mac host** (`ENGINE=c sh tools/bdj-bench/native-host/run.sh disc <alias>`, `startup.javaMs`, three
  runs alternating with the commit before, medians, range in brackets; a video call was running on the host
  throughout, so the spreads are wider than before):

  | | BDJ_DISC_A | BDJ_DISC_B |
  |---|---|---|
  | Commit before, `count` | 2,669 ms (2,614–2,695) | 2,019 ms (2,011–2,108) |
  | This commit, `count` | 2,716 ms (2,670–2,729) | 2,019 ms (1,981–2,025) |
  | Net of this work | +48 ms | −1 ms |
  | This commit, `off` | 2,444 ms (2,423–2,593) | 1,830 ms (1,813–1,848) |
  | `count` over `off`, this commit | +273 ms | +189 ms |
  | Return-path tests by the first `selectPlaylist` (`PROFILE=boundary`) | 33,633 | 26,854 |
  | `Invoke` argument tests by then | 5,968 | 4,729 |
  | Class files hashed in C by then: files, bytes, ms | 283, 868,656, 1.4 ms | 315, 1,044,362, 1.0 ms |
  | The same bytes hashed by `fnv64Hex` (best of three) | 45 ms | 51 ms |
  | Saving of the C hash | 44 ms | 50 ms |
  | Budget, 2% of start-up | 48 ms | 37 ms |

  **BDJ_DISC_A's net is +48 ms, above 40 ms**, though inside the spread of either commit's three runs. With the C
  hash's 44 ms saving taken out, the tests themselves come to about 90 ms on BDJ_DISC_A and 50 ms on BDJ_DISC_B,
  by difference of noisy medians: on 39,601 and 31,583 tests that would be 1.3 to 2.3 µs a test, well above the
  0.1 to 0.3 µs estimated (7.1a), so most of it is likely the spread rather than the tests. Where a test's time goes:
  a method's declared classes are made once (`boundaryOf`); after that a return test is one comparison of class ids
  for a final class, else a walk of superclasses, and an argument test the same per reference argument. Not timed
  apart: a switch that turns the tests off for a measurement was not added.
- Found and fixed while building: a test that loads a class can collect when that class's tables find no room in
  the C loop's block, while the values under test are held by nothing (the media-time tests on the C loop under
  stress freed a listener so). No boundary test loads or makes a class now.
- **Timed again after the review's fixes** (a lambda form's calls marked the library's, `Unsafe` members tested where a
  handle's member is made, the C loop's check of the values table), on a quiet host, the same way (three runs
  alternating, medians, range in brackets):

  | | BDJ_DISC_A | BDJ_DISC_B |
  |---|---|---|
  | Commit before the verifier's boundary, `count` | 2,621 ms (2,620–2,668) | 2,001 ms (1,990–2,008) |
  | With the fixes, `count` | 2,693 ms (2,667–2,706) | 2,017 ms (1,996–2,021) |
  | Net of this work | +72 ms | +16 ms |
  | With the fixes, `off` | 2,489 ms (2,479–2,490) | 1,811 ms (1,805–1,832) |
  | `count` over `off` | +204 ms | +206 ms |

  **BDJ_DISC_A's net, +72 ms, is above its 48 ms budget** and outside both commits' ranges here, so it is not the
  spread alone; BDJ_DISC_B's +16 ms is within its 37 ms. The fixes add no work on the paths these runs take besides
  one flag passed with each native call an `Invoke` makes and a few loads at each entry to the C loop; where the
  rest of BDJ_DISC_A's time goes was not measured apart.
- Under `on`, the six tests that fail at the commit before still fail, and no other does.

**Reproductions and fuzz properties** (2026-12-17).

- `tests/bdj/verify-reproductions.test.ts`: nineteen faults, each the method of a class from a disc-like class loader
  (the class library's side, a class with an invariant its constructor sets and a native reading it, as test
  stand-ins), run under `off` and `on` in the TypeScript interpreter and on the C loop. Under `on` every one ends in
  VerifyError with the offending method's first-instruction counter at 0 and the native never called, each counted
  under its own reason. Under `off` they show what such code does with no verifier:

  | Fault | `off` | `on` reason |
  |---|---|---|
  | An int passed to a native as a reference | the native is handed a live String (the int happened to be its address) | `wrong-type` |
  | The same stored by putfield, putstatic | the same, read back from the field | `wrong-type` |
  | The same stored by aastore | ArrayStoreException (the run-time store check) | `wrong-type` |
  | A long stored through an int over a thread record | TypeScript: the long lands in the Thread's slot; under stress the heap check ends the JVM; C loop: the return value is read from the moved values area and lost | `wrong-type` |
  | A parameter of static type Object (a live String) as getfield's receiver | the char[] reference read as the int | `not-assignable` |
  | The same as a final method's receiver | `String.length()` runs from the same vtable slot | `not-assignable` |
  | A parameter of static type Object (a live int[]) as aaload's array | the native is handed the String whose address the element holds | `not-assignable` |
  | A parameter of static type Object (a live String) thrown by athrow | the String is thrown | `not-assignable` |
  | A parameter of static type z/Other, a sibling of Box, handed to the native | the native is handed the Other and reads its second field as Box's invariant | `not-assignable` |
  | The same stored by putfield, putstatic | the same, read back from the field | `not-assignable` |
  | The same returned by areturn from a method that returns a Box | the same, in the caller | `return-type` |
  | The same as getfield's receiver | Other's first field read as Box's | `not-assignable` |
  | The same as a final method of Box's receiver | TypeScript: a JS error out of the interpreter, counter 1; C loop: VerifyError from its receiver check, counter 1 | `not-assignable` |
  | ret through an int | VerifyError from the run-time ret check, counter 1, in both interpreters | `return-address` |
  | An object before its constructor | the native is handed a Box whose invariant is unset | `uninitialised` |
  | A constructor with no super() | the same, the subclass's constructor having run | `constructor` |
  | ireturn from a method returning a Box | TypeScript: the native is handed a String; C loop: VerifyError from its return check, counter 1 | `return-kind` |

  The `off` halves were run at the commit before the verifier's first task (the test's stand-ins defined through
  that commit's `define` into the boot loader, as `defineLibraryClass` now does): every case but one ends there as
  it does now, in both interpreters. The one is `ret` through an int in the TypeScript interpreter, a JS error
  (`Invalid array length`) there and VerifyError now: the `ret` change recorded above. The handler search's
  by-name match, the other, changes nothing under `off`.
- `tests/bdj/verify-fuzz.test.ts`, with the generator in `tests/helpers/verified-methods.ts`: 10,000 seeded methods by default (20,000 through
  `BDJ_VERIFY_FUZZ_METHODS`)
  over a world of stand-in classes (two classes, a subclass, a sibling, an interface and an exception; reference and
  int arrays; instance and static fields of each kind; every invoke kind; natives that read through the reference
  they are handed; handlers; bounded loops; switches; `jsr`/`ret` in version 49 classes; wide forms; longs and
  doubles; returns of every kind). Seven in ten are well typed, built to use what a weak verifier would get wrong:
  a local stored different classes on two arms and used at their merge, an uninitialised object alive across a
  branch, a local stored another type in a loop's body and under a handler. Two in ten are near misses, ill typed
  by exactly one rule, the seventeen kinds taken in turn (`NEAR_MISSES`, each with the reasons that name its rule):
  the merge used as one arm's class, a handler reading a local stored another kind inside its range, an
  uninitialised object used across a branch or handed to a native, two `new`s met in one stack slot, a
  constructor of another class called on a `new` object, a back edge
  bringing another class to a loop's head, `areturn`, `putfield`, `putstatic`, `invokestatic` and `invokevirtual`
  arguments, a receiver and a native's argument of a sibling class, `aastore` into an `int[]`, the interface used as
  a class, a long read from its second half. One in ten has instructions chosen with no regard to type (one step in
  eight), and a second run of 12,000 more of those (one step in three) looks for accepted methods that hold one.
- Figures (seed 385472) at 10,000: 7,137 accepted (71.4%): every one of the 7,000 well-typed methods, 137 of the
  1,000 wild ones (27 holding a wild step), none of the 2,000 near misses (each kind 101 to 133, all refused for
  their rule). At 20,000, before the seventeenth kind: 14,311 accepted (71.6%), the near misses 219 to 281 a kind. Each refused method ended in VerifyError with no native called. Every accepted method ran twice in
  both interpreters. The first run checks that no reference reachable from the arguments, the world's statics or
  the value returned is anything but null or a live object of its declared class (an interface's slot: any live
  object of a class), and that every native was handed only such references. The second run hashes every object of
  the heap with a class (and every class's statics) not reachable from the arguments, before the call and after it,
  after a collection, holding them across it: 18.5 million compared at 10,000, none changed; and each slot of the 34,613
  objects the calls made holds null or a live object of its declared class. The wild-heavy run: 621 accepted of
  12,000, 233 holding a wild step. Times at 10,000: TypeScript 24 s and 2.6 s, C loop 43 s and 3.8 s;
  under `BDJ_GC_STRESS=1` 27 s and 2.8 s, 54 s and 4.7 s (at 20,000 the main run takes 57 s and 119 s). Asserted: every well-typed method accepted, every near miss
  refused (at least 100 of each kind), at least 50 accepted methods with each feature, more than a hundred objects
  compared per method, at least 100 accepted wild-heavy methods holding a wild step. Internal tables (objects with
  no class) are not hashed: they are the JVM's own, changed by any call.
- Each check was shown to catch what it is for: with the verifier weakened in one place at a time (the merge of two
  classes taken as the first; two uninitialised objects merged as the first; no class check on `putfield`'s value,
  on `areturn`'s, or on any typed pop; a handler that misses the stores after its first merge), the fuzz goes red
  under each, and the unit, corpus and reproduction tests under the ones they cover.
- With the verifier off, the same check over wild methods finds forged references at natives and in slots, and JS
  errors out of the interpreter, until the heap itself is broken (about 60 methods in): it does see what it is
  there to see.
- Byte flips: 2,000 seeded flips of one byte in the classes of `tests/bdj/conformance.jar`, half of them inside a
  method's code. 1,526 classes parsed, 471 ended in ClassFormatError and 3 in UnsupportedClassVersionError; verifyCode
  gave a verdict for each of the 3,981 methods of the parsed classes (2,859 accepted, 1,122 refused), the slowest in
  4 ms. In each interpreter, each parsed class defined by a class loader of its own ended in a class (958),
  NoClassDefFoundError (554) or ClassFormatError (14); a static method of each class that defined was called with
  default arguments, in 200 ms at most: 85 returned, 407 threw, 466 classes had none; never a JS error.
- Every committed fixture disc the BD-J replays open (`disc-bdj`, `disc-bdj-mixed`, `disc-bdj-menu`, `disc-bdj-store` and
  `disc-bdj-background`) has `verifyStats().refused` 0 and at least one method verified, under the default `count` and
  under `on` (`expectNothingRefused` in `tests/bdj/replay-player.ts`).
- The six tests that failed under `on` are settled: the virtual-call test's cross-class `invokespecial` on null
  becomes the class's own private method, with twins that state `off` (NullPointerException) and `on`
  (IllegalAccessError); the two `Unsafe` tests whose methods read `Unsafe`'s private field state `off`, with a twin
  under `on` (IllegalAccessError); the class and method records test, whose method no verifier passes on purpose,
  states `off`; the halt test's class is a `java/lang` stand-in, as the class library's own path to halt is.
- Loading constraints recorded for a method handle constant, a field handle constant and a bootstrap method's
  static argument are tested (`constraints.test.ts`) against JVMS 5.3.4: the corpus cannot express them, its cases
  running in one loader. (A resolution failure in an `invokedynamic` bootstrap's arguments, met on the way, is in
  `docs/known-issues.md`.)

**The library check in counting mode** (2026-12-17).

- `npm run bdj-library:check -- --verify count|on [--native]` runs our side's JVMs in that mode, each a variant with
  its own runs, stamps, results and summary beside the plain run's; each run record keeps the methods verified and
  every refusal by class hash, kind and reason code (`Jvm.verifyStats().all`), and the summary opens with a
  verifier section of disc ids, hashes, reason codes and counts only (a test feeds it made-up class, member, jar and
  disc names and requires each absent).
- `--ours-only --force --verify count`, then the same with `--native`, over the 176 BD-J discs of the library
  copies (the Mac host, Node, 6 jobs; 24 minutes each): **no refusal of any kind on any disc, in either
  interpreter**: no `verify` reason (`missing-class` included: no start-up reached a method whose verification
  needs a class neither the disc nor the class library holds), no `access` (`unsafe-caller`, `unsafe-member`,
  `handle-internals-caller` and the rest), no `class-change`, `loading-constraint` or `final`. Methods verified:
  184,929 in the TypeScript interpreter, 182,238 on the C loop (16 discs differ, by timing: how far each run got
  within its waits). Every disc's verdict equals the run before the verifier (works 56, unconfirmed 14,
  libbluray-fails-too 18, stall 45, diverges 43) in both, and every run ended as it did in the other interpreter.
- So nothing reached the oracle: no refused class to judge under HotSpot, and no verifier fix.
- Each record now states the mode and interpreter its JVMs report (`Jvm.verify`, `Jvm.onLoop`), and every refusal's
  reason is typed by the closed set `RefusalReason` (`jvm/refusal.ts`). Rerun: `count` 176 records on the TypeScript
  interpreter, 184,898 methods verified; `count-native` 176 on the C loop, 182,225; no refusal, no verdict or ending
  changed. A preview with `--verify on` (the default unchanged): 176 discs in each interpreter (184,925 and 182,249
  methods verified), no refusal, every verdict and every run's ending the same as under `count`.

**Switched on** (2026-12-17).

- `JvmOptions.verify` defaults to `on` (`BDJ_VERIFY` still chooses in tests and tools): a refusal throws the error
  Java names and the player shows the `bdj-verify` notice. The items owed before this are settled: `invokevirtual` of
  a static method is IncompatibleClassChangeError under `on` on the C loop too; the tests that ran code Java forbids
  state their mode or were rewritten (above); method handle constants and a bootstrap method's arguments resolve
  with access checks (*What the verifier cannot see*).
- One more test assumed `count`: `tools/bdj-library/gaps.test.ts` defined its stand-in for platform code into the
  boot loader with `define`, and that class's `Unsafe.defineClass` call is a refusal (`unsafe-caller`) once it
  throws. The stand-in is now defined through `Loader.defineLibraryClass`, as other tests' stand-ins for the class
  library are. Nothing else in the BD-J suites changed: 2,195 passed and 9 skipped, in the TypeScript interpreter
  and with `BDJ_NATIVE=1`.
- The library check under the new default, `--ours-only --force --verify on` and the same with `--native`, over the
  176 BD-J discs of the library copies (the Mac host, Node, 6 jobs; 24 minutes each): every record states mode `on`
  and its interpreter (176 TypeScript, 176 C loop); **no refusal of any kind on any disc**; methods verified 184,769
  and 182,211. **Every disc's verdict and every run's ending equal the counting runs'** in each interpreter (works
  56, unconfirmed 14, libbluray-fails-too 18, stall 45, diverges 43; no `missing-class`), so no disc was accepted as
  an exception. A first `--native` run, made while another program held the host's cores (load average above 50),
  changed 8 verdicts in both directions (works to stall, stall to diverges) with no refusal and 1,168 fewer methods
  verified: runs that ended at a 60 s wait instead of finishing. It was run again in full on a quiet host (load
  average at most 14, the check's own jobs), with the result above.
- **Timed on the Mac host** (`BDJ_VERIFY=off|on ENGINE=c sh tools/bdj-bench/native-host/run.sh disc <alias>`,
  JavaScriptCore with the JIT off, the C loop; `startup.javaMs`, Java's time to the first `selectPlaylist`; three
  rounds alternating `off` and `on`, medians, range in brackets). The host was quiet for the first two rounds (load
  average 2 to 5) and busier in the third (7 to 12), which widens the ranges:

  | | BDJ_DISC_A | BDJ_DISC_B |
  |---|---|---|
  | `off` | 2,500 ms (2,418–2,689) | 1,843 ms (1,816–1,878) |
  | `on` (the default) | 2,715 ms (2,600–2,847) | 2,030 ms (2,027–2,042) |
  | `on` over `off` | +216 ms | +188 ms |
  | Budget, 2% of start-up | 48 ms | 37 ms |

  An earlier measurement at the commit before, on a quiet host, had `off` 2,352 and `on` 2,496 ms on BDJ_DISC_A
  (+144) and 1,767 and 1,943 ms on BDJ_DISC_B (+176), with `count` at 2,516 and 1,944 ms: `on` costs what `count`
  does. **The start-up budget of 7.9 is exceeded on both discs**, by three to five times. The owner set the budget
  aside on 2026-12-16: the higher cost is accepted for now and measured again after the Apple TV app's call work,
  with a C port of the verifier (stage 6) or a cache of verdicts on the device as the ways to bring it down.
