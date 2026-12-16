# BD-J's heavy natives in C: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inflate, CRC and Adler, drawing, pixel conversion, PNG rows and the plane copy run in the portable C module (vendored zlib for decompression) wherever a JVM has the module, with the TypeScript bodies kept as the default mode and as the fallback for every call C refuses.

**Architecture:** Each native, intrinsic and loop hook stays where it is and keeps every decision it makes today; once it has read its Java objects and accepted the call, it calls a C export with array references and numbers, and C checks every reference and range itself before it writes. zlib keeps one stream per `Inflater` whose state is host memory natively and a Java `byte[]` in WebAssembly, freed by `end`, by a collection that finds the `Inflater` dead and by the JVM's disposal. Answers that do not fit one return value go through a small result area in the block's header.

**Tech Stack:** C11 freestanding (clang and wasm-ld from the pinned emsdk image; clang natively), zlib 1.3.1 (inflate side, unmodified), TypeScript (strict), Vitest, Swift and the JavaScriptCore C API for the Mac host.

**Spec:** `docs/superpowers/specs/2026-12-15-bdj-natives-in-c-design.md`

## Global Constraints

- Branch `bdj-interpreter-speed`, worktree `.worktrees/bdj-interpreter-speed`. Never push, never touch `main`, no bare `git stash`, no reset or clean.
- Heap contents and every export's arguments are untrusted: every export checks before writing and answers a refusal (a non-zero `KERNEL_` code) with nothing written.
- Natively, every block access goes through `bdj_addr`.
- No export allocates or can run a collection; TypeScript allocates whatever a call needs before calling.
- Nothing Java can see changes, except that corrupt-stream messages become zlib's own in both modes.
- Preset dictionaries stay refused: `setDictionary` throws as now (`natives/zip.ts:425`) and never reaches zlib.
- Plane hashes, trace goldens and intrinsic tests unchanged; goldens are never edited.
- The default TypeScript mode is no slower: `sh tools/bdj-bench/run-jsc.sh` and `npx tsx tools/bdj-bench/interp-bench.ts`, three runs each before and after, within 3%.
- `bdj.wasm` is rebuilt only by `npm run wasm:build:bdj`, run twice with identical bytes (`cmp`) before it is committed with `bdj.wasm.sha256`.
- Layout changes only through `packages/bdj/native/layout.json` and `npm run bdj-native:layout`.
- Licences: new files `LGPL-3.0-or-later`; the drawing and plane-copy C files `LGPL-2.1-or-later` with their porting and copyright lines and entries in `packages/bdj/NOTICE`; zlib 1.3.1 unmodified, with its licence text beside it; the colour-model and PNG-row C written from specified behaviour, never from the OpenJDK-derived code in `bdj-classlib`; no HotSpot, GNU Classpath, JamVM, musl or fdlibm code.
- Every export documented; no comment names planning history.
- After changing `packages/*/src`, run `npm run devsite:model` before tests.
- **The gates** (every task, unless it says otherwise): `npx vitest run packages/bdj tests/bdj`; the same with `BDJ_NATIVE=1`; both again with `BDJ_GC_STRESS=1 --testTimeout=120000`; `npm run bdj-native:check`; `npm run licence-check`; `npx tsc -b`; the two benchmarks above.
- Privacy: the repo is public. Local discs are `BDJ_DISC_A` / `BDJ_DISC_B` only. Nothing from their jars (class names, strings) goes into code, tests, commits or reports; timings and class-library names only.
- Commits are `feat(bdj): …` / `test(bdj): …` in plain words, with no task numbers.
- **Adding an export** touches seven places, always together: its declaration in `packages/bdj/native/exports.c` and its comment in `bdj.h`, `EXPORTS` in `check-module.mjs:31`, `NativeExports`, `EXPORTS` (`module.ts:36`), `NativeModule` and `moduleOver` in `packages/bdj/src/jvm/native/module.ts`, the host's function in `tools/bdj-bench/native-host/main.swift` and `HostNative`/`hostModule` in `native-module.ts`, and the list of exports in `packages/bdj/native/NOTICE`.
- **Storage rule** (`tests/bdj/object-access.test.ts`): only files in `packages/bdj/src/jvm/native/` (and the storage files already allowed) read layout values or the block's views. Natives, intrinsics, hooks and `graphics-plane.ts` reach C only through the functions of `jvm/native/kernels.ts` and `jvm/native/streams.ts`.

## Decisions this plan makes (the design leaves them open)

- **Refusal and return codes** (layout.json section "kernels"): `KERNEL_OK` 0; `KERNEL_BAD_ARRAY` 1 (a reference with no start bit, outside the objects, not an array, an array of the wrong element size, or an array of references); `KERNEL_BAD_RANGE` 2 (an index range outside the array, negative, or wrapping); `KERNEL_BAD_ARGUMENT` 3 (an operation, kind, size or rectangle the export does not take); `KERNEL_BAD_STREAM` 4 (a handle out of range or not open, a state array that fails its check, a native build with no stream memory, or zlib's own state check failing). They are positive because `gen-layout.ts:79` takes only whole values of 0 or more.
- **What an array check is** (`arrays.h`, `bdj_array_span`): `BDJ_REF_OK` against the first object and `HEAP_TOP`, **and the reference's bit in the start bitmap set**, and its class record an array whose `CLASS_ELEMENT_BYTES` equal what the export reads, without `CLASS_IS_REF_ARRAY` (and without `CLASS_IS_BOOLEAN_ARRAY` for bytes). The loop accepts a reference into the middle of an object (`bdj.h:98-100`); a kernel must not, or a header Java wrote inside a `byte[]` would let it write outside the object it was handed. An `int[]`-sized `float[]` passes: its bits are rewritten, but no memory outside it is.
- **Result area:** `HEAP_RESULT`, header bytes 232 to 255, 24 bytes. Section "kernel result": `RESULT_IN` 0 (bytes consumed), `RESULT_OUT` 4 (bytes written), `RESULT_SUM` 8 (a CRC-32 or Adler-32), `RESULT_ZLIB` 12 (zlib's return code, signed), `RESULT_MESSAGE` 16 (an index of the message list below), `RESULT_COUNT` 20 (the plane copy's change in opaque pixels, signed); `RESULT_BYTES` 24. It is not in `NATIVE_AREA`: TypeScript never reads that area (`layout.json:44`), and writable static data fails the build (`check-module.mjs`, header).
- **The stream table:** handles 1 to `STREAMS_MAX - 1` (`STREAMS_MAX` 4096). Natively, a static array of host pointers in C (native builds may have writable statics). In WebAssembly, an untraced table object of `STREAMS_MAX` words whose payload address is in `HEAP_STREAMS` (header bytes 228 to 231), made by TypeScript with the first stream as the monitor table is (`store.ts:209-226`). Each word holds the reference of a stream's state `byte[]`, or 0. The handle check is: below `STREAMS_MAX`, entry non-zero, and in WebAssembly the entry passes the array check for a `byte[]` of exactly `INFLATE_STATE_BYTES`. Java never sees a handle: `Inflater.address` stays the per-JVM key of `natives/zip.ts`.
- **The state:** `INFLATE_STATE_BYTES` 40960. It holds `struct bdj_stream { z_stream z; uint32_t used; uint32_t nowrap; }`, then zlib's `inflate_state`, then its 32 KiB window, each 8-aligned. `zalloc` hands out from `used`, at most these two pieces; a third request answers `Z_NULL`. `zfree` does nothing. A `_Static_assert` in `streams.c` checks that the sum fits in both builds.
- **When streams ask for a collection:** natively only (`NativeModule.hostStreams`), when the streams open reach `STREAMS_COLLECT_AT` (256) more than were open just after the last collection. In WebAssembly the heap counts the state arrays.
- **Messages:** `RESULT_MESSAGE` 0 is none. 1 to 15 are, in this order: incorrect header check; unknown compression method; invalid window size; invalid block type; invalid stored block lengths; too many length or distance symbols; invalid code lengths set; invalid bit length repeat; invalid code -- missing end-of-block; invalid literal/lengths set; invalid distances set; invalid literal/length code; invalid distance code; invalid distance too far back; incorrect data check. 16 (`INFLATE_MESSAGE_OTHER`) is a text not on the list, which TypeScript turns into an internal `Error` naming it. C finds the index by comparing `strm->msg`'s bytes with its list (its own loop; no libc).
- **How the class library's hooks reach C:** through `NativeTable.helpers`, the way `rectangleIntersection` is reached, but set by the engine instead of the class library: `ClassLibraryHelpers.packPngRow?`, set by the `Jvm` when it has a module. In the other direction, the class library registers `helpers.pixelShifts` (the eight-bit `DirectColorModel` description) as it registers `pixelConverters`.
- **The three modes** (`tests/helpers/bdj-modes.ts`): `typescript` (`native: null`), `loop` (a module, the C loop), `module` (a module, `typescriptThreads: true`); the last two use the C functions. New Java-level test files run every case in all three with `describe.each`. Kernel-level files (C against TypeScript on arrays) run once, on a module. Existing suites run in `typescript` by default and in `loop` under `BDJ_NATIVE=1`.
- **Fixed jar arrays:** two `byte[]` of `JAR_CHUNK_BYTES` (32768) and one raw stream per JVM, made when the first entry is read after `[B` is loaded and held in `jvm.pinned`. Before that, and when any allocation fails, the TypeScript inflate runs.
- **Where a stream's owner comes from:** `Inflater.init(Z)J` is static, so the `Inflater` is first known at its first `inflateBytes`. The C stream (and its state) is opened there, and the entry records the `Inflater`'s reference as its owner then.

## Review Focus

1. **A source and destination that are the same `int[]`, with overlapping rows**, in drawing (all four flip combinations, source rows one above and one below the destination's, and columns shifted by one). Expected: C writes rows and pixels in TypeScript's order, reading each source pixel when it is used. Pinned by Task 5's aliasing test.
2. **An `Inflater` reused after `reset`**, many times and in mid-stream, with a raw and a zlib-wrapped `Inflater` interleaved on one thread, so that zlib's window is never asked for twice and `zalloc`'s two pieces suffice. Expected: 1,000 resets on one `Inflater`, each stream whole and equal to TypeScript's, never `Z_MEM_ERROR`. Pinned by Task 2.
3. **Thousands of streams leaked between collections** (`Inflater`s never ended, as `PNGImageDecoder` leaves them), the stream table filling, and the native threshold. Expected: after a collection no more streams are open than live `Inflater`s; a 4,097th outstanding stream inflates correctly on TypeScript; a fake host-stream module asks for a collection at the 257th. Pinned by Task 3.
4. **A JVM disposed with streams outstanding while another JVM in the same block has its own**, and a JVM whose constructor throws after its jar stream exists. Expected: the second JVM's stream goes on inflating correctly with its handle untouched; the open count drops by exactly the first JVM's streams; the failed constructor leaves the count where it was. Pinned by Task 2.
5. **A forged array reference or a wrapping length handed to an export**: a reference into a `byte[]`'s elements over a header Java wrote there (no start bit), one past `HEAP_TOP`, an `Object[]` where an `int[]` is read, a `boolean[]` where a `byte[]` is, `off = 0x7fffffff, len = 2`, a negative length, a stride that makes the last row wrap, a handle of 0, 4096 or one closed. Expected: each answers its `KERNEL_` code with the block's bytes unchanged (a hash before and after). Pinned by Task 1's hostile table, which every later task extends with its export, in `native-check.c` and in `tests/bdj/native-fuzz.test.ts`.

---

## File structure

- `packages/bdj/native/zlib/`: zlib 1.3.1's `inflate.c`, `inftrees.c`, `inffast.c`, `adler32.c`, `crc32.c`, `zutil.c`, `zlib.h`, `zconf.h`, `zutil.h`, `inflate.h`, `inftrees.h`, `inffast.h`, `inffixed.h`, `crc32.h`, `LICENSE`, `SHA256SUMS`, and `zlib.sh` (`fetch` and `check`).
- `packages/bdj/native/`: `arrays.h` (the array check, the result area), `streams.c` (CRC, Adler, inflate streams), `draw.c` (blend and fill; LGPL-2.1), `pixels.c` (colour models, PNG rows), `plane.c` (the plane copy; LGPL-2.1). All of them are included by `exports.c`; zlib is compiled as its own translation units.
- `packages/bdj/src/jvm/native/kernels.ts`: TypeScript's side of every kernel (argument packing, result reading, the counts of calls C handled and refused). `streams.ts`: the stream table, state arrays, roots, closing, the threshold, and the jar inflater.
- `tests/helpers/bdj-modes.ts`: a JVM in a named mode. `tests/bdj/native-kernels.test.ts`: C against TypeScript, export by export. `tests/bdj/native-natives.test.ts`: Java-level behaviour in the three modes.

---

### Task 1: zlib in the tree and the build; the array check, the result area, CRC and Adler

**Files:** Create `packages/bdj/native/zlib/*` (above), `packages/bdj/native/arrays.h`, `packages/bdj/native/streams.c` (CRC and Adler only for now), `packages/bdj/src/jvm/native/kernels.ts`, `tests/bdj/native-kernels.test.ts`, `tests/helpers/bdj-modes.ts`. Modify `packages/bdj/native/build.sh`, `check-module.mjs`, `exports.c`, `bdj.h`, `NOTICE`, `layout.json` (then `layout.h`, `jvm/native/layout.ts` regenerated), `tools/bdj-native/native-check.sh`, `native-check.c`, `tools/bdj-bench/native-host/run.sh`, `main.swift`, `native-module.ts`, `packages/bdj/src/jvm/native/module.ts`, `jvm.ts` (`Jvm.module`), `natives/intrinsics/png.ts`, `jvm/zip.ts` (export `CRC_TABLE`), `tests/bdj/native-fuzz.test.ts`, `CLAUDE.md`.

**Interfaces.** Produces:
- layout.json: in "heap header", `HEAP_STREAMS` (228, 4) and `HEAP_RESULT` (232, 24). New section "kernel result" (the `RESULT_` fields above). New section "kernels": `KERNEL_OK`, `KERNEL_BAD_ARRAY`, `KERNEL_BAD_RANGE`, `KERNEL_BAD_ARGUMENT`, `KERNEL_BAD_STREAM`, `STREAMS_MAX` 4096, `INFLATE_STATE_BYTES` 40960, `STREAMS_COLLECT_AT` 256, `JAR_CHUNK_BYTES` 32768, `INFLATE_MESSAGE_OTHER` 16. Later tasks add to this section.
- C (`arrays.h`): `static uint32_t bdj_array_span(uint32_t ref, uint32_t element_bytes, int32_t from, int32_t count, uint32_t *at)` answers a `KERNEL_` code; on `KERNEL_OK`, `*at` is the offset of element `from`. `static uint32_t bdj_array_length(uint32_t ref, uint32_t element_bytes, uint32_t *length)` answers the same checks for a whole array. `static void bdj_result(uint32_t field, uint32_t value)`.
- C exports: `int32_t bdj_crc32(uint32_t crc, uint32_t arr, int32_t off, int32_t len)` (zlib's `crc32` over a `byte[]` range into `RESULT_SUM`) and `int32_t bdj_adler32(uint32_t adler, uint32_t arr, int32_t off, int32_t len)` (zlib's `adler32`).
- TypeScript: `NativeModule.crc32(crc, arr, off, len): number` and `.adler32(…): number` (raw codes). In `kernels.ts`: `type KernelName = 'crc32' | 'adler32' | 'inflate' | 'jar' | 'blend' | 'fill' | 'pixels' | 'pngRow' | 'planeCopy'`; `kernelCounts(): { readonly handled: Readonly<Record<KernelName, number>>; readonly refused: Readonly<Record<KernelName, number>> }`; `resetKernelCounts(): void`; `kernelCrc32(m: NativeModule, crc: number, arr: JArray, off: number, len: number): number | null` and `kernelAdler32(…)` (null when refused); `resultWord(field: number): number` (a signed word of the result area). `Jvm.module: NativeModule | undefined` (the module the JVM was made with). `tests/helpers/bdj-modes.ts`: `type KernelMode = 'typescript' | 'loop' | 'module'`; `jvmInMode(mode: KernelMode, opts: Omit<JvmOptions, 'native' | 'typescriptThreads'>): Jvm`. It remakes the heap as `native-differential.test.ts`'s `dropHeap` does, and throws while another JVM is alive.

- [ ] **Step 1: zlib files.** `zlib.sh fetch` downloads `https://zlib.net/fossils/zlib-1.3.1.tar.gz`, checks its SHA-256 (`9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23`), extracts the fourteen source files and `LICENSE` listed above, and writes `SHA256SUMS` from them. `zlib.sh check` compares the committed files with `SHA256SUMS` offline and fails on any difference. Run `fetch` once, then commit its output.
- [ ] **Step 2: the failing check of the build.** Make `check-module.mjs` allow sections 4 (table) and 9 (element). It must allow at most one table, defined by the module and neither imported nor exported, and element segments only into it. Add `bdj_crc32` and `bdj_adler32` to `EXPORTS`. Run `npm run wasm:build:bdj`. Expected failure: `it exports …; expected …` (the exports do not exist yet).
- [ ] **Step 3: the failing tests.** In `native-kernels.test.ts`, on one module, over `byte[]`s made in the heap:
  - `kernelCrc32(m, 0, a, off, len)` equals `jvm/zip.ts` `crc32(view, off, off + len, 0)` and node:zlib's `crc32` for 500 seeded ranges, including length 0, the whole array, and arrays of 1 MiB.
  - The same for `kernelAdler32` against `jvm/zip.ts`'s `adler32`.
  - `kernelCounts().handled.crc32` equals the number of calls made.
  - **The hostile table** (Review Focus 5): each forged argument gives its `KERNEL_` code, and an FNV-1a hash of the block from `HEAP_HEADER_BYTES` to `HEAP_TOP` is the same before and after.

  In `native-fuzz.test.ts`: 10,000 seeded calls whose array references are random offsets within ±64 bytes of real objects, past `HEAP_TOP`, or inside `byte[]` data over a forged header; each answers a refusal or the right sum, and the block's hash is unchanged. In `native-check.c`, a `check_kernels(first)` with the same hostile table natively, also checking `bdj_trace_max` stays inside the block. Run `npx vitest run tests/bdj/native-kernels.test.ts tests/bdj/native-fuzz.test.ts`. Expected: FAIL (no such module methods).
- [ ] **Step 4: implement.** `arrays.h` as in Interfaces. Read the start bit as `bdj_u8(HEAP_STARTS + (ref >> 6)) >> ((ref >> 3) & 7) & 1`, and the class through `OBJECT_CLASS` and `bdj_class_at` (class id 0 or no record: `KERNEL_BAD_ARRAY`). Do the range arithmetic in `int64_t`.

  `streams.c` (LGPL-3.0) includes `zlib/zlib.h` and wraps `crc32`/`adler32`, truncating `uLong` to 32 bits. `exports.c` includes `arrays.h` and `streams.c` after `loop.c`.

  `build.sh` compiles each zlib file to an object with the module's target, feature and `-O2 -std=c11` flags, plus `-DZ_SOLO -DNO_GZIP -Wall -Wframe-larger-than=1024 -Werror=frame-larger-than` (zlib's warnings are reported but do not fail the build; frame size does). It compiles `exports.c` with `-DZ_SOLO -DNO_GZIP` and its own flags as now, and runs `zlib.sh check` first. The three links take the objects; `native-check.sh` and the host's `run.sh` compile the same objects natively.

  `kernels.ts` keeps the counts and reads `HEAP_RESULT` through the store's views. The `update_crc` intrinsic (`natives/intrinsics/png.ts:20-35`) asks `kernelCrc32(jvm.module, ~crc, buf, offset, len)` and answers `~sum`. It does this only when `jvm.module` is set and the class's `crc_table` equals `CRC_TABLE` (exported from `jvm/zip.ts`) word for word (compared each call, 256 words); a refusal or any other case runs today's loop.

  `NOTICE` names zlib 1.3.1 with `zlib/LICENSE`, says there is now a table and elements (zlib calls its allocator through function pointers), and names the two libbluray-derived files to come. `CLAUDE.md`'s WASM constraint gains a sentence: `packages/bdj/native/` holds zlib 1.3.1's inflate side unmodified under its licence, checked by `zlib/zlib.sh check`, and `bdj.wasm` is rebuilt only with `npm run wasm:build:bdj`.
- [ ] **Step 5:** Rebuild twice, `cmp`, run Step 3's tests. Expected: PASS. Run `intrinsics.test.ts`'s `update_crc` cases under `BDJ_NATIVE=1`, with an added assertion that `kernelCounts().handled.crc32 > 0` in that mode. Run the gates.
- [ ] **Step 6:** Commit: `feat(bdj): zlib's inflate side in the C module, with CRC-32 and Adler-32 over Java arrays`.

### Task 2: Inflate streams for `Inflater`

As built, stream state is not a Java `byte[]` in a 4096-entry table: see the design's section 4.3 ("A stream has two parts"), where zlib's structures live in host memory natively and in a 64-slot arena in the heap's header in WebAssembly, with only the window a Java `byte[]`.

**Files:** Create `packages/bdj/src/jvm/native/streams.ts`, `tests/bdj/native-natives.test.ts`. Modify `streams.c`, `exports.c`, `bdj.h`, `layout.json`, `module.ts`, `natives/zip.ts`, `jvm/zip.ts` (messages), `jvm.ts` (`dispose(d)` at `jvm.ts:161` closes the JVM's streams; `Jvm.owner`), `native-check.c`, `native-kernels.test.ts`, `native-fuzz.test.ts`, the seven places of each export.

Why dispose is here and not with the sweep in Task 3: without it, every disposed test JVM's state arrays stay rooted and the suites run out of heap.

**Interfaces.** Consumes Task 1's array check, result area and `KERNEL_` codes. Produces:
- C exports:
  - `int32_t bdj_inflate_open(uint32_t handle, uint32_t state, uint32_t nowrap)`. In WebAssembly, `state` is a `byte[]` of `INFLATE_STATE_BYTES`, the table word must be 0, and the call writes it. Natively, `state` must be 0, and the call takes `INFLATE_STATE_BYTES` from the host's allocator. Either way it runs `inflateInit2` with -15 or 15.
  - `int32_t bdj_inflate(uint32_t handle, uint32_t in, int32_t in_off, int32_t in_len, uint32_t out, int32_t out_off, int32_t out_len)`. Sets `RESULT_IN`, `RESULT_OUT`, `RESULT_SUM`, `RESULT_ZLIB` and `RESULT_MESSAGE`. `in` may be 0 only with `in_len` 0. It inflates with `Z_PARTIAL_FLUSH`.
  - `int32_t bdj_inflate_reset(uint32_t handle)` (`inflateReset`).
  - `int32_t bdj_inflate_close(uint32_t handle)` (`inflateEnd`, the entry cleared, natively the memory given back).
  - Native builds only: `void bdj_stream_memory(void *(*take)(uint32_t bytes), void (*give)(void *))`. Without it, natively every open answers `KERNEL_BAD_STREAM`.
- TypeScript: `NativeModule.inflateOpen(handle, state, nowrap): number`, `.inflate(handle, inArr, inOff, inLen, outArr, outOff, outLen): number`, `.inflateReset(handle): number`, `.inflateClose(handle): number`, `.hostStreams: boolean` (false from `loadNativeModule`, true from `nativeModuleFrom`).
- `streams.ts`:
  - `interface NativeStream { readonly handle: number; readonly owner: object; readonly nowrap: boolean }`
  - `openStream(jvm: Jvm, nowrap: boolean): NativeStream | null`, which allocates the state array, never collects, and answers null when no handle, no room or a refusal.
  - `interface InflateAnswer { code: number; consumed: number; written: number; adler: number; zlib: number; message: string | null }`, one object reused between calls.
  - `streamInflate(s: NativeStream, inArr: JArray | null, inOff: number, inLen: number, outArr: JArray, outOff: number, outLen: number): InflateAnswer`
  - `streamReset(s: NativeStream): void`, `closeStream(s: NativeStream): void`, `closeStreamsOf(owner: object): void`, `openStreamCount(): number`
  - `INFLATE_MESSAGES: readonly string[]`: the fifteen texts, index 1 to 15, also used by `jvm/zip.ts`.
- `Jvm.owner: object` (the disposal token streams are tagged with).

- [ ] **Step 1: the failing tests.** In `native-kernels.test.ts`, C against `ZInflater` (`natives/zip.ts:119-206`) on the same streams:
  - node:zlib `deflateSync` and `deflateRawSync` of seeded data (text, class files from the committed jars, noise, long runs) at levels 0 to 9, fed in input calls of 1, 2, 3, 7, 64, 899, 8192 bytes and whole, against output calls of 1, 899, 8192 bytes and whole. Expected: the same concatenated output, total consumed and final Adler; `finished` by the end.
  - A wrapped header with FDICT set: `RESULT_ZLIB` `Z_NEED_DICT` (2), consumed 2, written 0, adler 1, as `ZInflater` reports; a second call again `Z_NEED_DICT` and consumes nothing.
  - A raw stream's `RESULT_SUM` is 1 throughout.
  - Truncated streams: never `finished`.
  - A seeded corrupt corpus (no committed one exists): 2,000 bit flips, byte substitutions and truncations per seed of the streams above. Expected: the same outcome as `ZInflater` (bytes before the error, then the same message index, or the same clean end).
  - Review Focus 2: 1,000 `reset`s of one stream, mid-stream and after the end, interleaved with a second stream of the other wrap. Each stream whole and equal; never `Z_MEM_ERROR`.
  - Hostile: handles 0, 4096, closed; a state array one byte short; a state array whose `z_stream` Java bytes overwrote (WebAssembly: `KERNEL_BAD_STREAM` from zlib's state check); in and out ranges as in Task 1.

  In `native-natives.test.ts`, in the three modes, an assembled Java method reads a stream through `java.util.zip.Inflater` in chunks and answers the bytes or the exception's class and message. Expected: the same in every mode, and node:zlib's `inflateSync` output for good streams. `kernelCounts().handled.inflate > 0` in `loop` and `module`; `getAdler` equal across modes; `reset` then a second stream equal.

  Review Focus 4: two JVMs in `module` mode, each with an open stream. Dispose the first mid-stream; the second's stream finishes correctly, and `openStreamCount()` drops by exactly one. A JVM whose `bootJars` include an unreadable jar after the first throws in its constructor and leaves `openStreamCount()` unchanged.

  Run both files. Expected: FAIL.
- [ ] **Step 2: the C.** Implement `streams.c` as the Interfaces say. `zalloc(opaque, items, size)` checks `items * size` in 64 bits, rounds up to 8, takes from `used` or answers `Z_NULL`; `opaque` is the state's address.

  `bdj_inflate`, every call:
  1. Run the handle check and the array checks.
  2. Set `next_in`/`avail_in` from `in`'s range and `next_out`/`avail_out` from `out`'s (natively through `bdj_addr`).
  3. For a wrapped stream whose `inflate_state.mode` (zlib's own `inflate.h`, read and never changed) is `DICTID`, answer `Z_NEED_DICT`, consumed 0, adler 1.
  4. For a wrapped stream at `HEAD`, first inflate with `avail_in` capped at `2 - total_in`. If the mode is then `DICTID`, answer `Z_NEED_DICT` with what was consumed and adler 1.
  5. Otherwise inflate the rest with `Z_PARTIAL_FLUSH`.
  6. Write the result: `RESULT_SUM` is `strm->adler` for a wrapped stream, 1 for a raw one. `RESULT_MESSAGE` is the list index of `strm->msg` when the code is `Z_DATA_ERROR`, else 0.

  Natively the table is `static uint8_t *bdj_streams[BDJ_STREAMS_MAX]`. In WebAssembly it is read through `HEAP_STREAMS` (0 there: `KERNEL_BAD_STREAM`). The `_Static_assert` for `INFLATE_STATE_BYTES`. `native-check.c` registers `malloc`/`free` through `bdj_stream_memory` and runs the stream cases natively, with a check that no inflate access falls outside the in, out and state ranges (`bdj_trace_max` for the block; the state outside it).
- [ ] **Step 3: the TypeScript.**
  - `streams.ts`: the table object (made as `store.ts:209-226` makes the monitor table, with its own untraced class), a free list of handles, the state arrays allocated with `allocate(byteArrayId, INFLATE_STATE_BYTES, false)`. A root source added once per heap generation with `addHeapRoots`, yielding the table object and every open state array. `closeStreamsOf` closes every stream with that owner.
  - `natives/zip.ts`: each `Inflater` handle becomes an entry `{ nowrap, at: 0, stream: NativeStream | null, ts: ZInflater | null, adler: 1 }`.
    - `init` makes the entry and nothing else.
    - The first `inflateBytes` records `at = self` and, when `jvm.module` is set, tries `openStream`; on null, `ts` is a new `ZInflater` for the stream's life.
    - `inflateBytes` reads `buf`, `off` and `len` by slot (`perClass`/`slotOf` from `intrinsics/common.ts`), calls `streamInflate` (passing `buf` as null and `len` 0 when `buf` is null), sets `off`, `len`, `finished` (`Z_STREAM_END`) and `needDict` (`Z_NEED_DICT`) by slot, and keeps `adler`.
    - `Z_DATA_ERROR` throws `DataFormatException` with `message`; `Z_MEM_ERROR` throws `OutOfMemoryError`; any refusal or `Z_STREAM_ERROR` throws `InternalError` naming the code (only forged state can cause one).
    - It returns `written`. `getAdler`, `reset` and `end` go to the stream or to `ts`.
  - `jvm.ts` `dispose(d)` calls `closeStreamsOf(d.token)`.
- [ ] **Step 4: zlib's messages in the TypeScript decoder.** `jvm/zip.ts`'s `inflateRaw` and `inflateAll` throw zlib's text at each site, and `ZLIB_MESSAGES` (`natives/zip.ts:100-114`) goes:

  | TypeScript error today | zlib's text |
  |---|---|
  | an over-subscribed or incomplete code-length code | invalid code lengths set |
  | the same in the literal/length table | invalid literal/lengths set |
  | the same in the distance table | invalid distances set |
  | an undecodable literal/length symbol | invalid literal/length code |
  | an undecodable distance symbol | invalid distance code |
  | the rest | as mapped today |

  A difference the corpus finds beyond these is fixed the same way, at that site.
- [ ] **Step 5:** Rebuild twice, `cmp`. Run Step 1's files. Expected: PASS. Run the gates.
- [ ] **Step 6:** Commit: `feat(bdj): Inflater runs on zlib in the C module, one stream per Inflater, with zlib's messages in both modes`.

### Task 3: Streams freed by a collection, and the native threshold

**Files:** Modify `natives/zip.ts`, `streams.ts`, `store.ts`, `native-natives.test.ts`, `native-kernels.test.ts`, `tests/helpers/` (move `intrinsics.test.ts`'s PNG `decode` to `tests/helpers/bdj-png.ts`, and use it from both files).

**Interfaces.** Consumes Task 2's `closeStream`, `openStreamCount` and the entry's `at`. Produces: `store.ts` `askForCollection(): void` (a flag `collectDue()` honours, cleared by `collectNow`); `streams.ts` `streamsSinceCollection(): number`; `natives/zip.ts` registers, per JVM, through `NativeTable.afterSweep` (`natives/index.ts:65`), a hook that drops every entry whose `at` is not live and closes its stream.

- [ ] **Step 1: the failing tests.** In `native-natives.test.ts`, in the three modes:
  - An assembled loop makes 3,000 `Inflater`s, inflates a small zlib stream with each and never calls `end`. After a collection (`collectNow`), `openStreamCount()` is at most 1, and the per-JVM entry map (`openZipStats` gains `inflaters`) has at most 1.
  - 200 PNG decodes through `bdj-png.ts`'s `decode` behave the same.
  - With `STREAMS_MAX - 1` streams outstanding, the next `Inflater` still inflates correctly, through `ZInflater`.

  In `native-kernels.test.ts`: a fake module (`hostStreams: true`, every stream call answering `KERNEL_OK`). After a collection, opening 256 streams leaves `collectDue()` false, and the 257th makes it true. After the next collection, the count starts again from what is still open.

  Run. Expected: FAIL (streams stay open until dispose).
- [ ] **Step 2: implement.** The sweep hook (allocates nothing; `bdj_inflate_close` allocates nothing either). After each sweep, `streams.ts` records the open count. `openStream` calls `askForCollection()` when `module.hostStreams` and the open count reaches the recorded count plus `STREAMS_COLLECT_AT`.
- [ ] **Step 3:** Run Step 1's tests. Expected: PASS. Run the gates.
- [ ] **Step 4:** Commit: `feat(bdj): an Inflater's stream is freed when a collection finds it dead`.

### Task 4: The class library's jars through the C inflate

**Files:** Modify `jvm/zip.ts` (`ZipArchive.read`), `loader.ts` (`ClassPath`, `loader.ts:582-597`), `jvm.ts:219`, `streams.ts`, `packages/bdj/src/jvm/zip.test.ts`, `native-kernels.test.ts`, `docs/superpowers/specs/2026-12-15-bdj-natives-in-c-design.md` (a "Measured as it landed" table in a new section 8).

**Interfaces.** Consumes the stream functions and `kernelCrc32`. Produces:
- `jvm/zip.ts`: `interface EntryInflater { inflate(raw: Uint8Array, size: number): { readonly data: Uint8Array; readonly crc: number } | null }` and `ZipArchive.read(name: string, inflater?: EntryInflater): Uint8Array | null`. With an inflater, a deflated entry goes through it, and a null answer falls to `inflateAll`. The size and CRC checks stay.
- `ClassPath(jars: readonly ZipArchive[], inflater?: EntryInflater)`.
- `streams.ts` `jarInflater(jvm: Jvm): EntryInflater`. Its stream and its two arrays are made at the first read after `[B` is loaded; the arrays are pinned; the stream is closed with the JVM's other streams. `inflate` resets the stream, then copies `raw` through the input array in `JAR_CHUNK_BYTES` pieces, inflating into the output array and taking each piece's CRC with `kernelCrc32` before copying it out. It answers null unless the stream ends cleanly with exactly `size` bytes.

- [ ] **Step 1: the failing tests.** In `native-kernels.test.ts`: for every deflated entry of every jar in `CLASS_LIBRARY_URLS`' files, `jarInflater(jvm).inflate` equals `inflateAll` byte for byte, and its CRC equals the directory's; `kernelCounts().handled.jar` equals the number of entries. A corrupt entry answers null. In `zip.test.ts`: `read` with an inflater answering null equals `read` without one; a CRC mismatch still throws `zip: CRC mismatch in …`. Run. Expected: FAIL.
- [ ] **Step 2: implement.** In the `Jvm` constructor: `new ClassPath(…, this.module ? jarInflater(this) : undefined)`.
- [ ] **Step 3:** Run Step 1's tests. Expected: PASS. Run the gates.
- [ ] **Step 4: measured as it lands.** `ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_A`, then `BDJ_DISC_B`, three runs each, without `PROFILE`, then one with `PROFILE=natives` and one with `PROFILE=link`. Record in the spec's section 8: Java to the first playlist call, `Inflater.inflateBytes`' and `update_crc`'s own times, and the boot jars' read time. A disc that is absent is recorded as not measured.
- [ ] **Step 5:** Commit: `feat(bdj): the class library's jars are inflated by zlib in the C module`.

### Task 5: Drawing in C

**Files:** Create `packages/bdj/native/draw.c`. Modify `exports.c`, `bdj.h`, `layout.json`, `module.ts`, `kernels.ts`, `natives/intrinsics/graphics.ts`, `packages/bdj/NOTICE`, `scripts/licence-check.sh`, `native-check.c`, `native-kernels.test.ts`, `native-fuzz.test.ts`, `intrinsics.test.ts`, the spec's section 8.

**Interfaces.** Consumes the array check. Produces:
- layout.json "kernels": `BLEND_SRC` 2, `BLEND_SRC_OVER` 3, `BLEND_XOR` 4, `BLEND_FLIP_X` 256.
- C exports:
  - `int32_t bdj_blend(uint32_t dst, int32_t dst_at, int32_t dst_step, uint32_t src, int32_t src_at, int32_t src_step, int32_t width, int32_t height, uint32_t op, uint32_t extra_alpha_bits, int32_t xor_value)`. Row k (0 to height - 1) writes `dst[dst_at + k*dst_step …]` from `src[src_at + k*src_step …]`. `op` is `BLEND_SRC`, `BLEND_SRC_OVER` or `BLEND_XOR`, plus `BLEND_FLIP_X`. Every row's two ranges are checked first, as the first and last rows in 64 bits.
  - `int32_t bdj_fill(uint32_t dst, int32_t at, int32_t length, uint32_t op, int32_t colour)`. `BLEND_SRC` sets, `BLEND_SRC_OVER` blends, `BLEND_XOR` xors; `colour` is already composited.
- TypeScript: `NativeModule.blend(…)` and `.fill(…)` (raw codes). In `kernels.ts`: `kernelBlend(m: NativeModule, dst: JArray, dstAt: number, dstStep: number, src: JArray, srcAt: number, srcStep: number, width: number, height: number, op: number, extraAlpha: number, xor: number): boolean` and `kernelFill(m: NativeModule, dst: JArray, at: number, length: number, op: number, colour: number): boolean`. Each converts a float to its bits and answers false when refused.

- [ ] **Step 1: the failing tests.** In `native-kernels.test.ts`, C against `graphics.ts`'s `alphaBlend` and `applyComposite`, which `kernels.ts` re-exports for the test:
  - Every source alpha 0 to 255 against every destination alpha 0 to 255, with seeded colours, under `BLEND_SRC_OVER` and `BLEND_SRC`, for extra alphas 1.0, 0.0, 0.5, `0x3f7fffff`'s float, NaN, -1.0 and 3.0.
  - `BLEND_XOR`.
  - Every flip, and widths 1 to 70.
  - **Review Focus 1:** `dst === src`, with destination rows one above and one below the source's, columns offset by ±1, and all four flips. Expected: arrays equal to a TypeScript loop written exactly as `spanPixels` draws (`graphics.ts:211-228`) in TypeScript's row order.
  - `bdj_fill` for each op.
  - The hostile table gains both exports (a stride that wraps on the last row; a `height` of 2^30).

  In `intrinsics.test.ts`: `drawImageN` and `drawSpanN` cases under `BDJ_NATIVE=1` assert `kernelCounts().handled.blend > 0` and `handled.fill > 0`. Run. Expected: FAIL.
- [ ] **Step 2: the C.** `draw.c` carries `SPDX-License-Identifier: LGPL-2.1-or-later` with "Derived from libbluray, src/libbluray/bdj/java/java/awt/BDGraphicsBase.java", libbluray's two copyright lines as in `graphics.ts:7-10`, and "Modified for Seikou (2026)". The blend, with every value `uint32_t` (signed shifts are undefined in C) and no other float operation:

  ```c
  static inline uint32_t composite(uint32_t rgb, float extra) {
    float a = (float)(rgb >> 24) * extra;          /* Math.fround(Math.fround(A) * extraAlpha) */
    return ((uint32_t)java_d2i((double)a) << 24) | (rgb & 0x00ffffffu);  /* java_d2i: loop.c, same unit */
  }
  ```

  `alphaBlend` is `graphics.ts:64-83` line for line in `uint32_t`. Rows are written in order k = 0 to height - 1, and in each row i = 0 to width - 1 writes `dst[row + i]`, or `dst[row + width - 1 - i]` with `BLEND_FLIP_X`, reading `src[srow + i]` at that moment.
- [ ] **Step 3: the TypeScript.**
  - `drawSpanColor` (`graphics.ts:113-158`): with `jvm.module` set, `SRC`, `SRC_OVER` and XOR go to `kernelFill` with the colour `applyComposite` gives (or `value ^ rgb`); `CLEAR`, unknown rules and refusals stay as now.
  - `drawImage` (`graphics.ts:280-317`) with `jvm.module` set:
    1. Read `clip`, `backBuffer`, `dirty` (with `canAddDirty`), and the XOR value or rule and extra alpha once.
    2. Unless the rule is `SRC`, `SRC_OVER` or XOR, take today's path.
    3. Call `intersect(jvm, clip, x, top, dw, dh)` once (false: today's path, which declines).
    4. The call is **whole** when all of these hold:
       - the span R has positive width and height and R.x, R.y ≥ 0;
       - x, top, dw, dh, x + dw and top + dh are exact in int range (as doubles);
       - for rows 0 and dh - 1, `from` ≥ 0 and `from + dw` ≤ the source's length (so no row clamps);
       - for R's first and last rows, `y * width + R.x` ≥ 0 and that plus R.width ≤ the back buffer's length.
    5. If whole, TypeScript calls `kernelBlend` once:
       - without flipY, the first drawn row is r0 = R.y - top, with `dstStep = width`;
       - with flipY, r0 = top + dh - R.y - R.height, starting at y = R.y + R.height - 1, with `dstStep = -width`;
       - `srcAt = stride * (r0 + sy) + sx + (R.x - x)`, `srcStep = stride`, `dstAt = y0 * width + R.x`.
       
       Then `addDirty(dirty, R)` once and return 1. Rows outside R draw nothing in TypeScript either.
    6. Otherwise, or on a refusal, take today's dry pass and draw.
- [ ] **Step 4: licences.** In `packages/bdj/NOTICE`, under libbluray's derived files: `native/draw.c from src/libbluray/bdj/java/java/awt/BDGraphicsBase.java (alphaBlend, applyComposite, drawSpanN)`. `scripts/licence-check.sh` `derived()` (lines 51-58) accepts `.c` as well as `.ts` paths. A path starting with `native/` is taken from the package root (the base's parent), every other path from `src/`. Run `npm run licence-check` before `draw.c` has its header (expected: `… does not carry LGPL-2.1-or-later`), then after (expected: ok).
- [ ] **Step 5:** Rebuild twice, `cmp`. Run Step 1's tests and `intrinsics.test.ts` in both modes. Expected: PASS. Run the gates, then the plane-hash goldens (`npx vitest run tests/bdj/bdj-menu.test.ts tests/bdj/bdj-trace.test.ts`) in both modes, unchanged.
- [ ] **Step 6: measured as it lands.** As in Task 4, with `drawImageN`'s and `drawSpanN`'s own times. Record in section 8.
- [ ] **Step 7:** Commit: `feat(bdj): BD-J's image and span drawing blend in the C module`.

### Task 6: Pixels through a colour model, and PNG rows

**Files:** Create `packages/bdj/native/pixels.c`. Modify `exports.c`, `bdj.h`, `layout.json`, `module.ts`, `kernels.ts`, `natives/intrinsics/common.ts` (`ClassLibraryHelpers`), `natives/intrinsics/color-model.ts`, `natives/intrinsics/image.ts`, `jvm.ts` (sets `helpers.packPngRow`), `packages/bdj-classlib/intrinsics/color-model.ts`, `index.ts`, `png-rows.ts`, `native-check.c`, `native-kernels.test.ts`, `native-fuzz.test.ts`, `intrinsics.test.ts`, the spec's section 8.

**Interfaces.** Consumes the array check and `Jvm.module`. Produces:
- layout.json "kernels": `PIXELS_BYTES` 1 (flag: the pixels are a `byte[]`, taken `& 0xff`); `PIXELS_NO_ALPHA` 255 (an alpha shift meaning alpha 255); `PNG_ROW_RGBA` 70, `PNG_ROW_RGB` 66, `PNG_ROW_BYTES` 8.
- C exports:
  - `int32_t bdj_pixels_direct(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t shifts, uint32_t flags)`. `shifts` = red | green << 8 | blue << 16 | alpha << 24, each a shift from 0 to 24 or `PIXELS_NO_ALPHA` for alpha. Each pixel becomes `a << 24 | ((p >> r) & 255) << 16 | ((p >> g) & 255) << 8 | ((p >> b) & 255)`, with `a = (p >> alpha) & 255`, or 255 for `PIXELS_NO_ALPHA`.
  - `int32_t bdj_pixels_indexed(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t table, int32_t mask, uint32_t flags)`: `table[p & mask]`; `mask` must be at least 0 and below the table's length.
  - `int32_t bdj_png_row(uint32_t kind, uint32_t row, int32_t spos, uint32_t out, int32_t at, int32_t col_inc, int32_t count, int32_t transparent)`, written from the PNG specification. Pixel k writes `out[at + k*col_inc]` from `row[spos + k*step]`, with step 4, 3 or 1:
    - RGBA: `A << 24 | R << 16 | G << 8 | B`;
    - RGB: `R << 16 | G << 8 | B`, with `0xff000000` added unless it equals `transparent`;
    - BYTES: the byte.
- TypeScript:
  - `NativeModule.pixelsDirect(…)`, `.pixelsIndexed(…)`, `.pngRow(…)`.
  - In `kernels.ts`: `kernelPixelsDirect(m, dst, dstAt, src, srcAt, count, shifts: number, bytes: boolean): boolean`, `kernelPixelsIndexed(m, dst, dstAt, src, srcAt, count, table: JArray, mask: number, bytes: boolean): boolean`, and `kernelPngRow(m, kind, row, spos, out, at, colInc, count, transparent): boolean`.
  - `ClassLibraryHelpers.pixelShifts: Map<string, (cm: JObject) => number | null>` (the packed shifts, or null).
  - `ClassLibraryHelpers.packPngRow?: (kind: number, row: JArray, spos: number, out: JArray, at: number, colInc: number, count: number, transparent: number) => boolean`.
  - `color-model.ts` `pixelKernel(helpers: ClassLibraryHelpers, cm: JObject): { readonly kind: 'direct'; readonly shifts: number } | { readonly kind: 'indexed'; readonly table: JArray; readonly mask: number } | null`, through `getRGBClass` as `pixelToRGB` (`color-model.ts:44-48`) selects.
  - bdj-classlib `directShifts(cm: JObject): number | null`. It answers only when `is_sRGB` is set, `isAlphaPremultiplied` is clear, and every component used (the alpha only when `supportsAlpha`) has `maskArray[i] === (0xff << maskOffsets[i]) | 0` with `0 ≤ maskOffsets[i] ≤ 24` and `scaleFactors[i] === 1`. It is registered as `helpers.pixelShifts.set('java/awt/image/DirectColorModel', directShifts)`.

- [ ] **Step 1: the failing tests.** In `native-kernels.test.ts`:
  - `bdj_pixels_direct` against `directRGB` (bdj-classlib) for every shift arrangement a 32-bit `DirectColorModel` with byte masks can have, with and without alpha, on 10,000 seeded pixels from `int[]` and `byte[]`.
  - `bdj_pixels_indexed` against `rgb[p & mask]` for masks 0, 1, 255 and the table's length - 1.
  - `bdj_png_row` against `produceRow`'s cases 70, 66 and the depth-8 byte path, for `col_inc` 1, 2, 4 and 8 and transparent values -1, 0 and the pixel itself.
  - The hostile table gains the three exports.

  In `intrinsics.test.ts`: under `BDJ_NATIVE=1`, `setPixels` (`:608`) and the PNG section (`:921`) assert `handled.pixels > 0` and `handled.pngRow > 0`. A premultiplied, scaled or non-sRGB model and 16-bit PNGs assert those counts unchanged (they stay in TypeScript).

  Run. Expected: FAIL.
- [ ] **Step 2: the C.** `pixels.c` is LGPL-3.0-or-later. Its header says it is written from `DirectColorModel.getRGB`'s specified behaviour and the PNG specification, not from the class library's code.
- [ ] **Step 3: the TypeScript.**
  - `setPixelsHook` (`image.ts:29-69`): after its bounds loop, with `jvm.module` and `pixelKernel(...)` not null, each row's `[X, xEnd)` goes to `kernelPixelsDirect` or `kernelPixelsIndexed`, with the loop's own `X`/`Y` stepping, so locals 9 and 10 are left as now. A refusal on the first row falls to today's closure for all rows; a refusal on a later row is an internal `Error` (TypeScript checked every row).
  - `produceRow` (`png-rows.ts:48-163`): after its bounds checks, for type 70, type 66 and the depth-8 byte path, `helpers.packPngRow?.(…)` with `count = n`. When it answers true, `col += n * colInc`, `spos += n * step`, and for type 66 local 31 is `out[lastCol + rowOffset]` (the last pixel written). Locals 32 and 33 are unchanged; exit to 1702.
  - The `Jvm` sets `helpers.packPngRow` from `kernelPngRow` when it has a module.
- [ ] **Step 4:** Rebuild twice, `cmp`. Run Step 1's tests. Expected: PASS. Run the gates and the goldens of Task 5's Step 5.
- [ ] **Step 5: measured as it lands.** As in Task 4, with the `setPixels` and `produceImage` hooks' own times. Record in section 8.
- [ ] **Step 6:** Commit: `feat(bdj): decoded images are converted and PNG rows packed in the C module`.

### Task 7: The plane copy for native hosts

**Files:** Create `packages/bdj/native/plane.c`. Modify `exports.c`, `bdj.h`, `module.ts`, `kernels.ts`, `environment.ts` (`heapModule`), `graphics-plane.ts`, `host.ts` (`BdjHost.updateGraphic`, `:129`; `RecordingHost`, `:364`), `worker-host.ts:134-137`, `natives/libbluray.ts:356-365`, `packages/engine/src/bdj-types.ts:229,437` (plane type), `packages/bdj/NOTICE`, `tools/bdj-bench/native-host/main.swift`, `native-module.ts`, `disc-bench.ts`, `native-check.c`, `native-kernels.test.ts`, `native-fuzz.test.ts`, a test beside `graphics-plane.ts`.

**Interfaces.** Consumes the array check and `RESULT_COUNT`. Produces:
- C export `int32_t bdj_plane_copy(uint32_t *plane, int32_t plane_width, int32_t plane_height, uint32_t src, int32_t stride, int32_t x0, int32_t y0, int32_t x1, int32_t y1)`. The rectangle is inclusive, already clipped, and must lie in the plane (`KERNEL_BAD_ARGUMENT` otherwise). Rows y0 to y1: `s = y * stride + x0` in 64 bits; the copy stops at the first row whose `[s, s + n)` leaves `src`, as `graphics-plane.ts:135` does. The change in opaque pixels goes to `RESULT_COUNT`. It is exported in both builds: in WebAssembly only so that tests compare it with TypeScript (the player's module offers no member for it).
- TypeScript:
  - `interface PlaneCopy { readonly buffer: ArrayBufferLike; copy(src: number, stride: number, x0: number, y0: number, x1: number, y1: number): number }` and `NativeModule.planeCopy?: PlaneCopy`, set only by `nativeModuleFrom` given a plane.
  - `WasmNativeModule.planeCopyAt(plane: number, planeWidth: number, planeHeight: number, src: number, stride: number, x0: number, y0: number, x1: number, y1: number): number` (tests).
  - `nativeModuleFrom(exports, buffer, plane?: PlaneCopy)`.
  - `kernels.ts` `planeRowsCopy(m: NativeModule | undefined, planeBuffer: ArrayBufferLike, src: number): PlaneRowsCopy | undefined`, with `type PlaneRowsCopy = (stride: number, x0: number, y0: number, x1: number, y1: number) => number | null`. It is defined only when `m.planeCopy.buffer === planeBuffer`; null on a refusal.
  - `environment.ts` `heapModule(): NativeModule | undefined`.
  - `GraphicsPlaneWriter.draw(argb, stride, x0, y0, x1, y1, copy?: PlaneRowsCopy)` and `updateGraphic(plane, width, height, argb, x0, y0, x1, y1, copy?: PlaneRowsCopy)`.
  - `BdjHost.updateGraphic(width, height, argb, x0, y0, x1, y1, ref?: number)`.
  - `PlaneViews`, `GraphicsPlaneWriter` and `GraphicsPlaneReader` take `ArrayBufferLike`. The lock's `Atomics.wait` is never reached on one thread, where a native host's plain `ArrayBuffer` is used. `createGraphicsPlane` is split so that `initGraphicsPlane(buffer: ArrayBufferLike): void` writes the header defaults into a buffer a host made, with `PLANE_LAYOUT = { headerBytes, width, height }` exported.
- Host (`main.swift`): `plane_open(headerBytes, width, height): ArrayBuffer` maps the plane's memory once, as `open` maps the block's. `plane_copy(src, stride, x0, y0, x1, y1): number` calls `bdj_plane_copy` on that plane's pixels.

- [ ] **Step 1: the failing tests.**
  - In `native-kernels.test.ts`: `planeCopyAt` over a 1920 × 1080 `int[]` standing in for the plane, against `GraphicsPlaneWriter.draw` over `createGraphicsPlane()`. Use 300 seeded rectangles and strides (including the full plane, a source too short so the copy stops mid-rectangle, a negative stride, and alpha changes both ways). Expected: the same pixels and the same opaque change.
  - In `graphics-plane`'s test: `draw` with a `copy` answering a count uses it and leaves the pixels to it; with `copy` answering null it runs the TypeScript loop.
  - `native-check.c` runs the same comparison natively against a C restatement of `draw`'s loop, plus the hostile cases (a rectangle past the plane, a forged `src`).

  Run. Expected: FAIL.
- [ ] **Step 2: the C.** `plane.c`, LGPL-2.1-or-later, "Derived from libbluray, src/libbluray/bdj/native/org_videolan_Libbluray.c (_updateGraphic)", with libbluray's copyright lines as in `graphics-plane.ts`'s header. NOTICE entry: `native/plane.c from src/libbluray/bdj/native/org_videolan_Libbluray.c (_updateGraphic), through graphics-plane.ts`.
- [ ] **Step 3: the TypeScript and the host.**
  - `libbluray.ts` passes the array's reference as `ref`.
  - `WorkerBdjHost.updateGraphic` passes `planeRowsCopy(heapModule(), this.opts.plane.buffer, ref)` to `updateGraphic` when `ref` is given; `draw` runs the copy inside its `held` section and adds the count to `OPAQUE`.
  - `native-module.ts` `hostModule` opens the plane (`n.plane_open(...)`), runs `initGraphicsPlane` on it, and gives it to `nativeModuleFrom` with `n.plane_copy`.
  - `disc-bench.ts` (ENGINE=c) hands the Player a provider whose `createGraphicsPlane` answers a `GraphicsPlaneReader` over that buffer.
- [ ] **Step 4:** Rebuild twice, `cmp`. Run Step 1's tests, then `ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B` once, checking that the printed plane hashes at `settled` equal an `ENGINE=ts` run's. Run the gates.
- [ ] **Step 5:** Commit: `feat(bdj): a native host copies Java's back buffer into the graphics plane in C`.

### Task 8: Key sequences on the host, and the measurements against the design's goals

**Files:** Modify `tools/bdj-bench/native-host/disc-bench.ts`, `run.sh` (usage text), `docs/superpowers/specs/2026-12-15-bdj-natives-in-c-design.md` (status, section 8), `docs/known-issues.md` (what stays in TypeScript and why).

**Interfaces.** Consumes everything above. Produces: `KEY=a,b,c` runs each key in turn once the plane has been still 1.5 s, and the result's `changes` is an array, one entry per key (`key`, `javaMs`, `flushes`, and with `PROFILE=natives` each native's own time between the key and the plane going still). A single key gives a one-entry array, and `change` stays the first entry for older readers.

- [ ] **Step 1:** Implement the sequence and run `KEY=right,ok,left ENGINE=c sh tools/bdj-bench/native-host/run.sh disc BDJ_DISC_B` once. Expected: three entries, the second with 14 or more flushes.
- [ ] **Step 2: measure.** Three runs each, without `PROFILE`, all on the C loop (`ENGINE=c`):
  - BDJ_DISC_B with `KEY=right,ok,left`;
  - BDJ_DISC_A with `KEY=right,ok,up`;
  - each disc without a key, for start-up.

  Take medians:
  - goal 1: B's `ok` change, Java at most 1.0 s;
  - goal 2: A's `ok` and `up` changes, Java at most 0.15 s each;
  - goal 3: Java to the first playlist call, at most 3.5 s (A) and 2.0 s (B);
  - goal 5: the two benchmarks against the figures before Task 1, plus `npx tsx tests/bdj/bench-startup.ts` in Node in both modes.

  Then one `PROFILE=natives` run of each sequence, for each item's new cost.
- [ ] **Step 3: the rule.** If any goal is missed, stop: record the figures and the profiled run's top items in section 8, commit the bench change and the figures alone (`test(bdj): …`), and report to the owner before anything else.
- [ ] **Step 4:** Otherwise record every figure in section 8, beside the design's section 1 table. Set the spec's status to built. Add `docs/known-issues.md` entries for the cases that stay in TypeScript (other colour models and depths, `CLEAR`, uneven rows, browsers' plane) and for the C module still being off in browsers. No `CHANGELOG.md` line: nothing reaches people until the C module is switched on.
- [ ] **Step 5:** Run the gates. Commit: `test(bdj): menu changes measured key by key on the native host, against the design's goals`.

---

## Self-review

- Every design section has a task: 4.1 throughout; 4.2 in Task 1 (`arrays.h`) and every export's checks; 4.3 drawing (Task 5), pixels and PNG rows (Task 6), CRC and Adler (Task 1), inflate (Tasks 2 and 3), jars (Task 4), the plane (Task 7); 4.4 (Task 1); 4.5 tests in each task, measurements in Task 8; 5 (task order); 6 (exactness, Task 5's exhaustive pairs; zlib's state, Tasks 2 and 3).
- The names in each task's Interfaces are the names used by the tasks that consume them: `kernelCounts`, `bdj_array_span`, `HEAP_RESULT`/`RESULT_*`, `openStream`/`closeStreamsOf`, `Jvm.module`/`Jvm.owner`, `helpers.packPngRow`/`pixelShifts`, `PlaneCopy`/`PlaneRowsCopy`.
- Each Review Focus item has its test in a named task: 1 → 5, 2 → 2, 3 → 3, 4 → 2, 5 → 1 (extended by 2, 5, 6, 7).
- No disc is named but by its alias.
