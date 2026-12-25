# BD-J image rows finished inside the C loop

Status: step 1 built for a `DirectColorModel` and measured (section 6). Not built: the `IndexColorModel` case (no disc measured sends one through `setPixels`) and step 2, the PNG decoder's row loop, which was dropped: its loop does not fit a generic row description (section 6). Two byte loops of the class library (`readUTF`'s run of one-byte characters, `String(byte[], int, int, int)`) have generic twins (section 6).

## 1. Why

Where JavaScript has no JIT, every trip out of the C loop costs far more than the work it carries. A PNG image is
decoded by the class library one row at a time, and each row leaves the C loop twice: once at the row loop of
`PNGImageDecoder.produceImage` and once at the copy loop of `BDImageConsumer.setPixels`. Both are loop hooks: the
goto of a known loop is replaced, the loop exits (`EXIT_HOOK`), TypeScript reads the frame's locals, calls a C kernel
for the row (`bdj_png_row`, `bdj_pixels_direct` or `bdj_pixels_indexed`), sets the locals and the pc, and the loop is
entered again. The kernels are already C; only the trip around them is JavaScript.

Measured by the C loop's own exit timers (`change.keys` of the disc bench, timed in C):

| BDJ_DISC_B, the change after `ok` | Mac, JIT off | Apple TV |
|---|---|---|
| Java in the change | 686 ms | 1,055 ms |
| `produceImage` hook, 3,346 exits | 37 ms (11 µs each) | |
| `setPixels` hook, 3,346 exits | 28 ms (8 µs each) | |
| Both hooks | 65 ms | 220 ms (6,696 exits, 33 µs each) |

At start-up the same hooks are 126 ms (BDJ_DISC_A) and 307 ms (BDJ_DISC_B) on the television.

The kernels' own work is inside these figures and stays. Timed in the host around each kernel call (the C clock,
the same run of the change on the Mac): `bdj_pixels_direct` 5.7 ms over 3,442 calls (1.7 µs a row) and `bdj_png_row`
3.4 ms (1.0 µs a row), 9 ms of the hooks' 64 ms. So the trip is about 86% of a hook's time: 22 ms of `setPixels` and
33 ms of `produceImage` on the Mac, 8% of the change's Java together. If the television keeps that share, both hooks
are worth up to 0.19 s of this change there and `setPixels` alone about 0.08 s; that share is not measured on the
television. A disc's Java time varies by 5 to 10% from run to run, so the gain is read from the `HOOK` exits' own
time, not from the total.

## 2. Goal, and what is not one

Goal: a row of an image the kernels already take is finished without leaving the C loop, with the same pixels, the
same locals and the same pc as the TypeScript hook leaves.

Not goals: decoding a PNG outside Java (the class library's decoder keeps running; its row loop still runs as
bytecode); JPEG; colour models and PNG types the kernels do not take (they leave to TypeScript as now); any change
in browsers, where the C module is off; the frame rate of a menu's animation, which is the disc's own pace.

A failure even if faster: a row that differs in any pixel, or a hook served in C that accepts a frame the TypeScript
hook would decline; C that knows the class library's decoder (its fields, its locals) other than through parameters
written for it; code derived from OpenJDK in the LGPL module.

## 3. Approaches

1. **Serve the hook in C, under the C calls' convention** (chosen). At the hooked goto the loop calls a C function
   over the frame's locals. It answers as a C call does: *done* (locals and pc set, the loop goes on), *run the
   bytecode* (the original goto is taken) or *leave* (`EXIT_HOOK`, TypeScript runs the hook as now). What a C call
   may assume and must test (the C calls design, 5.2) holds unchanged: every reference, class, index and length is
   tested; nothing throws, blocks or allocates; work is charged to the slice's budget.
2. **Make the trip cheaper in TypeScript.** The last stage did this for native calls and removed 4% of the trip.
   Not worth another stage.
3. **Decode the whole image in one call**, replacing the class library's decoder. The largest gain (the inflate,
   filter and CRC calls go too), but a second PNG decoder to keep in step with Java's results, and the row callbacks
   a disc's own `ImageConsumer` may observe would have to be reproduced. Refused before, for the same reasons.

## 4. Design

**A hook's C twin.** A loop hook may name a C function by number, as a method names a C call. The hook's entry in
the class's code keeps opcode word 0xcb; the method's record gains the hook's number and its parameters are written
per JVM when the classes are linked (the mechanism of `waitingCCalls`), so the hook has number 0, and leaves, until
they are complete. `tables.ts` writes them; closing a JVM clears them.

**Step 1: `BDImageConsumer.setPixels`**, both overloads. Its TypeScript derives from libbluray, so its C twin goes
beside `draw.c` under LGPL-2.1-or-later with its porting line and its entry in the `NOTICE`. The twin reads locals 0
to 10 as the hook does, tests the receiver, the back buffer, the pixels array and the colour model, and repeats the
hook's bounds loop over every remaining row before writing anything. It serves the two models the kernels take: a
`DirectColorModel` that passes the test `C_CALL_DIRECT_GET_RGB` already makes (its parameters are reused), and an
`IndexColorModel` whose table is read through parameters of its own, when the tests the TypeScript makes of it
(`pixelKernel`) can be made in C from the object's fields. Any other model, or a test that cannot be made in C, is
*leave*. The rows are converted by the existing kernels' inner loops, called directly.

**Step 2: the row loop of `PNGImageDecoder.produceImage`**, only if step 1 measures as expected and the owner rules
on its licence question. The TypeScript hook is in `bdj-classlib` (GPL with the Classpath exception, derived from
OpenJDK), and C must not learn the decoder from it. The twin would be a generic row packer: the class library's
side writes, as parameters, which local holds the row, the output array, the positions and steps, and which kind of
row it is, and C packs a row described that way with `bdj_png_row`'s loop, knowing nothing of the class. Whether
those parameters can be written without the C becoming a derivative of the hook is the owner's call.

**Proof.**
- A differential test per twin: the same frames through the C twin and the TypeScript hook, word for word in the
  back buffer and the locals, over generated cases (every model kind, both pixel types, negative and overflowing
  offsets, a null array, a `boolean[]`, a subclass of the model that overrides `getRGB`, a first column mid-row).
  Each refusal case is watched to *leave* and then answer as the TypeScript does.
- `tests/bdj` in all four modes, and `BDJ_GC_STRESS=1` on the native variant.
- Both local discs' plane hashes equal before and after, at start-up and after the keys.
- Sizing by the bench's own exit counts and times: the `HOOK` exits for the method fall to those that *leave*, and
  the change's Java time falls by what the exits cost less the kernels' work. Each step is measured on both discs
  before the next; a step that does not show on a disc is taken out.
- The library check's `--native` variant, the owner's to run.

## 5. Left to the builder

The hook numbers and parameter names in `layout.json`; whether a hook's twin shares the C calls' dispatch table or
has its own; how the count of rows served is printed by the bench (beside `cCalls`).

## 6. Built and measured

**What was built.** `BDImageConsumer.setPixels`'s copy loop is finished inside the C loop for a `DirectColorModel` (`packages/bdj/native/consumer.c`, derived from libbluray's `BDImageConsumer`). The loop asks the twin at the hooked goto (`c_hook` in `loop.c`); anything the twin does not take is left, with nothing written, to the TypeScript hook as before.

**How it differs from section 4.** The twin is a C call by number (`C_CALL_SET_PIXELS_INTS`, `C_CALL_SET_PIXELS_BYTES`): it uses the method's existing `METHOD_C_CALL` and `METHOD_C_PARAMS` words, the calls' parameter tables and their counters, so the method record did not grow and no export was added. A hooked method has bytecode and no intrinsic, so no call site reads its number. The model test is `direct_shifts` in `calls.c`, shared with `DirectColorModel.getRGB`'s own call, and the rows go through `bdj_pixels_direct`. One answer converts at most 65,536 rows and 2^26 pixels; more is left to TypeScript.

**Tests.** `tests/bdj/hook-twins.test.ts` runs the real `setPixels`, both overloads, on the TypeScript interpreter and on the C loop over 326 cases and compares the outcome, the back buffer and the pixels word for word; it also counts the twin's answers: done for a plain `DirectColorModel`'s rows, never for a subclass, a premultiplied or index model, a `boolean[]`, or a call that throws.

**Measured** (Mac, JavaScriptCore with the JIT off, the native host, against the commit before; exits timed in C):

| | Before | After |
|---|---|---|
| Disc B, change after `ok`: `setPixels` hook exits | 3,346 (27.8 ms) | 0 |
| Disc B, change after `ok`: all hook exits | 10,434 (79 to 82 ms) | 7,088 (51 to 53 ms) |
| Disc B, change after `ok`: Java | 680 to 684 ms | 657 to 673 ms |
| Disc A, start-up: `setPixels` hook exits | 3,041 (26.3 ms) | 0 |
| Disc A, start-up: all hook exits | 23,447 (137 ms) | 20,406 (106 ms) |
| Disc A, start-up: Java | 1,693 ms | 1,668 to 1,695 ms |

The planes' hashes are equal on both discs. The exits' time fell by what the measurement before the build said the trip was worth (about 28 ms); the Java total fell by less (about 17 ms on disc B, 2.5%) and on disc A the fall is inside the run-to-run noise. Not measured on the TV.

**What the same runs show next.** The hook exits left are, by time: the PNG decoder's row loop (step 2: 37 ms in disc B's change, 35 ms in disc A's start-up), then loops that are not images at all: `DataInputStream.readUTF` (38 ms of disc B's start-up, 23 ms of A's), `ManifestDigester.findSection` (33 ms and 27 ms, 9 ms in the change) and `String.<init>([BIII)` (21 ms and 16 ms). Those three are the class library's own loops over byte arrays and would take twins under this convention with no licence question beyond the one their TypeScript hooks already answer.

**Step 2 was dropped.** The owner allowed a twin written from the PNG specification alone, as a generic row packer. A worker who may read the class library, and who never opens the C module, then checked the decoder's row hook against that description and reported only interface-level facts. It does not fit: the loop's bound is read from an object's field and not from a local; the kind of row is chosen as the loop runs, from a local and from whether an output array is null; the body tests and branches; and its one counter moves by a step held in a local and also gives the output position. A description wide enough to carry all of that would restate the decoder's loop, which is what C must not learn. The gain given up is the 37 ms and 35 ms above. The three byte-array loops were checked the same way, next.

**Two byte loops, built as generic twins (`runs.c`).** The same worker reported each of the three hooks against templates that name only locals and constants. Two fit, and each has a twin that knows its loop from a parameter table alone (which locals hold the byte[], the char[], the counters and the limit, and the pc after the loop), written from that description:

- `C_CALL_BYTE_RUN`, tabled for the run of one-byte characters in `DataInputStream.readUTF(DataInput)`: `while (index < limit && (src[index] & 0xff) <= max) dst[at++] = (char) (src[index++] & 0xff)`.
- `C_CALL_BYTES_WIDEN`, tabled for the byte loop of `String(byte[], int, int, int)` with no high byte: `while (count-- > 0) dst[count] = (char) (src[count + offset] & 0xff)`.

Each is taken only when every index the whole loop can use is inside its array, and otherwise leaves with nothing written. The numbers in their tables (`tables.ts`) are local slots and pcs of the class library's bytecode. `tests/bdj/byte-run-twins.test.ts` compares both with the TypeScript interpreter.

`ManifestDigester.findSection` does not fit: its array is read from a field on every turn and a second local is written when bytes are skipped, so a template for it would describe that one method. It stays in TypeScript.
