# A typed bytecode verifier for BD-J — Design Spec

Status: approved by the owner on 2026-12-16; the plan is docs/superpowers/plans/2026-12-16-bdj-typed-verifier.md.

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
nearest common superclass (section 7.4), anything else becomes unusable, and stacks of different depths are a
rejection. A handler's entry takes the locals of every instruction its range covers and one stack slot of its catch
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

> At an instruction whose list holds subroutine S, a slot typed "return address of S" holds the address after the
> `jsr` that began the current activation of S.

- A return address is typed by its subroutine (the `jsr`'s target). Only `jsr` makes one. `astore` may put it in a
  local, the stack instructions may copy it, nothing may load it back from a local, and two different ones merge
  to unusable.
- `jsr S` with S already in the list is refused (no recursion, as the specification says). On entry to S, every
  slot already typed as a return address of S becomes unusable: an earlier activation's address cannot survive
  into this one.
- `ret` through a local needs a return address of some S in the current list. Its successors are the instructions
  after every `jsr S`; each takes the list that `jsr` had, its untouched locals from that `jsr`, the touched ones
  and the stack from the `ret`. Every slot typed as a return address of S, or of a subroutine inside S in the
  list, becomes unusable there. So an address is usable until its activation ends and never after: it cannot be
  returned through twice.
- A `ret` that leaves several levels (through the address of an outer subroutine from inside an inner one) is
  allowed by the same rule: the invariant holds for the outer subroutine, and the inner ones' addresses die with
  it.
- An instruction reached with two different lists (a subroutine left by `goto`, by falling into shared code, or
  never left by `ret` at all, as in the methods measured with none) takes their longest common prefix. The
  subroutines dropped are abandoned: their return addresses become unusable, and what they touched stays counted as
  touched for the subroutines that remain. (The specification does not say; the author's call.)
- A handler's entry is such a merge over every instruction its range covers. A handler wholly inside a subroutine
  keeps the subroutine and may `ret`; one whose range also covers code outside drops it.

By induction over a run: the latest `jsr S` killed every older address of S, nothing but that `jsr` made a new one,
and S is in the list only while that activation has neither returned nor been abandoned on any path. With the
invariant proved, the interpreters need no test at `ret` for the proof to hold. The C loop keeps its ret targets
bitmap and the TypeScript interpreter gains it, as defence only (the author's call): the bitmap allows any address
after any `jsr` and proves nothing itself.

When HotSpot accepts a shape these rules cannot prove, the anti-goal wins: the method is refused, and stage 1
counts such methods among the 421 distinct ones. A difference in that direction is listed case by case in the
HotSpot corpus; one in the other direction (we accept, HotSpot refuses) is a bug.

### 7.4 Assignability, class loading and interfaces

Whether a value of class S may be used as class T follows 4.10.1.2: yes without loading anything when the names are
equal or T is `Object`; otherwise T is loaded, and if it is an interface the answer is yes; otherwise S is loaded
and its superclasses are walked. Arrays compare by component. A merge of two different classes loads both.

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
  code. **No non-null value may ever enter a library slot whose type is a missing class**, and there are three ways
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

  The rule is for the build-time verification of the boot jars' classes only, and only the facts made from the jars
  (`jarFacts`) ever answer a class as one with no instances. For a disc's own methods at run time the first point
  stands unchanged.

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
  1's measurement, and the C port is one more stage if it goes against TypeScript.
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
- **Subroutines.** The rules of 7.3 are stricter than the specification's text where it is silent. Real methods
  they refuse stop working once the verifier is on; stage 1 counts them before that.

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
- The corpus (`scripts/make-verify-corpus.ts`, `tests/bdj/verify/`): 233 cases in 237 class files, at versions 45,
  47, 49 and 51; 40 of them valid. HotSpot 8 under `-Xverify:all` (`tools/bdj-classlib/oracle.sh`) accepts 70 and
  refuses 163: 137 `VerifyError`, 6 `ClassFormatError`, 5 `NoClassDefFoundError`, 6 `IllegalAccessError`, 9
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
  `ClassFormatError`, 1 accepted where it throws `IllegalAccessError`.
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
  slowest under 2 ms. Handlers that cover an instruction are found by walking the exception table, so the worst
  case is instructions x table entries: a crafted method of 64,000 instructions under 1,000 handlers takes 99 ms,
  under 16,000 handlers 1.5 s, under 65,535 handlers 6.3 s (linear in the product, about 1.5 ns each). The largest
  product in the class library is 68,034. Left as it is; a disc that does this stalls only itself, but it does so
  inside the verifier and not in a time slice, which the stage that puts the verifier in the player has to weigh.
- Owed by later work:
  - **Loading constraints (7.5)** owe way 1 of 7.4's condition: a descriptor of a boot-jar member, reached from a
    class outside the boot jars (a reference or an override), that names a class the boot loader cannot load is a
    violation when the other loader has or later defines that name.
  - **The boundary audit (7.1a (b), 7.7)** owes way 2: on the checked return path, and for a native's or
    TypeScript's store, "the declared class cannot load" means "the value must be null". A library native whose
    descriptor returns a missing class is this case.
  - **The end of `handlerFor`'s match by name** owes way 3.
  - **The run-time facts** must never answer a class as one with no instances; only `jarFacts` does.
  - **Subroutines (7.3)** owe the six `valid` cases the comparison names and requires to answer `unsupported`:
    `finally-jsr-valid`, `subroutine-nested`, `subroutine-shared`, `subroutine-jsr-w`,
    `subroutine-local-untouched`, `subroutine-local-untouched-two-types`.
  - **Access checks (7.6)** owe `protected-not-subclass`, which HotSpot refuses with `IllegalAccessError` at
    resolution and the verifier rightly accepts, beside the family `access` (`class-not-public-other-package`,
    `final-field-put-other-class`, `package-method-other-package`, `private-field-read`, `private-method-call`).
- Calls made while building: a stack slot whose two paths disagree becomes unusable instead of failing the merge
  (7.2); the protected rule tells a run-time package by the class's name, since the facts carry no loader, and
  applies when the member's declaring class is in another package; `ldc` of a class, method type or method handle
  is accepted at any version; a method whose kept frames would pass four million words is refused as `unsupported`.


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
