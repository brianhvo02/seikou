# BD-J's heavy natives in C

Status: built (2026-12-16; every goal of section 2 met, measured in section 8). It follows `2026-12-14-bdj-native-interpreter-design.md` (the C loop), whose section 10
holds the measurements this design starts from.

## 1. Why

The C loop made bytecode cheap where JavaScript has no JIT, and a real disc barely noticed: on the Mac host with the
JIT off, a disc's Java start-up is 1.26 and 1.59 times faster, because the time is not in bytecode. It is in a few
native methods and loop hooks whose work is still JavaScript. Measured on the two local discs (Mac host, JIT off, C
loop; an Apple TV is about three times slower):

| span | Java time | of it, five natives |
|---|---|---|
| BDJ_DISC_A, open to the first playlist call | 8.7 s | 5.9 s |
| BDJ_DISC_A, one menu change | 0.75 s | 0.66 to 0.76 s |
| BDJ_DISC_B, opening a menu page that decodes its images | 5.6 s | 4.9 s |
| BDJ_DISC_B, open to the first playlist call | 2.6 s | 0.2 s |

The third row is the complaint this work began with: going from one menu to another draws slowly enough to look
broken. The five are `Inflater.inflateBytes` (94 to 110 ns per output byte), `BDGraphicsBase.drawImageN` (about 108 ns
a pixel), the `BDImageConsumer.setPixels` loop hook (about 198 ns a pixel), `Libbluray.updateGraphicN` (25 to 29 ns a
pixel) and the `PNGImageDecoder.produceImage` row hook (39 ns a pixel), with `PNGImageDecoder.update_crc` behind
them. The same work in C costs between 0.03 and 5 ns a pixel and under 1 ns a byte.

A sixth cost has the same cure. Every start-up reads the class library's jars again: about 0.6 s of the 1.05 s that
class loading costs is inflating and CRC-checking 6.2 to 6.5 MB in JavaScript.

## 2. Goals

Measured on the Mac host with the JIT off and the C loop, medians of three runs:

1. BDJ_DISC_B's image-decoding menu page: Java time at most 1.0 s (5.6 s now).
2. BDJ_DISC_A's menu change: Java time at most 0.15 s (0.75 s now).
3. BDJ_DISC_A's start-up to the first playlist call: Java time at most 3.5 s (8.7 s now). BDJ_DISC_B's: at most 2.0 s
   (2.6 s now).
4. Every plane hash, trace golden and intrinsic test is unchanged, in both modes. Nothing Java can see changes.
5. The default TypeScript mode is no slower, on JavaScriptCore without a JIT and in Node.

As built, each goal against its figure is in section 8, "Against the goals".

The goals of the C loop's design on the television (menu changes at 25 frames a second or better, Java start-up under
5 s) are what this serves; they are measured there when the Apple TV app is built, not here.

Not goals: decoding PNG outside Java (the class library's decoder keeps running; only its hot loops move); JPEG;
fonts and text; the engine worker's reading of the plane (ARGB to RGBA for the canvas), which the Apple TV app
replaces with its own presentation; caching parsed classes or checked bytecode between runs (about 0.5 s, a later
piece); switching the C loop on in browsers.

Would make this a failure even if it were fast: a menu that differs from libbluray's by one pixel; a title that can
make C read or write outside the object it was handed; a second implementation that only one platform runs and no
test compares.

## 3. Approaches

1. **Kernels in the portable C module, the glue in TypeScript** (chosen by the owner, 2026-12-15). The work moves
   into `packages/bdj/native`, built into `bdj.wasm` and into the native build from the same sources. Browsers, Node
   and the Apple TV run one implementation, compared against the TypeScript one by tests.
2. **Apple-only host code**: Swift over the system's libz and image decoders. Fastest to a result on the
   television, nothing for browsers, a second implementation to keep in step, and a system PNG decoder that must be
   shown never to apply gamma, colour management or premultiplication. Rejected.
3. **Hybrid**: drawing and pixels in C, decompression by the system library on Apple and TypeScript elsewhere.
   Rejected: browsers keep the largest single item.

Decompression is **zlib, vendored** (owner, 2026-12-15), not a C rendering of the TypeScript decoder: a title's bytes
are untrusted and the native build has no sandbox, and zlib's inflate has had twenty-five years of hostile input.

## 4. Design

### 4.1 The shape: TypeScript resolves, C does the work

Each of these natives and hooks stays where it is, registered as it is. What changes is its body: after it has read
the Java objects it needs, and decided that the call is one it handles, it calls an export of the C module with
references to Java arrays and plain numbers, instead of looping in JavaScript.

So C learns nothing about `BDImage`, `AlphaComposite`, `Rectangle`, colour models or the PNG decoder. No field
offsets or class ids are handed to it. TypeScript keeps every decision the intrinsics make today: which class of
image, which composite rule, whether the `Area`'s monitor is free, the clip (through the class library's
`Rectangle.intersection` helper, where it is now), and the all-or-nothing rule that an intrinsic declines to the
bytecode whenever the bytecode would throw partway.

Where a body works row by row today (a clip and a source clamp per row, in drawing), TypeScript does that work once
per call when every row is whole, and hands C the rectangle; only calls with uneven rows go row by row. Otherwise
the per-row JavaScript would be what is left.

The exits these calls take stay as they are. Their overhead is about 2.5 µs each, and the calls are few against the
work: 26,803 inflate calls on BDJ_DISC_A's start-up cost about 70 ms of exits for 2.4 s of work removed.

The TypeScript bodies stay as the implementation of the default mode and of any call C refuses. A JVM without the C
module never calls C. A JVM with the module uses the C functions whichever interpreter runs its threads (the C loop,
or the TypeScript interpreter over the module's memory, which is how the Mac host times the TypeScript engine).

As built, the default mode changed in these ways. The TypeScript inflater follows zlib's rules for incomplete and
over-subscribed Huffman codes, so a malformed jar or zip stream can be refused or accepted differently than before,
and its error messages are zlib's. An `Inflater` gets its native state at its first `inflateBytes`, not at `init`. The
`Inflater`s a collection's sweep finds dead are dropped from the natives' table after that sweep. Every loop hook is
guarded on each call (`guardedHook`): it runs only while each reference local it names is null or a live object of
its descriptor's class (for an array, exactly that kind), and declines otherwise.

### 4.2 What C is handed, and what it checks

An export takes array references (byte offsets in the block) and integers. It trusts none of them. For every array
it reads the header itself and checks that the reference lies in the heap, that the object is an array of the element
size the export expects, and that every index range it was given lies inside the array's length, with arithmetic that
cannot wrap. It checks before writing anything, and answers a refusal code if any check fails; TypeScript then runs
its own body. Natively every access goes through `bdj_addr`, as in the loop.

No export allocates, takes a monitor or can run a collection, so the rooting rule needs nothing new: the references
are the native's own arguments or reached from them, held by the frame for the length of the call.

### 4.3 The exports

**Drawing** (`BDGraphicsBase.drawImageN`, `drawSpanN`). One export blends a rectangle of rows from a source `int[]`
into a destination `int[]`: source and destination offsets and strides, width, height, the composite rule (SRC or
SRC_OVER), the extra alpha as float bits, the XOR colour and whether it applies, and whether rows are flipped. It
reproduces libbluray's `alphaBlend` and `applyComposite` exactly, including the float steps and Java's float-to-int
conversion, and it writes rows and pixels in the order the TypeScript does, so that a source and destination that
are the same array come out the same. A second export fills a span with one colour. The intrinsic's dry pass keeps
its TypeScript half (the clip, the `Area`'s monitor, the source clamp); C adds its own check of the array bounds
before it writes. CLEAR and any rule the intrinsic does not know stay in TypeScript. The dirty `Area` is still
updated by TypeScript.

As built: `bdj_blend` takes the rows as a start and a stride in each array (a negative destination stride for a
flipped image) and checks the first and last rows in 64 bits, so a height of 2^30 is refused at once; it refuses a
call of more than one row whose rows overlap in either array (a stride smaller than the width), so that no call does
more than one pass over each array; and it takes only an `int[]` (a class flag the tables set, `CLASS_IS_INT_ARRAY`,
since a `float[]` has the same element size). `drawImageN` hands C the whole image in one call when every row is
whole (each row's span uncut by the source and inside the back buffer, the clip's intersection with the image the
same columns on every row); otherwise, and for `drawSpanN`'s pixels, one call a row. The one float multiply is
compiled with `FP_CONTRACT OFF` and the file refuses to build unless floats are evaluated as floats.

`draw.c` is derived from libbluray, as `intrinsics/graphics.ts` is: LGPL-2.1-or-later, with the porting and
copyright lines and an entry under libbluray's derived files in `packages/bdj/NOTICE`. So is the plane copy below
(`plane.c`), which derives from libbluray's `_updateGraphic` through `graphics-plane.ts`. `npm run licence-check` reads
a NOTICE's `native/*.c` entries, relative to the package's root, as well as its TypeScript paths, and checks each
file's header as it checks theirs.

**Pixels through a colour model** (`BDImageConsumer.setPixels` hook). TypeScript looks at the model once per call. Two
cases go to C: a `DirectColorModel` in sRGB, not premultiplied, whose masks are each eight contiguous bits with a
scale factor of one (so every component is a shift and a mask, with alpha taken as 255 when the model has none), and
an `IndexColorModel` (a lookup of the masked pixel in its `rgb` array). C is handed the mask shifts, or the table, and converts a row of `int` or `byte` pixels into the back
buffer. Any other model, or a premultiplied one, stays in TypeScript. The eight-bit case is written from the
behaviour `DirectColorModel.getRGB` specifies, not from the OpenJDK-derived code in `bdj-classlib`.

**PNG rows** (`PNGImageDecoder.produceImage` hook). C packs an un-filtered row into ARGB for the colour types and bit
depth the hook sees on these paths: 8-bit RGBA, 8-bit RGB (with its transparent colour, if any), and the 8-bit byte
path (palette indices and grey: a copy), each with the interlace pass's output stride. Other depths and types stay in
TypeScript. The hook stays in `bdj-classlib` and still sets the decoder's locals as it leaves; it reaches the C
function through a helper, as the drawing intrinsic reaches `Rectangle.intersection`. Written from the PNG
specification, not from the class library's row loop.

As built (`pixels.c`, LGPL-3.0-or-later): `bdj_pixels_direct` takes the four shifts packed in one word (alpha
`PIXELS_NO_ALPHA` for a model without one; any other shift above 24 is refused) and `bdj_pixels_indexed` the table and
its mask (refused unless from 0 to below the table's length), each with `PIXELS_BYTES` for a `byte[]` of pixels;
`bdj_png_row` takes the kind (`PNG_ROW_RGBA` 70, `PNG_ROW_RGB` 66, `PNG_ROW_BYTES` 8), the row's start, and the first
pixel and column step in the output, either sign, and checks the first and last pixel and the last sample in 64 bits.
A byte array is told from a `boolean[]` (the same element size) by the class flag the tables already set,
`CLASS_IS_BOOLEAN_ARRAY`, which the array check refuses wherever bytes are read: no hook hands one, and a `boolean[]`
keeps only its low bit, so taking one would read what Java could never store. Each export writes in its hook's order,
reading each element just before its pixel is written, so that an `int[]` converted in place (or a byte row copied into
itself) comes out as the TypeScript leaves it. The `DirectColorModel`'s shifts come from `directShifts` in
`bdj-classlib` (`ClassLibraryHelpers.pixelShifts`), which answers only for an sRGB model that is not premultiplied
whose components are each a mask of `0xff << offset` with a scale factor of exactly 1; the `IndexColorModel`'s table is
the engine's own (`pixelKernel`). `setPixels` calls C once a row, with the loop's own stepping, after its bounds loop
has checked every row: the arrays, model and ranges C checks are those it has checked, so only a first call can be
refused (then the TypeScript converts every row), and a later refusal is an internal error. `produceImage`'s hook calls
C once a row, through `ClassLibraryHelpers.packPngRow`, which the `Jvm` sets when it has a module: 8-bit RGBA and
RGB rows into the int pixels, and 8-bit grey and palette rows into the byte pixels (the decoder's int array is then
null). The C loop's frames do not record which slots hold references, and the driver handed a hook every local
beyond the method's parameters as an int, so a null int array reached the hook as 0, which took the int path and
declined: grey and palette rows ran as bytecode on the C loop only. A loop hook now names the locals it reads as
references, with their descriptors (`LoopHook.refs`); the driver reads those as references (0 as null), and in every
mode the hook runs only while each is null or a live object of its descriptor's class (an array of exactly that kind), declining otherwise (`guardedHook`),
so a value the class library's code could not have put there (an int, the middle of an object, an array of another
kind) is never read through.

**CRC and Adler** (`PNGImageDecoder.update_crc`, and inside the inflater). zlib's `crc32` and `adler32`.
`update_crc` runs the class's own table with no inversion at either end, so it calls zlib's as `~crc32(~c, …)`, and
only after TypeScript has seen that the class's static table is the standard one.

**Inflate** (`Inflater`'s natives: `init`, `inflateBytes`, `getAdler`, `reset`, `end`; and the class library's
jars). zlib's inflate, one stream per `Inflater`, raw or zlib-wrapped as `init` says. The export takes the stream's
handle (an index C checks, never a pointer), the input array and range, and the output array and range; it answers
bytes consumed, bytes written, the running Adler-32, zlib's return code and which of zlib's messages applies.
TypeScript sets `Inflater`'s fields from those, as now, by slot and not by name.

What Java sees stays what it sees today, with one correction. Preset dictionaries stay refused, as the TypeScript
native refuses them: a stream that asks for one is reported as it is today (the dictionary needed, two header bytes
consumed), and `setDictionary` never reaches zlib. Error messages become zlib's own in both modes: the TypeScript
decoder's messages are an approximation of zlib's and differ for some corrupt streams, and where they differ the
TypeScript side is corrected, since zlib is what a player's Java runs on. Whether `finished` is reported on the same
call as a stream's last bytes may differ at a buffer boundary; tests compare whole streams.

A stream has two parts: zlib's own structures (its stream record and inflate state, about 7 KiB, full of pointers it
follows and counts it trusts) and its 32 KiB window, which is data only. Both are handed to zlib when the stream is
set up, so that nothing is allocated mid-stream. zlib's structures must live where nothing but C can write them,
since a stream whose tables or counts were forged can make zlib loop for ever, trap, or write far outside its
output, and no check over those structures can be complete:

- **Natively**, the host gives the module an allocator over memory outside the block's reservation, which holds both
  parts. No Java reference can name it.
- **In WebAssembly**, zlib's structures live in an arena of 64 slots in the heap's header, below every object, where
  no reference the C loop, a kernel or a native accepts can reach; a stream's handle is its slot. The window is a
  Java `byte[]` that TypeScript allocates when the stream opens and keeps alive while it is open; each call checks
  that array again and points zlib's window at it, and whatever its bytes are they can only change what the stream
  inflates. Past 64 open streams, an `Inflater` uses the TypeScript decoder for its life.

The class library never ends the `Inflater` it makes for a PNG, and finalizers do not run, so a stream is freed when
its `Inflater` is found dead by a collection (the sweep already tells TypeScript which objects with native data
died), as well as by `Inflater.end` and by the JVM's disposal. The heap does not feel these streams, so they ask for
a collection themselves, ending the running thread's slice so that it runs before the room left is gone: natively
when 256 more are open than just after the last collection; in WebAssembly when an open leaves fewer than 16 of the
64 slots free (or finds none) and at least 16 streams have been asked for since the last collection, a number that
doubles after each asked-for collection that finds no dead `Inflater` holding a stream (streams ended in between do
not count), so that many `Inflater`s really alive at once cost a few collections and not one each. The two local BD-J
discs never have more than 6 `Inflater`s alive at once. An `Inflater`'s native state is made by its first inflate,
the first of its natives that is handed the `Inflater`, so one never used holds nothing. A stream that cannot get its
state stays on the TypeScript decoder for its life.

`ZipArchive.read`, for whole entries of the class library's jars, uses the same inflate and zlib's `crc32`. Those
bytes are JavaScript arrays outside the module's memory, so the loader is given an inflate function that streams an
entry through a pair of fixed arrays in the heap; a loader given none inflates in TypeScript as now. Each JVM on the
module has one such raw stream, opened at the first entry read after `byte[]`'s class exists (reads before that, and
every read when the stream or its arrays cannot be had, run in TypeScript), and kept for the JVM's life: in
WebAssembly it holds one of the 64 slots, and three `byte[]` (the two of 32 KiB in `Jvm.pinned`, and its window,
kept by the streams' root source while it is open) stay alive in both collectors. It belongs to no `Inflater`, so no
collection closes it; its open is not one the streams count towards asking for a collection, and natively it is part
of the count the next ask is measured from, so its open never makes the streams ask for a collection. Its arrays (and
in WebAssembly its window: 96 KiB in all, 64 KiB natively) are allocated from the heap at that first read like any
other allocation, and count towards the heap's own collections as any allocation does. A read resets the stream,
copies the entry in 32 KiB pieces, inflates each into the output array and takes its CRC there, and answers nothing
(leaving the entry to TypeScript, whose checks then decide) unless zlib ends the stream with exactly the entry's size.
A read allocates nothing, loads no class and runs no Java, so it is safe wherever a class is loaded.

**The plane** (`Libbluray.updateGraphicN`). The plane is not in the module's memory: it is a buffer the engine
worker shares with the BD-J worker. The copy, with its early stop per row and its count of opaque pixels, is written
once in portable C taking the destination as a pointer. A native host that can reach both memories offers it to
TypeScript as an optional member of the module; in WebAssembly that member is absent and `GraphicsPlaneWriter` runs
as now. The Apple TV app owns its plane. The Mac host's plane is a JavaScript buffer today, and the host is changed
to make the plane's memory itself, as it makes the block's, so that the measurements of section 2 include this copy;
goals 1 and 2 depend on it. Moving the plane into the module's memory would change the contract between the two workers and is not part
of this.

As built: `bdj_plane_copy` (`plane.c`) takes the plane as a pointer with its width and height, then the `int[]`, the
stride and the rectangle `GraphicsPlaneWriter.draw` has already clipped; it refuses a rectangle that is not inside the
plane, a plane pointer that is null, misaligned or would pass the end of the address space, and a source that is no
`int[]`, before it writes anything. Row y's source is y × stride + x0 in 64 bits, and the copy stops at the first row
that leaves the array, as the TypeScript loop does, the rows before it written and their opaque pixels counted in
`RESULT_COUNT`. In WebAssembly it is exported only for the tests, which hand it a Java `int[]` standing in for the plane,
and there it refuses any plane that is not the elements of an `int[]` at least the plane's size (so no caller can aim it
at the block's header, the module's stack or past the memory); the player's module has no `planeCopy`. A native host maps the plane itself (the Mac host's `plane_open`, once, at
`PLANE_LAYOUT`) and offers `plane_copy(src, stride, x0, y0, x1, y1)`, which calls C with the pointer and size it
recorded: JavaScript never passes an address. `nativeModuleFrom` takes that as the module's `planeCopy`;
`Libbluray.updateGraphicN` passes the back buffer's reference to `BdjHost.updateGraphic`, and the worker's host uses the
copy (`planeRowsCopy`) only when the heap's module offers one over the very buffer its plane writer has, inside the
writer's lock, adding the count to the plane's opaque count. Everywhere else, the browser included, the TypeScript loop
runs as before. On one thread the plane may be a plain `ArrayBuffer`: the lock is then never found held, so its
`Atomics.wait` is never reached.

### 4.3a What a native host must do

Nothing in the repository checks these for a host other than the Mac host (`tools/bdj-bench/native-host/main.swift`),
which does each of them:

- Reserve the block's address space before anything runs: at least 4 GiB + 16 bytes from the block's base that fault
  on access (`PROT_NONE`), since C reaches the block only at its base plus a 32-bit offset with accesses of at most
  8 bytes (`bdj.h`), and attach the module to its start (`bdj_attach`, which refuses a base that is not 8-aligned).
  The Mac host reserves 4 GiB + 64 KiB and opens read-write only the block's bytes as the heap asks for them.
- Give `bdj_stream_memory` an allocator over memory outside that reservation (the Mac host's is `malloc` and `free`),
  so that no Java reference can name zlib's state; until it is called every `bdj_inflate_open` is refused.
- Choose the plane's pointer and size itself, never from JavaScript: map the plane, record its pointer, width and
  height, and call `bdj_plane_copy` with those, taking from JavaScript only the `int[]`, the stride and the rectangle
  (the Mac host's `plane_open` and `plane_copy`).

With the C loop on, containment of deliberately hostile bytecode rests on that guard reservation until the typed
bytecode verifier lands.

### 4.4 zlib in the tree

zlib 1.3.1's inflate side only (`inflate.c`, `inftrees.c`, `inffast.c`, `adler32.c`, `crc32.c`, `zutil.c` and their
headers), unmodified, committed under `packages/bdj/native` with a script that checks each file's SHA-256 against the
release, because the native builds compile from the checkout. It is built with `Z_SOLO` and `NO_GZIP`, as its own
translation units with its own warning flags, by `npm run wasm:build:bdj` in the pinned image and by the native
builds. The module stays freestanding with its one import.

zlib calls its allocator through function pointers, which in WebAssembly needs a function table and an element
segment. The module's check allows exactly that: a table the module defines and does not export or import.
`packages/bdj/native/NOTICE` stops saying the module holds no third-party code, no table and only original code: it
names zlib with its licence text beside it, and the two libbluray-derived files.

zlib's static tables are about 5 KiB and fit the module's own area beside its stack.

### 4.5 Tests

- **C against TypeScript**, per export, on seeded inputs: the same arrays, return values and refusals. For drawing,
  every rule, alpha from 0 to 255 on both sides, extra alpha, XOR, flipped and aliased rows; for inflate, whole
  streams cut at every call size, raw and zlib-wrapped, asking for a dictionary, truncated, corrupt (the exception's
  class and message compared), and the fuzz corpus the TypeScript decoder has.
- **That C ran.** Tests count the calls C handled, so a pool that filled or a refusal that became the rule cannot
  pass as a silent fall to TypeScript.
- **Streams are freed**: thousands of PNG decodes in one JVM leave no more streams than are live.
- **The existing intrinsic tests** (`tests/bdj/intrinsics.test.ts`) run with the C module: the intrinsics still match
  the bytecode.
- **Hostile arguments**, in `native-check` and the fuzz: references outside the heap, to objects of the wrong kind,
  ranges past an array's end, lengths that wrap. Every one is a refusal with nothing written.
- **Goldens**: the menu disc's plane hashes and the local discs' goldens, in both modes, unchanged.
- **Every BD-J suite in both modes, and under collection stress**, as for the loop.
- **The disc measurements** of section 2. The host's disc mode learns key sequences (the menu page of goal 1 is
  reached by a move and then a selection; goal 2 is measured for a selection and for a move to another menu), and
  the goals are timed without the natives profile, whose wrappers add cost; a profiled run beside them shows each
  item's new cost.

## 5. Order of work

1. Inflate, CRC and Adler, with the class library's jars. The largest item and the only one with third-party code;
   it settles where inflate state lives.
2. Drawing.
3. Pixels through a colour model, and PNG rows.
4. The plane copy for hosts, and the measurements against section 2.

Each is useful alone and is measured as it lands. The Apple TV app comes after, and is where the television's goals
are judged.

## 6. Risks

- **Exactness of the blend.** The float steps of `applyComposite` must give the same bits in C as in JavaScript and
  in Java. The C loop already matches Java's float arithmetic and conversions for bytecode; the same rules apply, and
  the seeded comparison covers every alpha pair.
- **zlib's state.** In both builds, living outside anything a Java reference can name is the whole defence against a
  forged reference reaching zlib's pointers: host memory natively, the header's stream arena in WebAssembly (4.3).
  Only the window, which is data, is a Java array, and only in WebAssembly.
- **The remainder may not be small.** After this, BDJ_DISC_B's menu page is estimated at about 0.8 s of Java, most of
  it exits and thread wake-ups rather than work. If the television needs more, that is where the next measurement
  looks, not here.
- **Browsers.** With a JIT these natives are not the bottleneck; the C versions must not be slower there, and the
  cold-round cost of the C loop in Node (56 against 42 ms) is still open from the earlier design. Nothing here
  switches the C module on in browsers.

## 7. Decisions

- 2026-12-15, owner: the heavy natives move into the portable C module; decompression is vendored zlib.
- Design's own calls, open to correction: TypeScript resolves objects and C takes arrays and numbers, so no class
  tables are handed to C; only the eight-bit `DirectColorModel`, `IndexColorModel` and 8-bit PNG rows go to C, the
  rest staying in TypeScript; the plane copy is offered by native hosts and absent in WebAssembly, and the Mac
  goals depend on it; the class library's jars stay compressed and are read through the C inflate, not stored
  uncompressed; inflate state is host memory natively and, in WebAssembly, an arena of 64 slots in the heap's header
  with only the window a Java array, past 64 open streams an `Inflater` using the TypeScript decoder, a stream freed
  when a collection finds its `Inflater` dead; preset dictionaries stay refused; corrupt streams report zlib's own messages in both modes
  (the TypeScript decoder's are corrected where they differ); the module gains a function table for zlib; this work
  comes before the Apple TV app; the class library's jars are read through one raw stream per JVM held for the JVM's
  life (one of the 64 slots in WebAssembly), not a stream opened per entry.

## 8. Measured as it landed

Each item's figures, before and after it landed. Mac host, JavaScriptCore with the JIT off, the C loop (`ENGINE=c sh
tools/bdj-bench/native-host/run.sh disc <alias>`); "before" is the same commands run on the commit before the item.
Start-up figures are medians of three runs, before and after alternating; the own times come from one run with
`PROFILE=natives`, the class path's reads from one with `PROFILE=link` (each wrapper adds its own cost).

**The class library's jars through the C inflate.**

| | BDJ_DISC_A before | after | BDJ_DISC_B before | after |
|---|---|---|---|---|
| open to the first playlist call, wall | 9,118 ms | 8,502 ms | 2,689 ms | 2,137 ms |
| of it, Java time | 6,573 ms | 5,980 ms | 2,416 ms | 1,861 ms |
| collections to the first playlist call | 6 | 6 | 4 | 4 |
| the boot class path's reads (`ClassPath.findResource`, 1,952 and 1,892 calls) | 618 ms | 68 ms | 606 ms | 65 ms |
| `Inflater.inflateBytes`, own time (26,803 and 1,050 calls) | 91 ms | 89 ms | 7.6 ms | 7.4 ms |
| `PNGImageDecoder.update_crc`, own time (119 calls on A; none on B by then) | 12 ms | 12 ms | not called | not called |

The default TypeScript mode, which never reads a jar through C (`sh tools/bdj-bench/run-jsc.sh`, three alternating
runs, each figure one run's median over its own rounds): warm 1,316, 1,347 and 1,343 ms before, 1,330, 1,338 and 1,340 ms after; cold 404, 415 and 418 ms
before, 410, 414 and 410 ms after.

**Image and span drawing in C.** Before is the jars' item above (its figures measured again beside these); each run
also pressed one key once the first menu was still (`KEY=right` on BDJ_DISC_A, a focus move: on this bench's first
menu no other single key changes the plane; `KEY=ok` on BDJ_DISC_B, into a new menu page). Java times are medians of
three alternating runs without a profile; own times medians of three with `PROFILE=natives`.

| | BDJ_DISC_A before | after | BDJ_DISC_B before | after |
|---|---|---|---|---|
| open to the first playlist call, wall | 8,609 ms | 7,320 ms | 2,184 ms | 2,200 ms |
| of it, Java time | 6,139 ms | 4,314 ms | 1,903 ms | 1,918 ms |
| `drawImageN` own time to the first playlist call | 1,984 ms | 32.5 ms | not called | not called |
| `drawImageN` own time to the end of the key's change (321/437 and 90/134 calls) | 3,103 ms | 48.6 ms | 1,455 ms | 18.1 ms |
| `drawSpanN(IIII)` own time to the first playlist call (about 28,800 calls either way) | 79.5 ms | 129.8 ms | 2.4 ms | 3.2 ms |
| `drawSpanN(IIII)` own time to the end of the key's change | 91.8 ms | 159.8 ms | 29.5 ms | 37.3 ms |
| the key's change, Java time | 17.7 ms | 12.6 ms | 4,116 ms | 2,856 ms |

More `drawImageN` calls after than before: the bench's end comes 1.5 s after the plane goes still, and the faster run
draws more animation frames by then. The span drawing's own time rose by about 1.7 µs a call at the same call count,
and stayed the same (122 ms to the first playlist call, one run) with the fill kernel bypassed altogether, so it is not
the C call; its cause is not known. BDJ_DISC_B's `ok` change is still mostly natives this item leaves alone (inflate,
`setPixels`, `updateGraphicN`, `produceImage`); its wall time (about 19 s) is the bench's pacing.

The default TypeScript mode, which never calls the drawing kernels (`sh tools/bdj-bench/run-jsc.sh`, three
alternating runs, each figure one run's median over its own rounds): warm 1,376, 1,419 and 1,379 ms before, 1,371, 1,407 and 1,369 ms after; cold 423, 433 and
423 ms before, 426, 428 and 422 ms after.

**Pixels and PNG rows.** On the Mac host, JavaScriptCore's JIT off, Java on the C loop, medians of three runs
alternating with the code before them:

| | before | after |
|---|---|---|
| BDJ_DISC_A, Java time to the first playlist | 4,328 ms | 3,009 ms |
| BDJ_DISC_B, Java time to the first playlist | 1,919 ms | 1,898 ms |
| BDJ_DISC_B, Java time of the `ok` change | 2,864 ms | 1,307 ms |
| `setPixels` hook's own time, BDJ_DISC_A to the first playlist (3,041 calls) | 1,186 ms | 15.8 ms |
| `produceImage` hook's own time, the same (3,041 calls) | 236 ms | 8.0 ms |
| `setPixels`, BDJ_DISC_B's `ok` change (3,442 calls) | 1,303 ms | 19.9 ms |
| `produceImage`, the same | 258 ms | 8.9 ms |

The `ok` change misses its goal of 1,000 ms. Of its 1,307 ms, `Libbluray.updateGraphicN` (the plane copy, a later
item) is about 400 ms; `Object.notifyAll` and `Object.wait` about 180 ms; `Inflater.inflateBytes` about 76 ms;
`drawSpanN` 36 ms and `drawImageN` 19 ms; the two hooks' exits about 30 ms each (the C calls are a third of that); the
rest is bytecode spread thin (the action queue and its watchdog, `StringBuffer.append`, `String.intern`).

`drawSpanN(IIII)`'s own time with the span paths reading the arrays' lengths and building views only for the
TypeScript fallback: 144 ms to the first playlist on BDJ_DISC_A after, 136 ms before (about 28,000 calls on each; per
call 5.2 and 4.6 µs, within the spread of the profiled runs). The views were not the cause of the rise the drawing
kernels brought, which remains unexplained.

The default TypeScript mode, which never calls the pixel kernels (`sh tools/bdj-bench/run-jsc.sh`, three
alternating runs, each figure one run's median over its own rounds): warm 1,390, 1,341 and 1,339 ms before, 1,354, 1,335 and 1,355 ms after; cold 429, 414 and
416 ms before, 415, 411 and 417 ms after.

With the hook's reference locals read as references on the C loop (8-bit grey and palette rows then packed in C
there too), against the code before that change, medians of three alternating runs on the same host: BDJ_DISC_A
2,791 ms before and 2,802 ms after to the first playlist; BDJ_DISC_B 1,796 and 1,802 ms; BDJ_DISC_B's `ok` change
1,105 and 1,108 ms. The `produceImage` hook's own time is unchanged (7.7 ms on BDJ_DISC_A, 8.4 and 8.5 ms on
BDJ_DISC_B's `ok` change): neither disc's images are grey or palette PNGs at 8 bits. These runs are some 7 to 15%
faster than those above for the same code (the host's own state on the day), so they are compared only with each
other.

**The plane copy for native hosts.** On the Mac host, JavaScriptCore's JIT off, Java on the C loop, the host mapping the
graphics plane and `updateGraphicN` copying into it in C; before is the code before it. Java times are medians of three
runs alternating with the code before; own times are medians of three such runs with `PROFILE=natives`.

| | before | after |
|---|---|---|
| BDJ_DISC_A, Java time to the first playlist | 2,806 ms | 2,425 ms |
| BDJ_DISC_B, Java time to the first playlist | 1,844 ms | 1,842 ms |
| BDJ_DISC_B, Java time of the `ok` change | 1,100 ms | 800 ms |
| `updateGraphicN` own time, BDJ_DISC_A to the first playlist | 391 ms | 16.9 ms |
| `updateGraphicN` own time, BDJ_DISC_A to the bench's end (77 to 79 calls) | 800 ms | 32.7 ms |
| `updateGraphicN` own time, BDJ_DISC_B to the bench's end, the `ok` change included (16 calls) | 379 ms | 15.4 ms |

BDJ_DISC_B calls `updateGraphicN` only after its first playlist, so its start-up does not move. The `ok` change now
meets its goal of at most 1,000 ms. The planes the two engines leave are the same: on each disc the plane's hash when
it has settled, and on BDJ_DISC_B after the `ok` change, is the same with the C loop and the C copy as with the
TypeScript interpreter and the TypeScript copy.

The default TypeScript mode, which never calls the plane copy (`sh tools/bdj-bench/run-jsc.sh`, three alternating
runs, each figure one run's median over its own rounds): warm 1,317, 1,313 and 1,335 ms before, 1,318, 1,320 and 1,340 ms after; cold 400, 407 and 411 ms
before, 406, 410 and 415 ms after.

**Against the goals.** On the Mac host, JavaScriptCore's JIT off, Java on the C loop (`ENGINE=c`), medians of three
runs without a profile, alternating with the code before this work (the commit of its plan, which has the C loop and
no natives in C, run from a separate checkout with its own packages). The bench now takes key sequences
(`KEY=right,ok,up`): each key goes in once the plane has been still for 1.5 s, and each is timed from the key to the
last flush before the plane is still again. BDJ_DISC_B's menu page is `ok` after `right`; on BDJ_DISC_A `right` is a
focus move, then `ok` (a selection) and `up` (a move to another menu) each draw a new menu, the changes the goal was
set on. Flushes are those the bench saw between the key and the plane going still; they depend on how much animation
fits in the wall time, so the faster code shows more on BDJ_DISC_A. On both discs the plane's hash when it is still
after each key is the same on the C loop as on the TypeScript interpreter.

| goal | before | after | goal | met |
|---|---|---|---|---|
| 1. BDJ_DISC_B's `ok` change (`right,ok,left`), Java time | 5,475 ms (13 to 17 flushes) | 792 ms (12 flushes) | at most 1,000 ms | yes |
| 2. BDJ_DISC_A's `ok` change (`right,ok,up`), Java time | 665 ms (7 flushes) | 129 ms (14 flushes) | at most 150 ms | yes |
| 2. BDJ_DISC_A's `up` change, the same run, Java time | 797 ms (7 or 8 flushes) | 116 ms (15 flushes) | at most 150 ms | yes |
| 3. BDJ_DISC_A, Java time to the first playlist call (no key) | 8,557 ms | 2,395 ms | at most 3,500 ms | yes |
| 3. BDJ_DISC_B, the same | 2,469 ms | 1,838 ms | at most 2,000 ms | yes |
| 4. Plane hashes, goldens, intrinsic tests, both modes | | unchanged | unchanged | yes |
| 5. Default mode, JavaScriptCore (`run-jsc.sh`), cold / warm | 414 / 1,311 ms | 411 / 1,315 ms | no slower | yes |
| 5. Default mode, Node (`interp-bench.ts`), cold / warm, one run each (not a median of three) | 43 / 105 ms | 42 / 105 ms | no slower | yes |

The wall time to the first playlist call went from 10,564 to 6,145 ms on BDJ_DISC_A and from 2,739 to 2,111 ms on
BDJ_DISC_B; most of what is left on BDJ_DISC_A is the disc waiting for its playlist's time. The runs: start-up
8,664, 8,557 and 8,538 ms before, 2,395, 2,383 and 2,397 ms after (BDJ_DISC_A); 2,469, 2,491 and 2,451 ms before,
1,842, 1,832 and 1,838 ms after (BDJ_DISC_B). BDJ_DISC_B's `ok`: 5,477, 5,436.5 and 5,475 ms before, 792, 788 and
797 ms after. BDJ_DISC_A's `ok`: 668, 665 and 662 ms before, 129, 130 and 128 ms after; `up`: 800, 784 and 797 ms
before, 115, 116 and 118 ms after. The `right` moves take 17 to 18 ms before and 11 to 13 ms after on both discs.
`run-jsc.sh`, three runs, each figure one run's median over its own rounds: cold 404, 414 and 421 ms before, 406, 411 and 412 ms after; warm 1,304,
1,311 and 1,340 ms before, 1,312, 1,326 and 1,315 ms after.

In Node with its JIT, for the later decision about browsers (one run of each, before and after):
`interp-bench.ts` with the C loop as WebAssembly (`BDJ_NATIVE=1`) cold 58 and 56 ms, warm 63 and 64 ms, against the
TypeScript interpreter's 43 and 42 ms cold, 105 and 105 ms warm; so the C loop's cold round is still about 14 ms
slower than the TypeScript interpreter's in Node. `tests/bdj/bench-startup.ts` (three runs in one process, Java time
to the first playlist; the first run includes the JavaScript engine's own warm-up): BDJ_DISC_A in the default mode
1,044, 742 and 739 ms before, 1,056, 745 and 733 ms after; with the C loop 867, 752 and 742 ms before, 674, 574 and
571 ms after. BDJ_DISC_B in the default mode 659, 363 and 366 ms before, 645, 372 and 367 ms after; with the C loop
461, 365 and 360 ms before, 432, 348 and 356 ms after.

What is left, from one run of each sequence with `PROFILE=natives` (whose wrappers add their own cost: Java 2,665 ms
to BDJ_DISC_A's first playlist, 129 and 140 ms for its changes, 921 ms for BDJ_DISC_B's `ok`). To BDJ_DISC_A's first
playlist the largest own times are `drawSpanN(IIII)` 147 ms (27,928 calls), `Inflater.inflateBytes` 85 ms (26,803),
`ClassLoader.defineClass1` 52 ms, `BigInteger.mulAdd` 32 ms, `drawImageN` 32 ms and `updateGraphicN` 22 ms. In
BDJ_DISC_A's `ok` and `up` changes, `drawSpanN` 18 and 30 ms (7,814 and 11,684 calls), `drawImageN` 18 and 30 ms, and
their exits about as much again (33 and 55 ms for `drawSpanN`'s); everything else is under 6 ms. In BDJ_DISC_B's `ok`
change, `inflateBytes` 54 ms (16,163 calls; 89 ms with its exits), `Object.notifyAll` and `Object.wait` 43 and 27 ms
(85 and 65 ms with exits), `drawSpanN` 28 ms, `drawImageN` 21 ms, the `setPixels` hook 16 ms, `updateGraphicN`
14 ms, and four collections, 52 ms.

`drawSpanN(IIII)`'s own time, which rose when drawing moved to C, measured again: 65 ms to BDJ_DISC_A's first
playlist before this work (26,860 calls, 2.4 µs each) and 148 ms after (27,928 calls, 5.3 µs each); with the C fill
replaced by the TypeScript fill, 145 ms (5.2 µs). No call took more than 0.5 ms in either, so no collection pause of
JavaScriptCore's lands in it; both fill the same pixels (20.3 and 21.0 million, none declined to the bytecode); and
the profiler's two clock readings a call cost the same before and after. The rise is real time spent around the fill,
spread evenly over the calls, about 80 ms on BDJ_DISC_A's start-up; its cause is not known (the intrinsic's own
code is the same but for the module's checks).


**On the Apple TV.** The app (JavaScriptCore with no JIT, the C loop unless stated) on an Apple TV 4K (2nd
generation), the discs read from the NAS, keys scripted, one run each unless a range is given. The two goals this
work serves, a start-up under 5 s and a menu drawn at 25 frames a second or more, are both missed.

| | BDJ_DISC_A | BDJ_DISC_B |
|---|---|---|
| Java time to the first playlist call, C loop | 5.2 s | 8.0 to 9.1 s |
| the same, TypeScript interpreter | not measured | 14.2 s |
| first drawing on the screen | 10.5 s | about 43.5 s (after the disc's intro video) |
| exits to JavaScript during start-up, `CALL` | 128,008 (2,438 ms) | not counted |
| exits to JavaScript during start-up, `RESOLVE` | 48,491 (1,474 ms) | not counted |
| drawings after `ok` | 5, one every 167 ms or so (55 ms of Java) | 28 to 42, 6 to 7 a second overall |
| exits during the change after `ok`, `CALL` | not counted | 71,000 to 76,000 (1,082 to 1,184 ms) |
| exits during the change after `ok`, `HOOK` | not counted | 6,696 (about 209 ms) |
| the same change, TypeScript interpreter | not measured | 2 drawings in 8 s |

BDJ_DISC_B's menu animation settles at one drawing every 83 ms. The app's timers are not the cause: running them
when due, between frames, changed nothing. The disc's own animation thread sleeps 40 ms a frame (29 such waits in the
change) and its Java takes about 35 ms a frame, nearly all of it in calls the loop hands back; with no Java time at
all the disc would draw 25 frames a second. The clock steps 17 ms a frame but for one 3.7 s stall at the playlist
change. On both discs the time left is in the exits: calls the C loop hands back to JavaScript (`CALL`), resolution
(`RESOLVE`) and hooks (`HOOK`). Moving those into C is the next work.
