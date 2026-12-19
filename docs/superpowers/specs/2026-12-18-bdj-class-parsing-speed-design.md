# BD-J class file parsing, faster where there is no JIT

## Why

A BD-J disc's start-up on an Apple TV (JavaScriptCore with no JIT) is now bound by Java's own speed: `BDJ_DISC_A` reaches its first menu drawing in 5.8 s, 4.3 s of it Java. About 0.8 s of that is `parseClassFile`, run once for each of the roughly 2,100 classes the start-up loads (about 1,830 from the class library, the rest the disc's own). The goal is a start-up under 5 s on the TV.

Measured in JavaScriptCore's shell over every class file of the class library jars (3,709) and of `BDJ_DISC_A` (566):

| | per class, no JIT | per class, JIT on |
|---|---|---|
| today's `parseClassFile` | 130 µs | 21 µs |
| a tuned copy (same results on all 4,275) | 47 µs | 8 µs |
| the tuned copy with every name decoded beforehand | 33 µs | 3 µs |

On the TV that is about 0.5 s saved by the tuned parser alone.

## Approaches

1. **A faster parser (chosen).** The same function, written for an engine with no JIT. It helps the class library and the disc's own classes, in browsers too, with one code path to keep right.
2. **A ready-made class library image.** `bdj-classlib:build` would also write the library pre-parsed and uncompressed. Over the faster parser it saves only about 0.25 s more on the TV (decoded names, and finding classes in the jars, most of which is the zip's CRC check, a defensive check that stays). It adds a second class format to build, test and keep in step with the jars. Set aside; if the TV still misses 5 s, a start-up snapshot is the bigger lever.
3. **Both.** Not now, for the reason above.

## Goals

- `parseClassFile(bytes)` returns the same `ClassFile` as today for every input, and throws the same error class with the same message for every malformed input.
- About 2.5× faster with no JIT, and faster with one.

## Non-goals

- No change to `ClassFile`, its types, the loader, linking, the verifier, the jars or the build.
- No lazy parsing (parts read only when first needed): it would change when a malformed class is refused.

## Anti-goals

- A class file today's parser refuses being accepted, or the reverse, or a different message in a `ClassFormatError`: the loader's errors, the verifier's corpus and the HotSpot comparisons rely on them.
- Results that share a mutable array between classes (a shared empty `exceptions` list would be one, unless frozen).

## The design

`packages/bdj/src/jvm/classfile.ts` keeps its exports and signatures. `parseClassFile` changes as the spike did:

- bytes are read from the `Uint8Array` directly, with one bounds check per item instead of one per read; `DataView` only for 4- and 8-byte numbers;
- a Utf8 constant that is all ASCII becomes a string in one `String.fromCharCode` over the bytes (in chunks for long ones); any other goes through `decodeModifiedUtf8` as today;
- no closures made per member, arrays sized up front where the count is known, attribute names matched with one `switch`;
- the kept parts (code, annotations) are still copied into one buffer of their own, so the class file is not kept alive.

`decodeModifiedUtf8` stays as it is.

## Proving it the same

- **A reference copy for tests.** Today's parser moves, unchanged, to a test-only file (`tests/helpers/classfile-reference.ts`), and a test compares the two on:
  - every class file of the class library jars and the verifier's corpus (`tests/bdj/verify/`);
  - every truncation of a handful of classes (each prefix length): the same error class and message;
  - seeded byte changes to those classes: the same result or the same error.
- The existing tests in `classfile.test.ts` stay and pass unchanged.
- The BD-J suites run as usual and with `BDJ_GC_STRESS=1`, `BDJ_NATIVE=1` and `BDJ_VERIFY=count`; the BD-J library check is run by the owner afterwards.

## Measuring it

`tools/bdj-bench` gains a parse bench (the spike's, kept): every class file of the class library, timed in JavaScriptCore with the JIT off and on. The TV start-up of `BDJ_DISC_A` and `BDJ_DISC_B` is measured again with the owner.

## Measured

On a Mac, 18 December, with `sh tools/bdj-bench/run-parse-jsc.sh` over the class library's 3,709 class files (the parser before is `tests/helpers/classfile-reference.ts`):

| | before | after |
|---|---|---|
| JavaScriptCore, no JIT | 126 µs a class | 51 µs |
| JavaScriptCore, JIT on | 21 µs | 9 µs |
| Node (V8) | 9 µs | 8 µs |

The first version of the faster parser called a read helper inside the constant pool's loop: JavaScriptCore's optimising JIT then ran it at 15 µs a class, slower than the parser it replaced. That loop now reads inline, and the helpers are made after it.

`BDJ_DISC_A`'s start-up on the Mac's no-JIT host (`ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_A`, two runs each): Java's time 1,900 ms before, 1,735 ms after; first-use lookups (RESOLVE), where classes are loaded, 615 ms before, 465 ms after. The Apple TV runs Java about three times slower, so about 0.5 s there, to be measured.

## Left to the builder

- The exact chunk size for long ASCII strings, and whether the reference test's byte changes use 200 or 2,000 seeds (it must stay under a few seconds).
- A CHANGELOG line under Unreleased, in people's terms (Blu-ray Java menus start a little faster).
