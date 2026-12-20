# Faster BD-J Class File Parsing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `parseClassFile` about 2.5× faster in JavaScriptCore with no JIT, with the same result or the same error for every input.

**Architecture:** Today's parser moves unchanged into a test-only reference file. A differential test holds the rewritten `parseClassFile` to it over real class files, cut-short files and altered bytes. A parse bench in `tools/bdj-bench` measures the gain.

**Tech Stack:** TypeScript (strict), Vitest, JavaScriptCore's shell (`/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc`), esbuild.

**Spec:** `docs/superpowers/specs/2026-12-18-bdj-class-parsing-speed-design.md`

**Spike (throwaway, for reference only):** `.worktrees/parse-spike/spike/fast.ts` (the tuned parser, measured equal on 4,275 classes) and `spike/compare.ts`, `spike/run.sh` (the bench). Read them; don't import them.

## Global Constraints

- `packages/bdj/src/jvm/classfile.ts` keeps every export, signature and type; `ClassFile` and its parts are unchanged.
- Same `ClassFile` for every input; for a malformed input, the same error class (`ClassFormatError` or `UnsupportedClassVersionError`) with the same message.
- No lazy parsing: everything today's parser reads and checks is still read and checked when `parseClassFile` is called.
- The kept parts (code, annotations) are copied into one buffer of their own; the result keeps no reference to the input `bytes`.
- No mutable array shared between results (an empty `exceptions` list shared across members would be one unless frozen).
- `decodeModifiedUtf8` stays exactly as it is.
- New files carry `// SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment; no comment names planning history.
- The repo is public: no disc's class names, and nothing from `fixtures/local` or `~/.cache/bluray-web/bdj-library`, in tests, commits or bench output.
- After changing `packages/*/src`, run `npm run devsite:model` before `npm test`.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Utf8 constants that are not plain ASCII (2- and 3-byte forms, a 4-byte UTF-8 form that must be refused) next to ASCII ones: the same strings, or the same refusal. Task 1 tests it with a class whose constants are ASCII and non-ASCII.
2. Very long ASCII Utf8 constants, past any chunk size the ASCII fast path uses: the same string, with no stack overflow from `fromCharCode.apply`. Task 1 uses a 65,000-char string (a Utf8 constant holds at most 65,535 bytes).
3. A class file cut short inside a Code attribute, an exception table or a LineNumberTable: `ClassFormatError('truncated class file')` at the same points. Task 1's truncation test covers every prefix of classes with these.
4. A long or double constant as the last pool entry, and the null slot after one: the same refusal, the same null. Task 1 adds a hand-made pool for the refusal; the library comparison covers the null slot.
5. The result kept alive by nothing of the input: `retainedBytes`, and every `code` and annotation view sharing one new buffer that is not `bytes.buffer`. Task 1 checks this for every library class.

---

### Task 1: Reference parser and the differential test

**Files:**
- Create: `tests/helpers/classfile-reference.ts`
- Create: `tests/bdj/classfile-reference.test.ts`

**Interfaces:**
- Produces: `parseClassFileReference(bytes: Uint8Array): ClassFile` in `tests/helpers/classfile-reference.ts`. It is today's `parseClassFile` body from `packages/bdj/src/jvm/classfile.ts` (the function, its `Reader`, `Kept` and `NO_LINES`), copied unchanged except for the name. It imports `ClassFormatError`, `UnsupportedClassVersionError`, `decodeModifiedUtf8` and the types from the package file. Its header says it is the parser as it was before the faster one, kept to test that one against.
- Produces: `sameParse(bytes: Uint8Array): void` inside the test file. It runs both parsers and `expect`s equal outcomes. Each outcome is either `{ ok: canonical(result) }` or `{ error: [constructor name, message] }`, where `canonical` is `JSON.stringify` with bigints as `"<n>n"` and `Uint8Array`/`Uint16Array` as arrays of numbers.

- [ ] **Step 1: Create the reference file** by copying today's parser as described above.

- [ ] **Step 2: Write the tests** in `tests/bdj/classfile-reference.test.ts`:

```ts
describe('parseClassFile against the parser it replaced', () => {
  it('agrees on every class of the class library and the conformance jar', () => {
    // the four jars classfile.test.ts reads; count > 3,700
  });
  it('agrees on every class of the verifier corpus', () => {
    // every tests/bdj/verify/corpus/*.class (508 files): results and refusals
  });
  it('agrees on every truncation of classes with code, handlers, line numbers, annotations and bootstrap methods', () => {
    // pick, from the jars, the first class having each of: a method with an exception table, a LineNumberTable,
    // RuntimeVisibleAnnotations, BootstrapMethods, InnerClasses; for each, sameParse(bytes.subarray(0, n)) for every n
  });
  it('agrees on seeded byte changes', () => {
    // the same classes; a small seeded PRNG (mulberry32, seed 1); 2,000 copies each with 1 to 4 bytes set to random
    // values; sameParse on each. The whole test stays under 5 s.
  });
  it('agrees on ASCII, non-ASCII and very long Utf8 constants', () => {
    // assembleClass (tests/helpers/jvm-asm.ts) with string constants: 'plain', 'é', '日本語', 'x'.repeat(65000),
    // and one with '😀' (standard UTF-8's 4-byte form, which both refuse)
  });
  it('agrees on a long constant as the last pool entry', () => {
    // hand-made bytes: magic, 0/52, cp_count 2, tag 5 + 8 bytes; both throw the same ClassFormatError
  });
  it('keeps no part of the class file and shares no mutable array', () => {
    // for every library class: each method's code and each annotation view has a buffer !== the input's buffer, all
    // of one class share one buffer of length retainedBytes; and for two classes whose members declare no
    // exceptions, the two empty `exceptions` arrays are either different arrays or frozen
  });
});
```

- [ ] **Step 3: Run the tests**

Run: `npx vitest run tests/bdj/classfile-reference.test.ts`
Expected: PASS. Both parsers are still the same code at this point, so the test is a guard; the next task's rewrite has to keep it passing. Check that the count printed or asserted in the first test is above 3,700.

- [ ] **Step 4: Typecheck and commit**

Run: `npm run typecheck`
Expected: no errors.

```bash
git add tests/helpers/classfile-reference.ts tests/bdj/classfile-reference.test.ts
git commit -m "test(bdj): the class file parser held to a reference copy of itself"
```

### Task 2: The faster `parseClassFile`

**Files:**
- Modify: `packages/bdj/src/jvm/classfile.ts` (`parseClassFile`, `Reader`, `Kept`, below `decodeModifiedUtf8`)
- Test: `tests/bdj/classfile-reference.test.ts`, `packages/bdj/src/jvm/classfile.test.ts`

**Interfaces:**
- Consumes: Task 1's test and reference parser.
- Produces: `parseClassFile(bytes: Uint8Array): ClassFile`, the same signature and doc comment.

- [ ] **Step 1: Rewrite `parseClassFile`** as the spike's `parseFast` does, within the Global Constraints:
  - bytes read straight from `bytes`, one bounds check per item (`truncated class file` when short); `DataView` only for 4- and 8-byte numbers;
  - an all-ASCII Utf8 constant becomes `String.fromCharCode.apply(null, subarray)` in chunks of at most 1,024 bytes; any other goes through `decodeModifiedUtf8(subarray)`;
  - members, code and attributes read inline, with no closure made per member; arrays sized up front where the count is read first; attribute names matched in one `switch`;
  - an empty `exceptions` list is one module-level `Object.freeze([])` array;
  - the kept views copied into one new buffer at the end, as `Kept.compact` does today. `Reader` and `Kept` go if nothing else uses them.

  As in the spike, `cp[0]` and the slot after each long or double are `null`, and several LineNumberTables of one Code attribute join into one `lineNumbers` array (`NO_LINES` when there are no pairs).

- [ ] **Step 2: Run the parser's tests**

Run: `npx vitest run tests/bdj/classfile-reference.test.ts packages/bdj/src/jvm/classfile.test.ts`
Expected: PASS, every test. A difference is a bug in the rewrite: fix the rewrite, never the reference.

- [ ] **Step 3: Run the BD-J suites in their four modes**

Run, each to a log file in the scratchpad, reading the tail:
- `npx vitest run packages/bdj tests/bdj`
- `BDJ_GC_STRESS=1 npx vitest run packages/bdj tests/bdj --testTimeout=120000`
- `BDJ_NATIVE=1 npx vitest run packages/bdj tests/bdj`
- `BDJ_VERIFY=count npx vitest run packages/bdj tests/bdj`

Expected: each passes with the same counts as on `main` (run `main`'s plain suite once to compare if a count looks different).

- [ ] **Step 4: Docs checks and commit**

Run: `npm run devsite:model && npx vitest run tests/documentation.test.ts && npm run typecheck`
Expected: all pass.

Add under `## Unreleased` in `CHANGELOG.md`: `- Blu-ray Java menus start a little faster, most of all on devices without a JavaScript JIT.`

```bash
git add packages/bdj/src/jvm/classfile.ts CHANGELOG.md packages/*/  # only what devsite:model changed
git commit -m "perf(bdj): class files parsed about 2.5 times faster where there is no JIT"
```

### Task 3: The parse bench, the measurements and the record

**Files:**
- Create: `tools/bdj-bench/parse-bench.ts`
- Create: `tools/bdj-bench/run-parse-jsc.sh`
- Modify: `CLAUDE.md` (the bench commands line under "WASM and golden harnesses", and the feature table)
- Modify: `docs/superpowers/specs/2026-12-18-bdj-class-parsing-speed-design.md` (a "Measured" section)

**Interfaces:**
- Consumes: `parseClassFile`, `parseClassFileReference`, `ZipArchive`, `inflateAll`.
- Produces: `sh tools/bdj-bench/run-parse-jsc.sh [rounds]` (JIT off; `JIT=1` leaves it on). It also runs as `npx tsx tools/bdj-bench/parse-bench.ts [rounds]` in Node.

- [ ] **Step 1: Write the bench.**
  - **`parse-bench.ts`:** reads the three class library jars (paths relative to the repo, the same host shim as `interp-bench.ts`: `readFile`/`print`/`scriptArgs` in JSC, `node:fs` in Node). It inflates every `.class` entry once, then for each round times `parseClassFile` and `parseClassFileReference` over them all. It prints `<parser>: <n> classes in <ms> ms (<µs> us each)`, counts and timings only.
  - **`run-parse-jsc.sh`:** follows `run-jsc.sh`. It bundles with esbuild to `${TMPDIR:-/tmp}/seikou-parse-bench` and runs `jsc --useJIT=false`.

- [ ] **Step 2: Run it**

Run: `sh tools/bdj-bench/run-parse-jsc.sh 3` and `JIT=1 sh tools/bdj-bench/run-parse-jsc.sh 3`
Expected: with the JIT off, `parseClassFile` takes at most 55 µs a class and the reference about 130 µs. With it on, `parseClassFile` is faster than the reference. If `parseClassFile` is over 55 µs, compare it with the spike's `parseFast` before going on.

- [ ] **Step 3: Measure disc A's start-up on the Mac's no-JIT host**

Run: `ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_A` on this branch, then on `main` (from the main checkout's path). Expected: lower Java time on this branch, by about 150 ms. Record only times and counts.

- [ ] **Step 4: Record it**
  - Add the measured numbers to the spec under a new `## Measured` heading.
  - Add a row to `CLAUDE.md`'s feature table: `| Faster class file parsing (no JIT) | 2026-12-18-bdj-class-parsing-speed-design.md |`.
  - Add `sh tools/bdj-bench/run-parse-jsc.sh [rounds]` to the bench sentence beside `run-jsc.sh`.

  Run: `npx vitest run tests/documentation.test.ts`
  Expected: PASS.

```bash
git add tools/bdj-bench/parse-bench.ts tools/bdj-bench/run-parse-jsc.sh CLAUDE.md docs/superpowers/specs/2026-12-18-bdj-class-parsing-speed-design.md
git commit -m "chore(bdj): a class file parse bench, and the parser's measured speed"
```

### After the plan (the owner's)

- The BD-J library check: `caffeinate -i npm run bdj-library:check -- --native`.
- Disc A and disc B start-up on the Apple TV, measured with the owner at the TV.
- Merge and push.
