# A typed bytecode verifier for BD-J — Design Spec

Status: draft for the owner's approval.

It follows `2026-12-14-bdj-native-interpreter-design.md` (the block and the C loop) and
`2026-12-15-bdj-natives-in-c-design.md` (whose section 4.3a says what containment rests on until this lands). The
owner decided on 2026-12-15 that this stage lands before the branch merges to main.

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
   is counted before anything is switched on, and the owner sees it.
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

**Not measured, estimated.** A typed data-flow in TypeScript carries a type for every local and stack slot through
every instruction, with merges and assignability tests. Estimated at 5 to 10 times the structural check per byte, so
1.6 to 3.2 µs: 160 to 320 ms for the 100 KB of disc code a start-up runs, 0.7 to 1.4 s for the class library's
share, on the Mac host with no JIT. In C, estimated at 3 to 10 ms for the disc code. An Apple TV is taken as three
times slower than the Mac host, as in the earlier designs; nothing here was measured on one.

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

**Recommendation: B only, for every class-file version.** Inference is needed whatever else is built, and it is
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
bytes, never `loader === null`: a class defined by any other route (`ClassLoader.defineClass`, `Unsafe.defineClass`
with any loader, `defineAnonymousClass`, proxies, reflection's generated accessors, lambda forms) is verified like a
disc's.

**Recommendation: B.**

### 6.3 When

**A. At link, the whole class** (what the specification says: verified before initialised). A class with one bad
method never runs at all, as on HotSpot. It verifies methods that never run: 2.6 to 3.3 times the bytes measured.

**B. At a method's first execution** (lazy, per method). Both interpreters already have the place: the C loop's
`codeFor`, and the TypeScript interpreter where it makes a method's quick code. It verifies only what runs. A method
is still never entered unverified, so the safety claim is the same. It differs from the specification in what a
program can see: `VerifyError` comes from the first call of the bad method, not from the class's first use, and a
class whose bad method is never called works. That is more lenient than HotSpot, never less safe. The class-level
rules (a final class subclassed, a final method overridden) are cheap and stay at link.

**C. Ahead of time with a cache** keyed by the hash of the class bytes, kept in the store under
`packages/bdj/src/store`. A verdict depends on more than the class's own bytes: on every class it names and their
superclasses, as the disc's loader resolved them. So a cached verdict must record those assumptions and each must be
checked again when it is used, and the hash must be collision-resistant and computed before the verdict is trusted.
It helps only the second start of a disc. Not in this stage; the design leaves room for it (the verifier is a pure
function of the method and the facts it asked for, section 7.1).

**Recommendation: B.** A, with the measured cost, is the alternative if the owner wants HotSpot's exact behaviour.

### 6.4 Where it runs

**A. TypeScript.** It is needed in any case: browsers run without the C module. With a JIT its cost is small (the
structural check takes 50 ms cold in Node for a whole start-up). Without one it is the estimate of section 4.

**B. C, in `bdj.wasm` and the native build.** Fast everywhere. But it is a second implementation; a verifier takes
untrusted bytes, so a memory fault in it is itself the kind of hole it exists to close (contained in WebAssembly, and
natively only as far as it keeps the loop's base-plus-offset discipline); and it cannot load a class, so it must
return to TypeScript with the name it needs and be run again.

**Recommendation: A first, B only if the budget is missed.** The TypeScript verifier is the reference. It is measured
on the Mac host with no JIT at the end of stage 3. If it is over the budget of section 7.9, the C port follows as
its own stage, proven by giving the same verdict and the same reason as the TypeScript one on every method of every
corpus (518,804 distinct disc methods and the class library) and on the broken-class corpus, and fuzzed under the
sanitizers `native-check` already uses. The owner may prefer to commit to the C port now (section 12).

## 7. Design

### 7.1 The shape

`packages/bdj/src/jvm/verify/` holds the verifier: original code, no knowledge of the block. Its entry takes a
method (code, limits, exception table, descriptor, flags, constant pool, its class) and a small interface of facts
about classes, and answers one of: accepted, with what `codeFor` needs (the ret targets); rejected, with a reason;
or "this class must be loaded first", by name. It never throws for bad input and never loads anything itself.

`code-check.ts`'s first two passes (instructions, targets) run first and unchanged. Its third pass, operand stack
depths, is replaced by the typed data-flow, which computes the depths as it goes.

Both interpreters call it at a method's first execution, through one function: from `codeFor` for the C loop and
from the making of quick code for the TypeScript interpreter, before a method is classified as one run without a
frame. The verdict is kept on the method. A "must be loaded" answer becomes the loader's pending load, as an
unresolved constant does today, and the method is verified again from its start once the class is there (a disc
method that runs is about 120 bytes on average).

### 7.2 Types and the data-flow

The types are the specification's: int, float, long and double with their second halves, null, a reference to a
loaded class or array class, an uninitialised object by the pc of its `new`, the uninitialised `this` of a
constructor, a return address by the subroutine it belongs to, and an unusable value. One 32-bit word a slot. States
are kept at branch targets and handler entries and recomputed between them.

Each instruction's rule is chapter 6's: what it requires of the operands and what it leaves. A method starts with
its descriptor's types in its locals. Two states merge slot by slot: equal types stay, two references become their
nearest common superclass (section 7.4), anything else becomes unusable, and stacks of different depths are a
rejection. A handler's entry takes the locals of every instruction its range covers and one stack slot of its catch
type, which must be a `Throwable`. Only reachable code is typed, as inference has always done; unreachable code has
passed the first two passes and never runs.

What it enforces, against section 3: values used as their type only (gaps 1, 2, 9); depths and locals (3, now in
both interpreters); initialisation (4); the return instruction and the returned value's type (5); the protected rule
of 4.10.1.8, which needs the receiver's type (part of 6); a `ret` only through a return address (7).

### 7.3 Subroutines

A third of the discs measured have `jsr`, so it is implemented, by the specification's own scheme (4.10.2.5): each
instruction knows which subroutines it is inside, each subroutine which locals it has touched, and a `ret` gives its
caller back the caller's own types for the locals the subroutine left alone. Inlining each subroutine at its call
sites before verifying was considered and not chosen: it must refuse shapes that old compilers produced (the
subroutines measured with no `ret`, or several), and what is verified would no longer be the code that runs.

This is the part most likely to refuse code HotSpot accepts. Stage 1 runs it over the 421 distinct methods and
reports how many pass, and the broken-class corpus compares its edge cases with HotSpot one by one. The C loop keeps
its ret targets test, and the TypeScript interpreter gains it.

### 7.4 Assignability, class loading and interfaces

Whether a value of class S may be used as class T follows 4.10.1.2: yes without loading anything when the names are
equal or T is `Object`; otherwise T is loaded, and if it is an interface the answer is yes; otherwise S is loaded
and its superclasses are walked. Arrays compare by component. A merge of two different classes loads both.

So verification loads classes that execution might load later or never, as HotSpot's does. Two consequences are
accepted and measured in stage 1: a disc's class loader sees those requests earlier, and a method that names a class
the disc does not have is refused when first called, even if the path that names it would never run.

Interfaces are `Object` to the verifier, as the specification has it, since inference cannot name the interfaces a
merged value implements. So an interface-typed slot may hold any object, and the guarantee of goal 1 is for class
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
  method selected, `AbstractMethodError`;
- monitor state: structured locking is not verified (the specification makes it optional), so `monitorexit` by a
  thread that does not own the monitor, and a method that returns holding one, are run-time matters;
- stack depth in frames, and memory.

Because interface types are `Object`, three more hold, and stage 4 audits them: a native, intrinsic or loop hook
whose parameter's declared type is an interface or `Object` tests the object's class before reading through it (the
driver's and `guardedHook`'s tests stay for those); the C loop's interface call selects nothing for a receiver that
does not implement the interface (it does today); and a default method never reads a field of `this` except through
the checks above (it cannot: an interface has no instance fields).

What a bytecode verifier does not see is closed beside it (gap 10): `Unsafe`'s natives and the method-handle
internals refuse a direct caller whose class did not come from the boot jars; `Unsafe.putObject` and
`compareAndSwapObject` test the value against the field's or the array's type; reflection keeps its argument and
receiver tests.

**Which of today's defensive checks can go: none in this stage.** They cost little (the whole C loop is about
6% of a disc's Java start-up time, 150 of 2,523 ms and 110 of 1,926 ms, and the checks are a part of that) and they
are what stands behind a verifier bug. The C loop also gains one: it validates the thread
record's values offset and limit at entry (gap 8), which is two comparisons a run. Candidates for a later,
separately measured stage are the driver's test of every reference argument at each exit, which is where the cost
is, and the hooks' guards.

### 7.8 A rejection

A method the verifier refuses throws `java.lang.VerifyError` in the calling thread, from the invoke that would have
entered it, with the reason as its message, each time it is called. This is the path a rejected structural check
takes today. A class-level rejection is thrown at link.

The player shows what it shows today. A title whose start dies of it falls back to the title picker as any failed
BD-J boot does (`VerifyError` is already error code `verify`). An application that catches it carries on. New: the
runtime counts rejections and keeps the first reason (a count on the `Jvm`, and telemetry
`bdj.verifyRejected`), so a disc that misbehaves because of the verifier can be told from one that misbehaves for
another reason. No new notice is proposed (section 12).

Until the owner switches it on, the verifier runs in a counting mode: it reaches its verdict, counts and logs a
rejection by the class's hash, and lets the method run as today. The library check
(`npm run bdj-library:check`, about 80 minutes) is run in that mode, in both interpreter modes, and its count is what
the owner decides on.

### 7.9 Start-up budget and how it is measured

Budget: on the Mac host with the JIT off and the C loop, Java time to the first playlist call rises by no more than
2% on each local disc (48 ms on 2,395 ms; 37 ms on 1,838 ms), medians of three runs alternating with the commit
before, without a profile. In the default mode with a JIT (`tests/bdj/bench-startup.ts` in Node, and
`sh tools/bdj-bench/run-jsc.sh` cold and warm), no slower beyond the spread between runs.

By the estimates of section 4 the TypeScript verifier lands between 15 and 190 ms over on the Mac host (160 to
320 ms for the disc's code, less the 130 to 145 ms the class library no longer spends in the structural check): it
may or may not fit, and the measurement decides whether the C port is built. `PROFILE=link` gains the verifier's
entry among the functions it times, with its calls, its milliseconds and the bytes of code it read, split by
whether the class came from the boot jars.

## 8. Testing

- **Against HotSpot.** A corpus of small class files, each broken in one way, with HotSpot 8's verdict under
  `-Xverify:all` recorded by the class library's build beside the conformance outputs (accept, or the error's
  class). It is generated by a script from `tests/helpers/jvm-asm.ts`, at versions 45 to 49 so that HotSpot uses
  inference too. It covers every gap of section 3, every instruction's operand rules, merges, handlers,
  initialisation (every way to misuse `new` and `this`), subroutines (nested, shared, left without `ret`, a local
  touched and not touched), protected access, and each access rule of 7.6. Our verdict must equal HotSpot's on every
  one. Where the two differ on purpose (lazy verification: a class HotSpot refuses whole, of which we refuse one
  method) the test says so case by case.
- **The class library.** Every method of the three jars is accepted, in a test, with no `jsr`, no wrong return and
  no structural rejection among them.
- **The reproductions.** Each forged-reference case the earlier reviews wrote down (an int passed as a reference to
  a native, a forged value stored by `putfield`, `putstatic` and `aastore` and read by a native later, a forged
  thread record, a wrong-class receiver) becomes a test that ends in `VerifyError` before the method runs, in both
  modes.
- **Fuzz.** `tests/bdj/native-fuzz.test.ts` makes random methods today and requires that nothing outside the frame
  changes. It gains the stronger property: a method the verifier accepts never leaves a non-reference in a
  reference slot, a field or an array, in either interpreter, and never changes an object it was not given. A
  second fuzz mutates valid class files (the conformance jar's) a byte at a time and requires only that the verifier
  ends with a verdict.
- **Both interpreters, every suite**, as now, and under collection stress, where every stored reference is checked:
  with the verifier on, stress mode must never find a bad one in accepted code.
- **The library**, in counting mode, then switched on (section 9).

## 9. Stages

Each ends with every BD-J suite passing in both modes and its figures written into this document.

1. **Measurement only. Nothing in the player changes.** A counting tool in `tools/bdj-library/` (counts, versions,
   opcode numbers and hashes only) and a first TypeScript inference verifier run offline over the class library and
   the 59,516 distinct disc classes, each disc's classes resolved among its own jars and the class library. The
   HotSpot corpus and its recording. A timing of that verifier over the methods a start-up runs, on the Mac host
   with no JIT. A test of whether disc code under libbluray's sandbox can call `setAccessible` on a private member
   of the class library. *Exit:* this document holds the number of methods and discs refused, by reason; the
   subroutine methods that pass; what the access rules would refuse; the verifier's measured cost per byte; and the
   owner has answered section 12.
2. **Access and class-level checks** (7.6), behind a counting switch, then on. *Exit:* the HotSpot corpus's access
   cases agree; the library check shows no disc changed, or each change is understood and accepted by the owner.
3. **The verifier in both interpreters, counting only** (7.1 to 7.4, 7.8's counting mode), the class library's
   build-time test, and the structural check dropped for boot-jar classes. *Exit:* the HotSpot corpus agrees; the
   library check in counting mode, both modes, reports its rejections; the budget of 7.9 is measured.
4. **The rest of the proof**: loading constraints (7.5), the closures of 7.7 for `Unsafe`, method handles and
   natives, the audit of interface- and `Object`-typed parameters, the thread record's validation, the fuzz
   properties. *Exit:* every reproduction of section 8 fails as it should; the audit's list is in this document.
5. **Switched on.** `VerifyError` is thrown. `docs/known-issues.md` loses its statement that both interpreters trust
   bytecode and gains what is left open. *Exit:* the library check's results equal the run before; goal 3 holds.
6. **The C port**, only if stage 3 measured the budget missed and the owner chose it. *Exit:* identical verdicts and
   reasons on every corpus; the budget met.

## 10. Left to the builder

- The representation of a verifier state and how few are kept; the worklist's order.
- Whether an unloadable class named by a method refuses the method outright or is treated as a type nothing else is
  assignable to, after stage 1 shows how often it happens.
- The exact reasons' wording (they are compared between the two implementations if stage 6 happens, so they are
  short and fixed).
- Which run-time generated classes a start-up defines and by which route (measured: 3 of version 50 with no loader
  and 4 of version 49 with one, on each local disc; not identified), and that each passes or is exempt by 7.6.
- How `VerifyError` for a method of a class already initialised reads in a stack trace.
- Where the counting tool lives and how the library check reports rejections without a name.

## 11. Risks

- **Real code refused.** Old compilers and obfuscators produce code HotSpot's inference accepts and a first
  implementation does not: odd subroutines, merges of unrelated types that are never used, dead code after an
  obfuscator's opaque branch. Stage 1 exists to find this before anything depends on it, and the counting mode keeps
  it from reaching a viewer.
- **A wrong accept.** The verifier is the proof; a bug in it is silent. The HotSpot corpus, the fuzz property and
  the defensive checks that stay are the answer, and they are why none of those checks goes in this stage.
- **Class loading order.** Verification loads classes earlier than execution would. A disc that depends on the
  order would behave differently; the library check is where that would show.
- **The budget.** The estimates may be wrong in either direction. The decision between TypeScript and C waits for a
  measurement, which costs one stage's delay if it goes against TypeScript.
- **The sandbox.** If disc code can make a private member accessible by reflection, access checks at resolution do
  not keep it from `Unsafe`, and the caller tests of 7.7 are the only barrier. Stage 1 finds out.

## 12. Open questions for the owner

1. **Lazy per method, or the whole class at link** (6.3)? Lazy is recommended: it verifies a fifth to a quarter of
   the methods and keeps discs working whose bad methods never run. It is more lenient than HotSpot. The whole class
   costs about three times as much and is what the specification says.
2. **The class library verified at build time and trusted at run time, with no hash checked** (6.2)? Recommended.
   The alternative costs an estimated 0.7 to 1.4 s of every start-up without a JIT in TypeScript, or needs the C
   port.
3. **TypeScript first and C only if the budget is missed, or the C port committed to now** (6.4)? TypeScript first
   is recommended; it may cost one stage's delay before the Apple TV app.
4. **Is 2% of Java's start-up the right budget** (7.9), given that the television's 5 s goal is not yet met by
   estimate?
5. **Access checks and loading constraints inside this stage** (7.5, 7.6)? Recommended: without the first the proof
   has a hole through `Unsafe`, without the second through a disc's own class loader. Both can refuse discs that
   work today, which stage 1 counts.
6. **What a refused method does once switched on**: `VerifyError` as designed, with no new notice (7.8)? Or stay in
   counting mode on stable for a release first?
7. **How many refused discs are acceptable?** If stage 1 finds classes that HotSpot accepts and we refuse, each is a
   bug to fix. If it finds classes HotSpot refuses too but that work today because the bad method never runs or the
   fault is harmless, lazy verification saves the first kind; the second kind would stop working.
8. **No defensive check removed in this stage** (7.7)? Recommended.
9. **Does the merge to main wait for stage 5, or for stage 4 with the verifier still counting?**
