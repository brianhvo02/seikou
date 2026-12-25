/*
 * Original code for Seikou: what the BD-J C module's files share: how they reach the block of memory, and the
 * functions the hosts call.
 *
 * What the module may link. Nothing from Emscripten's libc or from compiler-rt is linked, and nothing may be without
 * being recorded in native/NOTICE under its own licence. The one third-party code linked is zlib 1.3.1's inflate side
 * (zlib/, unmodified, under its own licence, zlib/LICENSE), built with Z_SOLO so that it needs no library either. memcpy and memset (and the loops the compiler turns into them)
 * lower to WebAssembly's bulk-memory instructions, so they need no library. Floating-point remainder (fmod, for Java's
 * frem and drem) has no instruction: the module has its own original one (fmod.c), not libc's.
 * long double and __int128 are not to be used: on wasm32 they call compiler-rt.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_H
#define BDJ_H

#include <stdint.h>

#include "layout.h"

/*
 * Little-endian targets only (WebAssembly is; so are the native builds' hosts): a slot keeps an int, a float or a
 * reference in its low 4 bytes, read at the slot's own address, and the block is shared with TypeScript's typed
 * arrays, which use the host's byte order.
 */
_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "the module's code assumes a little-endian target");

/*
 * The block's address. In WebAssembly the block is the module's linear memory from byte 0, so an offset in the block
 * is its address. In a native build the block is wherever the host put it: bdj_attach records its address in
 * bdj_base, the one piece of the module's state that is not in the block, defined once in exports.c and declared here
 * for every file that reads the block.
 *
 * Every access is at the block's base plus a 32-bit offset: bdj_addr takes a uint32_t, no pointer derived from the
 * block's contents is kept or indexed, and offsets are formed in uint32_t arithmetic, which wraps. An access therefore
 * reaches at most 4 GiB plus its own size (8 bytes at most) past the base, whatever the block holds. A native host
 * places the block before a reservation at least 4 GiB + 16 bytes long that faults on access, so that code which
 * corrupts the block cannot reach anything outside it (tools/bdj-native/native-check.c makes one and shows a run
 * faulting in it). In WebAssembly any address is in the module's memory or traps, and the loop's slot and code
 * accesses there use plain pointer arithmetic, for speed (loop.c says why).
 */
#ifdef __wasm__
static inline void *bdj_addr(uint32_t at) {
  return (void *)(uintptr_t)at;
}
#elif defined(BDJ_TRACE_ADDR)
/* The native check's build only: records the largest offset any access is made at (bdj_trace_max, in exports.c). */
extern uint8_t *bdj_base;
extern uint32_t bdj_trace_max;
static inline void *bdj_addr(uint32_t at) {
  if (at > bdj_trace_max) bdj_trace_max = at;
  return bdj_base + at;
}
#else
extern uint8_t *bdj_base;
static inline void *bdj_addr(uint32_t at) {
  return bdj_base + at;
}
#endif

/* Reading and writing the block at offset `at`: every access the C code makes goes through these. */
static inline uint8_t bdj_u8(uint32_t at) { return *(const uint8_t *)bdj_addr(at); }
static inline void bdj_set_u8(uint32_t at, uint8_t v) { *(uint8_t *)bdj_addr(at) = v; }
static inline uint16_t bdj_u16(uint32_t at) { return *(const uint16_t *)bdj_addr(at); }
static inline void bdj_set_u16(uint32_t at, uint16_t v) { *(uint16_t *)bdj_addr(at) = v; }
static inline uint32_t bdj_u32(uint32_t at) { return *(const uint32_t *)bdj_addr(at); }
static inline void bdj_set_u32(uint32_t at, uint32_t v) { *(uint32_t *)bdj_addr(at) = v; }
static inline int32_t bdj_i32(uint32_t at) { return *(const int32_t *)bdj_addr(at); }
static inline void bdj_set_i32(uint32_t at, int32_t v) { *(int32_t *)bdj_addr(at) = v; }
static inline uint64_t bdj_u64(uint32_t at) { return *(const uint64_t *)bdj_addr(at); }
static inline void bdj_set_u64(uint32_t at, uint64_t v) { *(uint64_t *)bdj_addr(at) = v; }
static inline int64_t bdj_i64(uint32_t at) { return *(const int64_t *)bdj_addr(at); }
static inline void bdj_set_i64(uint32_t at, int64_t v) { *(int64_t *)bdj_addr(at) = v; }
static inline float bdj_f32(uint32_t at) { return *(const float *)bdj_addr(at); }
static inline void bdj_set_f32(uint32_t at, float v) { *(float *)bdj_addr(at) = v; }
static inline double bdj_f64(uint32_t at) { return *(const double *)bdj_addr(at); }
static inline void bdj_set_f64(uint32_t at, double v) { *(double *)bdj_addr(at) = v; }

/*
 * Whether an address C forms from a Java reference lies in the block's objects. Code over the block is checked for
 * its structure but not for its types (code-check.ts): a method may present an int as a reference, or one class's
 * object as another's, and C must then touch nothing but the block's objects, never a wild address. Every address the
 * loop forms from a reference (an object's header, a field, an array's length or element) is tested by one of these
 * first, against `first`, the first object's offset (HEAP_MARKS + HEAP_MARKS_BYTES), and `top`, HEAP_TOP (no object,
 * live or freed, reaches beyond it, so neither the header and bitmaps below the objects nor the never-used memory above
 * them can be reached):
 *   BDJ_REF_OK(first, top, ref, bytes)   `ref` is 8-aligned, at or past `first`, and its first `bytes` bytes end at or
 *                                        before `top`: an object header or a field at a known offset;
 *   BDJ_SPAN_OK(top, at, bytes)          `bytes` bytes at `at` (a 64-bit address, past an object checked with
 *                                        BDJ_REF_OK) end at or before `top`: an array element, whose index the length
 *                                        word allows but whose length a forged header can set to anything.
 * Both are tested in both builds: in WebAssembly an access out of the memory would trap rather than stray, but one
 * inside it could still reach the block's header, bitmaps or a thread's areas. Measured in WebAssembly under Node on
 * hot loops of field and array accesses, the tests cost 1 to 2.5 per cent of the loop's time, so they stay.
 *
 * They keep references between the first object and the top, not away from every structure there: the class and
 * method tables and the threads' areas are objects of the block too. Code that forms a reference by arithmetic can
 * write over them, as it can over any object, and the loop reads its tables as written.
 */
#define BDJ_REF_OK(first, top, ref, bytes) \
  ((ref) >= (first) && ((ref) & 7u) == 0 && (uint64_t)(ref) + (uint64_t)(bytes) <= (uint64_t)(top))
#define BDJ_SPAN_OK(top, at, bytes) ((uint64_t)(at) + (uint64_t)(bytes) <= (uint64_t)(top))

/*
 * Bits as other types, without arithmetic on the value (a NaN's payload is kept): a float's or a double's IEEE bits
 * and back, and an unsigned word as the signed word with the same bits (which C's own conversion leaves to the
 * implementation for a value over the signed maximum).
 */
static inline uint32_t float_bits(float f) {
  uint32_t u;
  __builtin_memcpy(&u, &f, 4);
  return u;
}
static inline float bits_float(uint32_t u) {
  float f;
  __builtin_memcpy(&f, &u, 4);
  return f;
}
static inline uint64_t double_bits(double d) {
  uint64_t u;
  __builtin_memcpy(&u, &d, 8);
  return u;
}
static inline double bits_double(uint64_t u) {
  double d;
  __builtin_memcpy(&d, &u, 8);
  return d;
}
static inline int32_t as_i32(uint32_t u) {
  int32_t v;
  __builtin_memcpy(&v, &u, 4);
  return v;
}
static inline int64_t as_i64(uint64_t u) {
  int64_t v;
  __builtin_memcpy(&v, &u, 8);
  return v;
}

/*
 * Allocates `bytes` (rounded up to 8, at least 8) from the block: a span from the size class's free list (zeroed),
 * or from the never-used end of the block. Returns the offset, or 0 having changed nothing when TypeScript's
 * allocator must do it: the room would go below 0, the block would have to grow, or a span over 256 bytes might come
 * from the large free list. It writes no class id: the caller writes the object's header before anything can run a
 * collection, which would otherwise find a start bit on an object of class 0.
 */
uint32_t bdj_alloc(uint32_t bytes);

/* The layout's identity the module was built from (BDJ_LAYOUT_VERSION), so that a host can refuse another layout's. */
uint32_t bdj_layout_version(void);

/*
 * A check of the build, kept in the module: a value computed through a constant table (static data) and a local
 * array whose address is taken (the stack), so that a test can see both work where the build put them.
 */
uint32_t bdj_selftest(uint32_t x);

/*
 * Whether an object of class id `from` is an instance of class id `to` (tables.h bdj_is_assignable, the rules of
 * tables.ts recordIsAssignable): 1 or 0. A check of the tables, comparing C's answer with TypeScript's.
 */
uint32_t bdj_assignable(uint32_t from, uint32_t to);

/*
 * The method C selects for resolved method id `method` on a receiver of class id `receiver`: invokeinterface's
 * selection (tables.h bdj_select_interface) when `interface` is not 0, invokevirtual's (bdj_select_virtual) otherwise;
 * 0 for none. A check of the tables, comparing C's answer with tables.ts recordSelectVirtual and recordSelectInterface.
 */
uint32_t bdj_select(uint32_t receiver, uint32_t method, uint32_t interface);

/* The address of the class record of class id `id` (tables.h); 0 when it has no place yet. A check of the tables. */
uint32_t bdj_class_record(uint32_t id);

/* The address of the method record of method id `id` (tables.h); 0 when it has no place yet. A check of the tables. */
uint32_t bdj_method_record(uint32_t id);

/*
 * A check of the slot layout (threads.h), for tests only, over thread record `thread` (its values area must hold
 * at + n + 12 slots). With `mode` 0 it first writes, through the slot setters, `n` ints from slot `at` (INT32_MIN,
 * INT32_MAX, then k * 2654435761 truncated to 32 bits for the k-th), then from slot at + n: a long INT64_MIN, a long
 * INT64_MAX, a double -0.0 and a double NaN with bits 0x7ff80000deadbeef (each in the first of two slots), a float NaN
 * with bits 0x7fa00001, a float -0.0, the reference `ref` and null. With any `mode` it then reads them all back
 * through the slot getters, and the high words of the 4-byte kinds' slots, and returns how many differ; with `mode`
 * other than 0 (values TypeScript wrote) the two NaNs need only be NaNs, since a JavaScript number need not keep a
 * NaN's payload.
 */
uint32_t bdj_slot_check(uint32_t thread, uint32_t at, uint32_t n, uint32_t ref, uint32_t mode);

/*
 * Runs the Java thread whose record is at `thread` (threads.h) from its top frame's pc for at most `budget`
 * instructions, and answers why it stopped: an EXIT_ value, also stored in the record with its two details, after the
 * top frame's pc and sp and the budget left are stored (loop.c).
 */
int32_t bdj_run(uint32_t thread, int32_t budget);

/*
 * The end of a native's call the loop left to TypeScript with its marker frame pushed (loop.c, EXIT_CALL with a
 * marker on top), once the native has answered a value: the marker popped, the value's `slots` slots (0 for none; 1:
 * `lo` in the low word, the high word 0; 2: `lo` and `hi`, a long's or a double's bits, low word first) written at the
 * caller's sp and its sp moved past them, the caller's pc set to its next pc, and the thread record's depth, pc, sp and
 * base made the caller's: the words threads-native.ts popNativeFrame and driver.ts completeNative leave. Answers 0;
 * or, changing nothing, 1 when the depth is below 2, past THREAD_MAX_FRAMES or the frames area, or `slots` is over 2;
 * 2 when the top frame is no marker; 3 when the value would not fit the caller's frame or the frame passes the values
 * area.
 */
uint32_t bdj_native_done(uint32_t thread, uint32_t slots, uint32_t lo, uint32_t hi);

/*
 * How many times the loop's C call number `which` (a C_CALL_ value) has answered `answer` (C_LEAVE, C_DONE or
 * C_BYTECODE) since the module was instantiated (loop.c, which counts every answer c_call gives the loop); 0 for a
 * number from C_CALL_COUNT up or another answer.
 */
uint32_t bdj_c_call_count(uint32_t which, uint32_t answer);

/*
 * The remainder of x / y with the quotient truncated to an integer, exactly, as Java's drem and frem and C's fmod
 * define it (fmod.c): the module's own, since no library is linked.
 */
double bdj_fmod(double x, double y);
float bdj_fmodf(float x, float y);

/*
 * Collects the block (collect.c): marks from the `exact_count` exact roots at `roots_at`, the `maybe_count` numbers
 * that may be references after them, and the native threads the collection record at HEAP_COLLECTION lists, then frees
 * every unmarked object, as packages/bdj/src/jvm/collector.ts does. Answers a COLLECT_ result; the record holds the
 * answers and, on an error, its details.
 */
uint32_t bdj_collect(uint32_t roots_at, uint32_t exact_count, uint32_t maybe_count);

/*
 * CRC-32 (zlib's crc32) continuing from `crc` over the `len` bytes from index `off` of the byte[] at `arr`, into the
 * result area's RESULT_SUM: KERNEL_OK; or a refusal, writing nothing, when `arr` is no byte[] (arrays.h
 * bdj_array_span: KERNEL_BAD_ARRAY) or the range is not inside it (KERNEL_BAD_RANGE). A `len` of 0 answers `crc`.
 */
int32_t bdj_crc32(uint32_t crc, uint32_t arr, int32_t off, int32_t len);

/*
 * The CRC-32 register continued from `crc` over the `len` bytes from index `off` of the byte[] at `arr`, checked as
 * bdj_crc32 checks them: KERNEL_OK with the CRC-32 (zlib's crc32, with its inversions) in *out, or a refusal with *out
 * untouched. The loop's CRC calls use it; writes nothing in the block.
 */
int32_t bdj_crc32_of(uint32_t crc, uint32_t arr, int32_t off, int32_t len, uint32_t *out);

/*
 * The loop's C call C_CALL_DRAW_SPAN, BDGraphicsBase.drawSpanN(int x, int y, int length, int rgb) (draw.c): its
 * argument slots in place from the block address `args` (the receiver first, 8 bytes a slot), its parameter table at
 * `params` (c_params answered it, for C_PARAMS_DRAW_SPAN_WORDS words), the calling thread's monitor token
 * `thread_token` (its THREAD_TOKEN, never 0), and the objects' bounds `first` and `top` (BDJ_REF_OK). C_DONE with the
 * span drawn, the dirty area grown and the pixels drawn in *work, or C_LEAVE with nothing changed, in exactly the
 * cases layout.json's C_CALL_DRAW_SPAN names.
 */
uint32_t bdj_call_draw_span(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work);
/* BDGraphicsBase.fillRect(x, y, w, h) (draw.c): its arguments as bdj_call_draw_span's (5 slots), its table C_PARAMS_FILL_RECT_; C_DONE or C_BYTECODE. */
uint32_t bdj_call_fill_rect(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work);

/*
 * The loop's C call C_CALL_BACK_BUFFER_CLEAR, BDRootWindow.isBackBufferClear() (draw.c): the receiver's slot at `args`,
 * its parameter table at `params` (C_PARAMS_BACK_BUFFER_CLEAR_WORDS words), the objects' bounds `first` and `top`.
 * C_DONE with the boolean written at `args` (c_done) and the pixels read in *work, or C_LEAVE with nothing changed, in
 * exactly the cases layout.json's C_CALL_BACK_BUFFER_CLEAR names.
 */
int bdj_call_back_buffer_clear(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);

/*
 * The loop's C call C_CALL_DRAW_IMAGE, BDGraphicsBase.drawImageN(Image, dx, dy, dw, dh, sx, sy, sw, sh, flipX, flipY,
 * Color bg, ImageObserver) (draw.c), its arguments as bdj_call_draw_span's (14 slots; the parameter table of
 * C_PARAMS_DRAW_IMAGE_WORDS words). C_DONE with the boolean result written at `args` (c_done), the image drawn and the
 * dirty area grown where it draws, and the pixels drawn in *work; or C_LEAVE with nothing changed, in exactly the cases
 * layout.json's C_CALL_DRAW_IMAGE names.
 */
uint32_t bdj_call_draw_image(uint32_t args, uint32_t params, uint32_t thread_token, uint32_t first, uint32_t top, uint32_t *work);

/*
 * The loop's C call C_CALL_INFLATE_BYTES, Inflater.inflateBytes(long, byte[], int, int) (streams.c): the arguments at
 * `args` (this, the handle in one slot's two words, an unused slot, b, off, len), the parameter table at `params`
 * (C_PARAMS_INFLATE_BYTES_WORDS words), the heap's objects between `first` and `top`. C_DONE with the bytes written as
 * the result at `args` (c_done), the Inflater's off, len, finished and needDict fields stored, and the bytes read and
 * written in *work; or C_LEAVE, in exactly the cases layout.json's C_CALL_INFLATE_BYTES names, with the stream and the
 * fields as they were (or, for a fault zlib found, the stream in the mode that reports it again).
 */
uint32_t bdj_call_inflate_bytes(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);

/* Adler-32 (zlib's adler32) continuing from `adler`, over a byte[]'s range as bdj_crc32, with the same answers. */
int32_t bdj_adler32(uint32_t adler, uint32_t arr, int32_t off, int32_t len);

/*
 * FNV-1a, 64 bits, over the `len` bytes from index `off` of the byte[] at `arr` (the hash a class file is named by
 * where its name may not be, loader.ts fnv64Hex): its low word into the result area's RESULT_SUM and its high word into
 * RESULT_COUNT, KERNEL_OK; or a refusal, writing nothing, as bdj_crc32's.
 */
int32_t bdj_fnv64(uint32_t arr, int32_t off, int32_t len);

/*
 * Opens inflate stream `handle` (not open; streams.c), raw when `nowrap` is 1, zlib-wrapped when it is 0, by zlib's
 * inflateInit2 with -15 or 15 window bits. In WebAssembly the handle is a slot of the header's STREAM_ARENA (1 to
 * HEAP_STREAM_SLOTS), where the stream's state is kept, and `window` a byte[] of exactly INFLATE_WINDOW_BYTES that
 * becomes its window; natively the handle runs from 1 to STREAMS_MAX - 1, `window` must be 0, and the state and window
 * are taken from the memory bdj_stream_memory registered. KERNEL_OK; KERNEL_BAD_ARGUMENT for a `nowrap` over 1 or,
 * natively, a `window` other than 0; KERNEL_BAD_STREAM for a handle out of range or open already, a `window` that is no
 * such byte[], no memory registered or none given, or zlib refusing.
 */
int32_t bdj_inflate_open(uint32_t handle, uint32_t window, uint32_t nowrap);

/*
 * Inflates on open stream `handle` from the `in_len` bytes at index `in_off` of the byte[] at `in` (which may be 0,
 * for no input, only with `in_len` 0) into the `out_len` bytes at index `out_off` of the byte[] at `out`, with
 * Z_PARTIAL_FLUSH. KERNEL_OK with the result area's RESULT_IN (bytes consumed), RESULT_OUT (bytes written), RESULT_SUM
 * (the stream's running Adler-32; 1 for a raw stream), RESULT_ZLIB (zlib's code) and RESULT_MESSAGE (for Z_DATA_ERROR,
 * which of zlib's messages, else 0). A wrapped stream whose header asks for a preset dictionary answers Z_NEED_DICT
 * with its two header bytes consumed and an Adler-32 of 1, and again on every later call, consuming nothing. A
 * refusal, writing nothing: KERNEL_BAD_STREAM (the handle not open; in WebAssembly, its window array failing the
 * check), KERNEL_BAD_ARRAY, KERNEL_BAD_RANGE (arrays.h, for either array).
 */
int32_t bdj_inflate(uint32_t handle, uint32_t in, int32_t in_off, int32_t in_len, uint32_t out, int32_t out_off, int32_t out_len);

/*
 * Starts open stream `handle` again (zlib's inflateReset, keeping its window), its Adler-32 for Java back to 1:
 * KERNEL_OK, or KERNEL_BAD_STREAM as bdj_inflate answers it.
 */
int32_t bdj_inflate_reset(uint32_t handle);

/*
 * The Adler-32 Java's Inflater.getAdler answers for open stream `handle` (streams.c, struct bdj_stream's adler: 1
 * after the open or a reset, else the RESULT_SUM of the last inflate Java took the answer of) into RESULT_SUM:
 * KERNEL_OK; KERNEL_BAD_STREAM, writing nothing, for a handle not open.
 */
int32_t bdj_inflate_adler(uint32_t handle);

/*
 * Closes open stream `handle`: zlib's inflateEnd, its slot or native entry freed, natively its memory given back (a
 * window array is TypeScript's to let go). KERNEL_OK; KERNEL_BAD_STREAM for a handle not open.
 */
int32_t bdj_inflate_close(uint32_t handle);

/*
 * Rows of pixels from the int[] at `src` drawn into the int[] at `dst` (which may be the same array), as libbluray's
 * BDGraphicsBase.drawSpanN draws each (draw.c): row k, from 0 to `height` - 1 in that order, writes the `width`
 * elements from index `dst_at` + k * `dst_step` from the `width` from `src_at` + k * `src_step`. `op` is BLEND_SRC,
 * BLEND_SRC_OVER or BLEND_XOR, plus BLEND_FLIP_X to write each row from its end back; `extra_alpha_bits` is the
 * AlphaComposite's extra alpha as a float's bits, `xor_value` the XOR colour. KERNEL_OK; or a refusal, writing nothing:
 * KERNEL_BAD_ARGUMENT for another `op` or, with more than one row, a stride smaller than `width` in either array (rows
 * that overlap: a call is never more than one pass over each array), KERNEL_BAD_ARRAY for a reference that is not an
 * int[] (arrays.h), and KERNEL_BAD_RANGE for a negative `width` or `height` or a row of either array outside it,
 * checked for the first and last rows in 64 bits before anything is written.
 */
int32_t bdj_blend(uint32_t dst, int32_t dst_at, int32_t dst_step, uint32_t src, int32_t src_at, int32_t src_step, int32_t width, int32_t height,
                  uint32_t op, uint32_t extra_alpha_bits, int32_t xor_value);

/*
 * One colour along the `length` elements from index `at` of the int[] at `dst` (draw.c): BLEND_SRC sets them,
 * BLEND_SRC_OVER blends `colour` over each, BLEND_XOR xors each with it. KERNEL_OK; or a refusal, writing nothing:
 * KERNEL_BAD_ARGUMENT for another `op`, KERNEL_BAD_ARRAY or KERNEL_BAD_RANGE as arrays.h answers them.
 */
int32_t bdj_fill(uint32_t dst, int32_t at, int32_t length, uint32_t op, int32_t colour);

/*
 * `count` pixels from index `src_at` of `src` (an int[], or a byte[] with the flag PIXELS_BYTES, each taken & 0xff)
 * converted into the int[] `dst` from `dst_at`, in order, as an sRGB DirectColorModel with eight-bit components that is
 * not premultiplied converts them (pixels.c): pixel p becomes A << 24 | R << 16 | G << 8 | B with R = (p >> red) & 255,
 * red the low byte of `shifts`, G and B from its next two bytes, and A from its top byte, or 255 for PIXELS_NO_ALPHA.
 * KERNEL_OK; or a refusal, writing nothing: KERNEL_BAD_ARGUMENT for another flag or a shift above 24 (but
 * PIXELS_NO_ALPHA for alpha), KERNEL_BAD_ARRAY or KERNEL_BAD_RANGE as arrays.h answers them.
 */
int32_t bdj_pixels_direct(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t shifts, uint32_t flags);

/*
 * As bdj_pixels_direct, but pixel p becomes element (p & `mask`) of the int[] `table`, as an IndexColorModel converts it
 * (pixels.c); KERNEL_BAD_RANGE also for a `mask` that is negative or not below the table's length.
 */
int32_t bdj_pixels_indexed(uint32_t dst, int32_t dst_at, uint32_t src, int32_t src_at, int32_t count, uint32_t table, int32_t mask, uint32_t flags);

/*
 * `count` pixels of a defiltered PNG row (pixels.c): pixel k from the byte[] `row` at `spos` + k * step to element
 * `at` + k * `col_inc` of `out`, by `kind`: PNG_ROW_RGBA (step 4, to ARGB in an int[]), PNG_ROW_RGB (step 3, to RGB in an
 * int[], opaque unless it equals `transparent`) or PNG_ROW_BYTES (step 1, a byte copied into a byte[]). KERNEL_OK; or a
 * refusal, writing nothing: KERNEL_BAD_ARGUMENT for another kind, KERNEL_BAD_ARRAY as arrays.h answers it,
 * KERNEL_BAD_RANGE for a negative count or start, or a first or last pixel outside its array (in 64 bits).
 */
int32_t bdj_png_row(uint32_t kind, uint32_t row, int32_t spos, uint32_t out, int32_t at, int32_t col_inc, int32_t count, int32_t transparent);

/*
 * Rows y0 to y1, columns x0 to x1 (inclusive) of the int[] `src`, rows `stride` elements apart, copied to the same place
 * in the graphics plane of `plane_width` x `plane_height` pixels at `plane`, memory of the host's and not the block's
 * (plane.c, as packages/bdj/src/graphics-plane.ts draws): the change in the number of pixels with a non-zero alpha in
 * the result area's RESULT_COUNT. Row y's source is y * `stride` + x0, in 64 bits; the copy stops at the first row
 * whose span leaves `src`, the rows before it written and counted, as the TypeScript loop stops. KERNEL_OK; or a
 * refusal, writing nothing: KERNEL_BAD_ARGUMENT for a rectangle that is empty or not inside the plane, or a `plane`
 * that is null, misaligned or would pass the end of the address space; KERNEL_BAD_ARRAY as arrays.h answers it.
 * Exported in WebAssembly too, only so that tests compare it with TypeScript: there the player's module offers no
 * member for it.
 */
int32_t bdj_plane_copy(uint32_t *plane, int32_t plane_width, int32_t plane_height, uint32_t src, int32_t stride, int32_t x0, int32_t y0, int32_t x1, int32_t y1);

#ifndef __wasm__
/*
 * A native build: registers the allocator inflate streams take their state and window from (`take`, STREAM_SLOT_BYTES
 * plus INFLATE_WINDOW_BYTES at a time, 8-aligned, NULL when there is none) and give it back to (`give`). Memory
 * outside the block's reservation, so that no Java reference can name it. Until this is called every
 * bdj_inflate_open is refused.
 */
void bdj_stream_memory(void *(*take)(uint32_t bytes), void (*give)(void *at));
#endif

#ifndef __wasm__
/*
 * A native build: the block is at `base` from now on. Returns 0; or, for a base that is not 8-aligned (every 8-byte
 * value in the block is read in place, aligned), non-zero with nothing changed.
 */
int bdj_attach(uint8_t *base);
#endif

#endif
