# A boot image for the BD-J class library

Status: proposed, 2026-12-24. The image is not built. Stages 0 and 1 (the measurements) are done; `resolveAhead` and the
bench's preloading came of them, and nothing in the player uses either.

## 1. The problem

Where there is no JIT (the Apple TV app, a browser in Lockdown Mode), a BD-J title takes seconds of Java before its
first drawing: 3.6 s on disc A and 7.1 s on disc B on an Apple TV 4K (2nd generation), measured 2026-12-19. The C loop
runs a bytecode in about 3 ns there; the time goes to the TypeScript the loop leaves for.

Research on 2026-12-24 found no platform route around this: tvOS gives no JIT by any sanctioned means, JavaScriptCore
already runs its fastest interpreter, no other JavaScript engine or ahead-of-time compiler is clearly faster on
unmodified code, and no existing JVM both loads a disc's classes at run time and fits the licence. Every JIT-less JVM
of this kind (Sun's CDC VM, Squawk, HotSpot's class data sharing and its ahead-of-time class loading and linking,
Android's boot and app images) answers the same cost the same way: the class library's loading, linking and resolution
are done once, ahead of time, and loaded as an image.

## 2. What was measured

On the Mac bench (`tools/bdj-bench/native-host/run.sh disc <alias>`, `ENGINE=c`, JavaScriptCore with the JIT off; the
TV has run about 3.5 times slower). The bench now splits each exit by whose code was running and marks four moments.

Java time to each moment, and the exits in each span, the same on both discs to within a few percent:

| Span | Java | RESOLVE | CALL | INIT_CLASS | In the C loop |
|---|---|---|---|---|---|
| The JDK's own start (`Jvm.boot`) | 78 ms | 3,227, 55 ms | 650, 19 ms | 666, 2 ms | 0 ms |
| `Libbluray.init` | 155 ms | 10,590, 83 ms | 6,750, 42 ms | 4,419, 8 ms | 10 ms |
| From there to the disc's first class | 380 to 406 ms | 22,500, 181 ms | 26,500 to 30,700, 127 ms | 5,700, 14 ms | 38 to 44 ms |
| All three | 613 to 640 ms | 36,300, 320 ms | 33,900 to 38,100, 189 ms | 10,800, 24 ms | 47 to 54 ms |

To the first drawing: disc A 1,007 ms of Java, disc B 1,672 ms. So the work before the disc's first class is 60 % of
A's and 38 % of B's.

Across the whole start-up, about 90 % of RESOLVE time and 85 to 89 % of CALL time is spent while class library code is
running, not the disc's. The disc's own resolutions cost 40 to 50 ms.

Within RESOLVE, `new` and `invokestatic` take most of the time (about 150 of the 264 ms after the JDK's start): a
resolution that loads a class pays for inflating it from the jar, parsing, linking and its tables.

Two things follow.

- **A snapshot of the state after the JDK's start recovers little**: 78 ms of the 620. The state after that depends on
  the disc (its id, its title list, its registers, its storage roots, its jar and the jar's signature check).
- **The cost after that point is still the library's**: classes of the library being loaded, linked and resolved the
  first time the disc's start reaches them. Which classes those are barely depends on the disc: the counts agree
  between two discs of different studios.

## 3. The design

An image holds the class library **loaded, linked and resolved well past what the JDK's start touches**, and the Java
state of the JDK's start alone.

### 3.1 What the image holds

1. The block as it stands when `Jvm.boot` has returned: the objects the JDK's start made, the statics, the interned
   strings.
2. Beyond that, every class on a **preload list**, loaded and linked but not initialised: its class and method records
   in the block, its statics object (default values), its code written out as the loop reads it.
3. In that code, every constant-pool reference **resolved where resolving has no side effect**: fields to offsets,
   methods to ids, classes to ids, strings to interned objects. A reference whose class is not initialised keeps the
   check the loop already has (`NEEDS_INIT`); the image does not run an initialiser the JDK's start did not run.
4. A manifest of what lives outside the block, enough to rebuild it without running Java: the ordered class list with
   each class's id, statics, state and mirror; the method ids; the interned strings' offsets; the identity hash
   generator's state; the side tables' entries by kind.

The preload list is recorded, not written by hand: the classes loaded by the boot loader during the start-up of the
BD-J discs the library check runs, in first-seen order, kept beside the class library and rebuilt with it.

A class on the list that a given disc never uses costs only its bytes in the image. A class a disc uses that is not on
the list loads as it does today.

### 3.2 Why initialisers stay out

A static initialiser may read the clock or a property, start a thread or open a file; an image that froze those would
be wrong in ways that show up rarely (GraalVM withdrew build-time initialisation by default for this). The JDK's start
is the one sequence taken whole, and it is audited once: what it reads of the clock, and the two daemon threads it
leaves waiting (the reference handler and the finalizer), which are started again on their saved `Thread` objects at
load instead of being restored. Past it, initialisers run at run time as now, on code that is already resolved, at the
C loop's speed.

### 3.3 Making and loading it

- **Made on the device at first use**, by the same build that will load it, and cached; not shipped. That keeps it
  out of the class library's licence question (the library is fetched, never bundled) and ties it to what it depends
  on. Its key: the three jars' hashes, `bdj.wasm`'s hash, the layout version, the heap maximum, the verifier's mode,
  and a hash of the native, intrinsic and C-call tables.
- **Loaded at the same offsets.** The block's references are offsets and the quickened code holds absolute statics
  addresses, so the image is valid only for the heap maximum it was made with. One image per memory profile.
- **A wrong or stale image is never trusted**: a key mismatch, a failed checksum or a failed rebuild discards it and
  boots as today.
- The native area, the stream arena and the inflater's table in the block's header are reset at load, not restored.

### 3.4 What the loop does itself afterwards

- A site left at `NEEDS_INIT` whose class has since been initialised rewrites itself in C (the record says so) for
  static fields and `new`, with no exit.
- A method's first call finds its code already written.

Resolution in C against names (a dictionary and member tables in the block) is **not** in this design. The measurement
says the disc's own resolutions are 40 to 50 ms, and preloading covers the library's.

## 4. Expected gain

From the table, on the Mac: the JDK's start (78 ms) goes; of the 264 ms of RESOLVE after it, the class-loading share
and most of the rest go; of CALL, the first calls of methods go and the natives stay. A fair expectation is 350 to
450 ms of the 620 before the disc's first class, and part of the 100 ms of library resolutions after it. On the TV
that is roughly 1.3 to 1.8 s, if the TV scales as it has. It takes disc A to about 2 s. It does not by itself take
disc B under 5 s: B's start is mostly calls to natives (745 ms of its 1,672 on the Mac).

These are expectations from a count, not measurements. Stage 1 exists to replace them with one.

## 5. Stages

0. **Measured** (this document, section 2).
1. **Proof on the Mac bench.** Preloading without an image: at start, load, link and resolve the preload list in
   TypeScript before the disc starts, and measure the start-up after it. This costs time instead of saving it, but it
   shows how much of the 620 ms really disappears once the classes are there, and it builds the preloader the image
   needs. No snapshot, no risk to correctness beyond loading classes early.
2. **The image**: the block's restore entry, the adopt path for classes and tables, the manifest, the writer at the
   safe point, the daemon threads. On the Mac host first. An equivalence test: the BD-J suites, the goldens and the GC
   stress run pass from an image as from a boot.
3. **The hosts**: the TV app (a mapped file) and the browser (the image kept in the Cache API or IndexedDB).
4. **After it, from the same measurement**: the natives the disc's start calls most (`String.intern` with the intern
   table in the block; stack traces recorded lazily, since about 1,600 `getStackTraceElement` calls happen before the
   disc's first class; the jar signature check).

Separate, and independent of all of this: the verifier's verdicts kept per class hash with the facts they relied on,
as Android and OpenJ9 do (0.3 to 1.0 s on the TV from the second open of a disc).

### Stage 1, measured 2026-12-25

The bench records the class library's classes a start-up loads (`PROFILE=classes`) and loads a recorded list before the
BD-J library's init (`PRELOAD=<file>`, `PRELOAD_MODE=code` to write the methods' code too). Mac, JIT off, Java time
from the end of the JDK's start to the first drawing:

| | Disc A | Disc B |
|---|---|---|
| As today | 952 ms | 1,568 ms |
| Classes preloaded | 708 ms | 1,304 ms |
| Classes preloaded, code written | 671 ms | 1,248 ms |

- The two discs' lists hold 1,743 and 1,723 classes, 1,722 of them the same; disc B run on disc A's list gains as
  much as on the union of both.
- With the 80 ms of the JDK's start, an image of this much would save about 360 ms of disc A's 1,032 ms and about
  400 ms of disc B's 1,648 ms.
- The preloading itself takes 265 ms (242 ms loading, 23 ms writing code): the work an image must not repeat at load.
- The plane's hash at rest is the same with and without preloading on both discs.
- **RESOLVE exits do not fall in number** (48,300 on disc A), only in cost: 387 ms to 187 ms on A, 466 ms to 230 ms on
  B. What is left is each site's own resolution, about 4 µs apiece, which the image's resolved code (3.1, item 3)
  would remove: a further 190 to 230 ms. Resolving ahead of time is worth about as much as loading ahead of time.

### Resolving ahead, measured 2026-12-25

`resolveAhead` (`packages/bdj/src/jvm/native/driver.ts`) rewrites a class library method's instructions to their quick
forms before their first run, where that takes nothing a program could see: a constant, or a reference to a class
already loaded. It loads and initialises nothing and runs no Java; a site whose class is not initialised becomes the
check the loop already has. The bench calls it over the preloaded classes (`PRELOAD_MODE=resolve`); nothing in the
player calls it yet.

| | Disc A | Disc B |
|---|---|---|
| As today | 936 ms | 1,578 ms |
| Classes preloaded, code written | 665 ms | 1,254 ms |
| The same, resolved ahead | 583 ms | 1,162 ms |

- 134,951 instructions are rewritten, in 235 ms: more work the image must hold, not repeat.
- RESOLVE exits fall from 48,300 to 14,600 on disc A (383 ms to 95 ms) and from 62,700 to 21,000 on disc B (466 ms to
  115 ms). What is left: string and class constants, classes not on the list, and the disc's own code.
- INIT_CLASS exits rise by about 6,000 (10 to 12 ms): sites left at the check for a class since initialised leave the
  loop once each. The loop rewriting those itself (3.4) takes that back.
- With the 80 ms of the JDK's start, an image of all this would save about 430 ms of disc A's 1,015 ms (43 %) and
  about 495 ms of disc B's 1,657 ms (30 %). The earlier estimate of a further 190 to 230 ms from resolving ahead was
  too high: it is 80 to 90 ms.
- The plane's hash at rest is unchanged on both discs.

## 6. Risks

- **State missed outside the block.** The JVM keeps class, method and thread registries in TypeScript, some of them
  process-wide and in creation order. One missed registry shows as a rare failure. Stage 2's equivalence test and the
  GC stress run are the guard.
- **Loading a class early is visible** only through its loader's bookkeeping and never through an initialiser; stage 1
  proves that on the BD-J suites before any image exists.
- **Parsing remains.** Rebuilding the TypeScript class objects still parses each class file (about 47 µs each with no
  JIT, about 90 ms for 1,830 classes on the Mac) unless the manifest replaces the parse. Stage 2 measures before
  deciding.
- **Image size and load time** on the TV are unmeasured.

## 7. Sources

Sun CDC preloading and pre-initialisation (Oracle's CDC architecture guide; US7051323); Squawk (VEE 2006); HotSpot
class data sharing and JEP 483; the OpenJDK pre-resolution and pre-initialisation design note (Zhou, 2020); GraalVM's
class initialisation documentation; Android's dexopt and verifier dependencies; OpenJ9's class relationship verifier;
Leroy's survey of bytecode verification. Ideas only: no code is taken from HotSpot, GNU Classpath or JamVM.
