/*
 * Original code for Seikou: the instruction loop. bdj_run carries out a Java thread's bytecode over the block (the
 * thread's values and frame records, threads.h; the method's code, tables.h) as the TypeScript interpreter does
 * (packages/bdj/src/jvm/interpreter.ts, run), instruction for instruction, and returns to TypeScript, with a reason
 * (an EXIT_ value of layout.h), whenever something is for TypeScript to do.
 *
 * Shape. One switch on the opcode word, its cases in numeric order with number labels, so that both builds (WebAssembly
 * and native, compiled from this same source) make one jump table. The pc, the sp, the locals' base, the code and
 * values pointers and the budget live in C locals while the loop runs; every return goes through EXIT, which first
 * stores the pc and the sp in the top frame's record and in the thread record, with the locals' base and the budget
 * left. Nothing is kept between runs except in the block.
 *
 * Code. A method's code in the block is one 32-bit word per bytecode byte at the same pcs (tables.ts, codeFor): an
 * opcode's word, then one word per operand byte, so a two-byte operand is two words, high byte first. A goto that the
 * class library's loop hooks replace (opcode word 0xcb: a TypeScript fast path for a whole known loop, which may
 * decline and then takes the goto) keeps the goto's operand; the loop exits at it (EXIT_HOOK) for TypeScript to run
 * the hook over the frame's locals and set the pc it answers, as the TypeScript interpreter does. A hook with a twin in C
 * (its method's METHOD_C_CALL, c_hook) is asked there first, and the loop goes on at the pc it answers when it is done.
 *
 * Values. A slot is 8 bytes (threads.h): an int, a float, a reference or a return address in its low 4 bytes with the
 * high 4 bytes written 0; a long or a double in all 8 bytes of its first slot, the second unused. Java's two-slot
 * accounting is kept (lload_2 reads local 2; local 3 is the unused half), so instructions that move raw slots (loads,
 * stores, dup and the rest, swap) move whole 8-byte slots, which is right for both categories.
 *
 * Java's arithmetic, with nothing left to C's undefined or implementation-defined behaviour: integer +, - and * and
 * negation wrap (done in unsigned); a division or remainder by zero exits with ArithmeticException before dividing,
 * and MIN / -1 is MIN and MIN % -1 is 0 by a test before dividing (C leaves both undefined; WebAssembly traps); shift
 * distances are masked (& 31, & 63), arithmetic right shifts are done on unsigned values with the sign filled in by
 * hand; float-to-integer conversions map NaN to 0 and saturate by explicit tests before the cast; i2b and i2s
 * sign-extend and i2c zero-extends by masks; a float's arithmetic is done in float and a double's in double, each
 * rounded once (IEC 60559, which both targets follow: round to nearest even, as JavaScript's Math.fround of a double
 * result is for +, -, * and /); fneg and dneg flip the sign bit; frem and drem are the module's exact fmod (fmod.c).
 * Values change type only through bit copies (bdj.h).
 *
 * The budget. Counted as the TypeScript interpreter counts it: before each instruction, the budget is tested and
 * taken down by one; with none left the loop exits with EXIT_BUDGET at that instruction, which has not run. An
 * instruction that exits for TypeScript has been counted.
 *
 * Trust. Code reaches the block only after the structural check (packages/bdj/src/jvm/native/code-check.ts, run by
 * codeFor): every instruction is defined and lies inside the code, every branch, switch target and handler lands on
 * an instruction, every local an instruction names is inside the frame's locals, and the operand stack's depth stays
 * between 0 and max_stack on every path, so the loop tests none of these. What the check cannot follow is a ret's
 * target, a value in a local: ret and wide ret take it only when the method's ret targets bitmap (METHOD_RET_TARGETS:
 * the pcs that follow its jsr and jsr_w instructions) has it, and otherwise exit with THROW_NEW_VERIFY. A pc outside
 * the code, and a switch table that would reach past it, still exit with EXIT_UNSUPPORTED (cheap tests that cost
 * nothing on the paths that matter). Types are not checked: a slot used as a kind it does not hold gives whatever
 * its bits mean.
 *
 * Quick forms. An instruction with a constant-pool operand (field access, ldc, new, the array allocations, checkcast,
 * instanceof), and newarray, cannot run as the class file has it: the loop exits with EXIT_RESOLVE, and TypeScript
 * resolves the operand and rewrites the instruction's words in place to a quick form (layout.json's "quick forms"),
 * whose operand words carry what the loop needs: a field's offset, a static slot's address, a class id, a constant's
 * bits. Those words are TypeScript's, and the loop trusts them. A static access or new of a class not yet initialised
 * becomes QUICK_NEEDS_INIT, which exits with EXIT_INIT_CLASS until TypeScript has initialised the class and rewritten
 * it; a quick static form therefore needs no test.
 *
 * Objects. A reference is a value on the stack, and the code check proves nothing of types, so every address the loop
 * forms from one is tested first (bdj.h BDJ_REF_OK and BDJ_SPAN_OK, against the first object and HEAP_TOP), and a
 * class id read from an object must have a live record; either failing exits with THROW_NEW_VERIFY. Code that uses
 * one object as another can still change that object's bytes, or another object's, as it can in the TypeScript
 * interpreter, but it reaches nothing outside the block's objects. Null is tested first wherever Java requires a
 * NullPointerException; an array store truncates the value to the element's bytes, a boolean[] keeping only bit 0;
 * baload and saload sign-extend, caload zero-extends; int-like fields are read and written as whole 32-bit words, as
 * the TypeScript interpreter reads and writes them.
 *
 * Allocation. new, newarray and anewarray allocate through bdj_alloc (alloc.c), which hands out zeroed memory, and
 * write the whole header before anything else; the new reference lives only on the operand stack. When bdj_alloc
 * refuses (it never collects, grows the block or opens the reserve), or the size passes what it takes, and always for
 * multianewarray, the loop exits with EXIT_NO_ROOM, its operands still on the stack, and TypeScript carries out the
 * whole instruction.
 *
 * The stack budget. No function here recurses or calls through a pointer, and the loop holds its state in a few
 * scalar locals; every function of the module is compiled with -Wframe-larger-than=1024 as an error, in both builds,
 * so the deepest chain of calls takes a few KiB at most of the stack NATIVE_AREA gives it (about 64 KiB).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "bdj.h"
#include "tables.h"
#include "threads.h"
#include "calls.h"

/*
 * A slot of the values area by index, and the code's word at `at`. In a native build each address is the block's base
 * plus an offset formed in uint32_t arithmetic, which wraps (bdj.h: every access is at the base plus a 32-bit offset).
 * In WebAssembly an address is an offset already and anything past the memory traps, so the forms are plain pointer
 * arithmetic, which lets the compiler fold a constant part (pc + 1, sp - 2) into the load or store instruction's own
 * offset; with the wrapping form it cannot, and the loop measured 4 to 14 per cent slower.
 */
#ifdef __wasm__
#define SLOT(i) ((uint8_t *)(uintptr_t)vals_off + ((uint32_t)(i) << 3))
#define CODE(at) (((const uint32_t *)(uintptr_t)code_off)[at])
#else
#define SLOT(i) bdj_addr((uint32_t)(vals_off + ((uint32_t)(i) << 3)))
#define CODE(at) bdj_u32((uint32_t)(code_off + ((uint32_t)(at) << 2)))
#endif
#define RAW(i) (*(uint64_t *)SLOT(i))
#define GET_I(i) (*(const int32_t *)SLOT(i))
#define GET_U(i) (*(const uint32_t *)SLOT(i))
#define SET_U(i, v) (RAW(i) = (uint64_t)(uint32_t)(v))
#define GET_L(i) (*(const int64_t *)SLOT(i))
#define SET_L(i, v) (*(int64_t *)SLOT(i) = (v))
#define GET_F(i) (*(const float *)SLOT(i))
#define SET_F(i, v) SET_U(i, float_bits(v))
#define GET_D(i) (*(const double *)SLOT(i))
#define SET_D(i, v) (*(double *)SLOT(i) = (v))

/* Operands from the code: an unsigned byte, a signed byte, a signed 16-bit and a signed 32-bit big-endian value. */
#define U1(at) CODE(at)
#define S1(at) (as_i32((U1(at) ^ 0x80u) - 0x80u))
#define U2(at) ((U1(at) << 8) | U1((at) + 1))
#define S2(at) (as_i32((U2(at) ^ 0x8000u) - 0x8000u))
#define S4(at) (as_i32((U1(at) << 24) | (U1((at) + 1) << 16) | (U1((at) + 2) << 8) | U1((at) + 3)))

/* Stores the loop's state in the frame and thread records, records an exit, and returns its kind. */
#define EXIT(kind, a, b)                                  \
  do {                                                    \
    bdj_frame_set_pc(f, pc);                              \
    bdj_frame_set_sp(f, sp);                              \
    bdj_thread_set_pc(t, pc);                             \
    bdj_thread_set_sp(t, sp);                             \
    bdj_thread_set_base(t, lb);                           \
    bdj_set_i32(t + BDJ_THREAD_BUDGET, budget);           \
    bdj_thread_exit(t, (kind), (uint32_t)(a), (uint32_t)(b)); \
    return (kind);                                        \
  } while (0)

/* Records the exception an unwind holds (0 for none) and the exception table entry it goes on at, in the thread record. */
#define PEND(e, i)                                  \
  do {                                              \
    bdj_set_u32(t + BDJ_THREAD_EXCEPTION, (e));     \
    bdj_set_u32(t + BDJ_THREAD_UNWIND_FROM, (i));   \
  } while (0)

/*
 * Takes the frame record at `f` as the frame running, with pc, sp and lb already its own: its method's live record
 * and code. A marker frame, or one whose method has no live record or no code written, exits with EXIT_UNSUPPORTED.
 */
#define ENTER_FRAME()                                                                \
  do {                                                                               \
    m = bdj_live_method(bdj_frame_method(f));                                        \
    code_off = m == 0 ? 0 : bdj_u32(m + BDJ_METHOD_CODE);                            \
    if ((bdj_frame_flags(f) & BDJ_FRAME_MARKER) != 0 || code_off == 0) EXIT(BDJ_EXIT_UNSUPPORTED, BDJ_NO_OPCODE, 0); \
    code_length = bdj_u32(m + BDJ_METHOD_CODE_LENGTH);                               \
    ret_targets = bdj_u32(m + BDJ_METHOD_RET_TARGETS);                               \
  } while (0)

/*
 * A reference's `bytes` bytes, tested (bdj.h BDJ_REF_OK) against the first object and HEAP_TOP as the loop holds them;
 * outside them the instruction exits with VerifyError, its detail the reference.
 */
#define NEED_REF(ref, bytes)                                                         \
  do {                                                                               \
    if (!BDJ_REF_OK(first, top, (ref), (bytes))) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, (ref)); \
  } while (0)

/*
 * The class id of the object at `ref` (tested with NEED_REF) into `id`, and its live record's address into `rec`; an
 * id with no live record exits with VerifyError, its detail the id.
 */
#define CLASS_OF(id, rec, ref)                                                       \
  do {                                                                               \
    NEED_REF((ref), BDJ_OBJECT_HEADER_BYTES);                                        \
    (id) = bdj_u32((ref) + BDJ_OBJECT_CLASS);                                        \
    (rec) = bdj_live_class(id);                                                      \
    if ((rec) == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, (id));            \
  } while (0)

/*
 * An array element's address, for a load or a store whose array reference is at stack slot `a` and index at slot `x`,
 * of `eb` bytes: declares `arr` and `at`. In Java's order: a null array throws NullPointerException, an index outside
 * the length (compared unsigned, so a negative one is outside) ArrayIndexOutOfBoundsException; then, since a forged
 * header can give any length, the element's bytes must lie below HEAP_TOP. Every exit leaves the stack as it was.
 */
#define ELEMENT(a, x, eb)                                                            \
  uint32_t arr = GET_U(a);                                                           \
  if (arr == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);             \
  NEED_REF(arr, BDJ_OBJECT_HEADER_BYTES);                                            \
  uint32_t index = GET_U(x);                                                         \
  if (index >= bdj_u32(arr + BDJ_OBJECT_LENGTH)) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_ARRAY_INDEX, index); \
  uint64_t at64 = (uint64_t)arr + BDJ_OBJECT_HEADER_BYTES + (uint64_t)index * (eb);  \
  if (!BDJ_SPAN_OK(top, at64, (eb))) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, arr); \
  uint32_t at = (uint32_t)at64

/* A branch: the instruction at pc jumps by `offset` when `taken`, else goes on `length` words further. */
#define BRANCH(taken, offset, length) (pc += (taken) ? (uint32_t)(offset) : (uint32_t)(length))

/* Java's float- and double-to-integer conversions: NaN is 0, a value out of range saturates, others truncate. */
static inline int32_t java_d2i(double d) {
  if (d != d) return 0;
  if (d >= 2147483647.0) return INT32_MAX;
  if (d <= -2147483648.0) return INT32_MIN;
  return (int32_t)d;
}
static inline int64_t java_d2l(double d) {
  if (d != d) return 0;
  if (d >= 0x1p63) return INT64_MAX;
  if (d <= -0x1p63) return INT64_MIN;
  return (int64_t)d;
}

/* An arithmetic right shift by n (0 to 31, or 0 to 63) on the bits of a signed value, the sign filled in by hand. */
static inline uint32_t shr32(uint32_t u, uint32_t n) {
  return (u & 0x80000000u) != 0 ? ~(~u >> n) : u >> n;
}
static inline uint64_t shr64(uint64_t u, uint32_t n) {
  return (u & 0x8000000000000000ull) != 0 ? ~(~u >> n) : u >> n;
}

/* Whether `to` is a pc the method's ret targets bitmap (at `targets`, 0 for none) holds. */
static inline int ret_target(uint32_t targets, uint32_t code_length, uint32_t to) {
  return targets != 0 && to < code_length && ((bdj_u32(targets + ((to >> 5) << 2)) >> (to & 31)) & 1u) != 0;
}

/*
 * Monitors (the layout's "monitor entry"): TypeScript gives an object its entry the first time its monitor is used,
 * and keeps the threads blocked on it; the loop takes, enters again and leaves a monitor in the common cases, and
 * leaves the rest to TypeScript (EXIT_MONITOR, or a call, a return or an unwind that exits).
 */

/*
 * The address of the monitor entry of the object at `o` (its header tested with NEED_REF): its OBJECT_MONITOR index
 * in the table, when that entry belongs to `o`; 0 otherwise.
 */
static inline uint32_t monitor_entry(uint32_t o) {
  uint32_t i = bdj_u32(o + BDJ_OBJECT_MONITOR);
  uint32_t table = bdj_u32(BDJ_HEAP_MONITORS);
  if (i == 0 || table == 0 || i >= bdj_u32(BDJ_HEAP_MONITORS_CAPACITY)) return 0;
  uint32_t e = table + i * BDJ_MONITOR_ENTRY_BYTES;
  return bdj_u32(e + BDJ_MONITOR_OBJECT) == o ? e : 0;
}

/*
 * Whether the monitor of the object at `o` (its header tested) is free for the thread whose token is `token`, as
 * intrinsics/common.ts monitorFree answers it, or more strictly: no monitor entry; or its entry, found as monitor_entry
 * finds it, owned by no thread or by this one, and no thread queued for it (MONITOR_QUEUED clear). An entry index the
 * loop cannot find is not free; an owned entry is never free for token 0, since an owner is never 0. The C calls
 * (calls.c, draw.c) test it.
 */
static inline int monitor_free(uint32_t o, uint32_t token) {
  if (bdj_u32(o + BDJ_OBJECT_MONITOR) == 0) return 1;
  uint32_t e = monitor_entry(o);
  if (e == 0) return 0;
  uint32_t owner = bdj_u32(e + BDJ_MONITOR_OWNER);
  if (owner != 0 && owner != token) return 0;
  return (bdj_u32(e + BDJ_MONITOR_FLAGS) & BDJ_MONITOR_QUEUED) == 0;
}

/*
 * Takes the monitor whose entry is at `e` for the thread whose token is `token` (not 0) when it is free, or enters it
 * again when the thread holds it: 1; 0, changing nothing, when another thread holds it or its count is at its limit.
 */
static inline int monitor_enter(uint32_t e, uint32_t token) {
  uint32_t owner = bdj_u32(e + BDJ_MONITOR_OWNER);
  if (owner == 0) {
    bdj_set_u32(e + BDJ_MONITOR_OWNER, token);
    bdj_set_u32(e + BDJ_MONITOR_COUNT, 1);
    return 1;
  }
  uint32_t count = bdj_u32(e + BDJ_MONITOR_COUNT);
  if (owner != token || count == UINT32_MAX) return 0;
  bdj_set_u32(e + BDJ_MONITOR_COUNT, count + 1);
  return 1;
}

/*
 * Whether the thread whose token is `token` (not 0) may leave the monitor whose entry is at `e` once in the loop: it
 * holds it, and a last release has no thread to hand it to (MONITOR_QUEUED clear).
 */
static inline int monitor_can_exit(uint32_t e, uint32_t token) {
  uint32_t count = bdj_u32(e + BDJ_MONITOR_COUNT);
  if (bdj_u32(e + BDJ_MONITOR_OWNER) != token || count == 0) return 0;
  return count > 1 || (bdj_u32(e + BDJ_MONITOR_FLAGS) & BDJ_MONITOR_QUEUED) == 0;
}

/* Leaves the monitor whose entry is at `e` once (monitor_can_exit said it may): at its last entry it is free. */
static inline void monitor_exit(uint32_t e) {
  uint32_t count = bdj_u32(e + BDJ_MONITOR_COUNT) - 1;
  bdj_set_u32(e + BDJ_MONITOR_COUNT, count);
  if (count == 0) bdj_set_u32(e + BDJ_MONITOR_OWNER, 0);
}

/*
 * Calls the loop finishes itself (the layout's "C calls", a method's METHOD_C_CALL). Each answers only its easy cases,
 * exactly as TypeScript's intrinsic or native answers them, and leaves every other call (any argument out of the
 * ordinary, anything that would throw, any reference that fails the loop's tests) to TypeScript with nothing changed,
 * which is then the one definition of what the call does. A reference is read only after BDJ_REF_OK passes for every
 * byte read through it, and an array's elements only after BDJ_SPAN_OK passes for all of them by its length word, which
 * a forged header can set to anything.
 */

/* The live class record of the object at `ref` (not 0), or 0 when the reference fails the loop's test or names no class. */
static inline uint32_t object_class(uint32_t first, uint32_t top, uint32_t ref) {
  if (!BDJ_REF_OK(first, top, ref, BDJ_OBJECT_HEADER_BYTES)) return 0;
  return bdj_live_class(bdj_u32(ref + BDJ_OBJECT_CLASS));
}

/*
 * The length of the array at `ref` when it is an array whose class record has the flag `kind` (CLASS_IS_ARRAY for any
 * array) and all of whose `eb`-byte elements lie below the top: 1, the length in *length. 0 otherwise (null included).
 */
static inline int array_of(uint32_t first, uint32_t top, uint32_t ref, uint32_t kind, uint32_t eb, uint32_t *length) {
  uint32_t rec = ref == 0 ? 0 : object_class(first, top, ref);
  if (rec == 0 || (bdj_u32(rec + BDJ_CLASS_FLAGS) & (BDJ_CLASS_IS_ARRAY | kind)) != (BDJ_CLASS_IS_ARRAY | kind)) return 0;
  uint32_t n = bdj_u32(ref + BDJ_OBJECT_LENGTH);
  if (!BDJ_SPAN_OK(top, (uint64_t)ref + BDJ_OBJECT_HEADER_BYTES, (uint64_t)n * eb)) return 0;
  *length = n;
  return 1;
}

/*
 * The CLASS_STRING_FIELDS word of the object at `ref` when its class has one and `ref` holds both its fields below the
 * top (and, with `string` set, when the class is CLASS_IS_STRING; else when it is not): the word, or 0.
 */
static inline uint32_t string_fields(uint32_t first, uint32_t top, uint32_t ref, int string) {
  uint32_t rec = ref == 0 ? 0 : object_class(first, top, ref);
  if (rec == 0) return 0;
  uint32_t fields = bdj_u32(rec + BDJ_CLASS_STRING_FIELDS);
  int is_string = (bdj_u32(rec + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_STRING) != 0;
  if (fields == 0 || is_string != string) return 0;
  uint32_t low = fields & 0xffffu, high = fields >> 16;
  if (!BDJ_REF_OK(first, top, ref, (low > high ? low : high) + 4u)) return 0;
  return fields;
}

/*
 * Copies `bytes` bytes at `from` to `to` as if through a temporary array (the ranges may overlap): in 4-byte words when
 * both addresses and the count are multiples of 4, else in 2-byte halves when of 2, else byte by byte.
 */
static void block_move(uint32_t to, uint32_t from, uint32_t bytes) {
  if (to == from || bytes == 0) return;
  uint32_t all = to | from | bytes;
  if ((all & 3u) == 0) {
    if (to < from) for (uint32_t i = 0; i < bytes; i += 4) bdj_set_u32(to + i, bdj_u32(from + i));
    else for (uint32_t i = bytes; i != 0;) i -= 4, bdj_set_u32(to + i, bdj_u32(from + i));
  } else if ((all & 1u) == 0) {
    if (to < from) for (uint32_t i = 0; i < bytes; i += 2) bdj_set_u16(to + i, bdj_u16(from + i));
    else for (uint32_t i = bytes; i != 0;) i -= 2, bdj_set_u16(to + i, bdj_u16(from + i));
  } else {
    if (to < from) for (uint32_t i = 0; i < bytes; i++) bdj_set_u8(to + i, bdj_u8(from + i));
    else for (uint32_t i = bytes; i != 0;) i--, bdj_set_u8(to + i, bdj_u8(from + i));
  }
}

/* The 31-based hash of the `n` chars at `at` (String.hashCode's). */
static inline uint32_t chars_hash(uint32_t at, uint32_t n) {
  uint32_t h = 0;
  for (uint32_t i = 0; i < n; i++) h = 31u * h + bdj_u16(at + 2u * i);
  return h;
}

/*
 * String.hashCode's answer for the String at `s`, whose fields word is `fields` (string_fields passed): its cached
 * hash, else the hash of its value, cached when the value is not empty; 1 with the hash in *out and the chars hashed in
 * *work, or 0 when its value is not a char[] it can read.
 */
static inline int string_hash(uint32_t first, uint32_t top, uint32_t s, uint32_t fields, uint32_t *out, uint32_t *work) {
  uint32_t h = bdj_u32(s + (fields >> 16));
  if (h == 0) {
    uint32_t value = bdj_u32(s + (fields & 0xffffu));
    uint32_t n;
    if (!array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n)) return 0;
    h = chars_hash(value + BDJ_OBJECT_HEADER_BYTES, n);
    if (n != 0) bdj_set_u32(s + (fields >> 16), h);
    *work = n;
  }
  *out = h;
  return 1;
}

/*
 * Whether `v`, a value a reference array whose class record is `arr_rec` is to hold, is null or a live object whose class
 * is assignable to the array's component class, as aastore tests it.
 */
static inline int storable_in(uint32_t first, uint32_t top, uint32_t arr_rec, uint32_t v) {
  if (v == 0) return 1;
  if (object_class(first, top, v) == 0) return 0;
  return bdj_is_assignable(bdj_u32(v + BDJ_OBJECT_CLASS), bdj_u32(arr_rec + BDJ_CLASS_COMPONENT));
}

/*
 * The parameter table of the call whose C call number is `which`, of the method whose live record is `cm` (its
 * METHOD_C_PARAMS, layout.json's C call parameters): the table's address when it is the payload of a live table object
 * (its start bit set, its class HEAP_TABLE_CLASS, its header at or above the first object) of at least `words` words,
 * all below the top, whose word 0 is `which`; else 0, and the call is left to TypeScript. A table names no JVM: the
 * tables keep a method's word naming only its own JVM's, and clear it when that JVM closes.
 */
static inline uint32_t c_params(uint32_t cm, uint32_t which, uint32_t words, uint32_t first, uint32_t top) {
  uint32_t p = bdj_u32(cm + BDJ_METHOD_C_PARAMS);
  uint32_t table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
  if (p < BDJ_TABLE_PAYLOAD || table == 0) return 0;
  uint32_t obj = p - BDJ_TABLE_PAYLOAD;
  if (!BDJ_REF_OK(first, top, obj, BDJ_OBJECT_HEADER_BYTES)) return 0;
  if (((bdj_u8(bdj_u32(BDJ_HEAP_STARTS) + (obj >> 6)) >> ((obj >> 3) & 7)) & 1) == 0) return 0;
  if (bdj_u32(obj + BDJ_OBJECT_CLASS) != table || bdj_u32(obj + BDJ_OBJECT_LENGTH) < words) return 0;
  if (!BDJ_SPAN_OK(top, p, (uint64_t)words * 4u)) return 0;
  return bdj_u32(p) == which ? p : 0;
}

/* Word `i` of the parameter table at `p` (c_params answered it, for at least i + 1 words). */
#define C_PARAM(p, i) bdj_u32((p) + 4u * (uint32_t)(i))

/*
 * Whether `off`, a field offset from a parameter table, names a 4-byte field inside an instance of `size` bytes (its
 * class's CLASS_INSTANCE_BYTES): past the header, 4-aligned, its bytes inside.
 */
static inline int int_field_ok(uint32_t off, uint32_t size) {
  return off >= BDJ_OBJECT_HEADER_BYTES && (off & 3u) == 0 && (uint64_t)off + 4u <= size;
}

/*
 * How many times each call number has answered each of C_LEAVE, C_DONE and C_BYTECODE (by the answer's value) since
 * the module was instantiated; the loop counts every answer c_call gives it. Static data, in NATIVE_AREA with the
 * module's other data; the counts wrap at 2^32.
 */
static uint32_t c_call_counts[BDJ_C_CALL_COUNT][3];

uint32_t bdj_c_call_count(uint32_t which, uint32_t answer) {
  return which < BDJ_C_CALL_COUNT && answer < 3 ? c_call_counts[which][answer] : 0;
}

/*
 * Argument slot `i` of the call c_call serves, read in place: its low word (an int-like value, a float's bits, a
 * reference, a long's or a double's low word) and its high word (a long's or a double's high word, in the slot of its
 * first half). `args` is the block address of the first argument slot (the receiver, for an instance method).
 */
#define C_ARG(i) bdj_u32(args + (uint32_t)(i) * BDJ_SLOT_BYTES + BDJ_SLOT_LOW)
#define C_ARG_HIGH(i) bdj_u32(args + (uint32_t)(i) * BDJ_SLOT_BYTES + BDJ_SLOT_HIGH)

/* C_DONE with the one-slot result `v` written where the arguments began (its high word 0, as SET_U writes a slot). */
static inline int c_done(uint32_t args, uint32_t v) {
  bdj_set_u64(args, v);
  return BDJ_C_DONE;
}

/*
 * C_DONE with the two-slot result `v` (a long, or a double's bits) written where the arguments began, as
 * bdj_native_done writes a native's long or double: all 64 bits in the first slot, low word first, and the second slot
 * left as it is (a long's or a double's second slot is unused); the loop's sp then passes both.
 */
static inline int c_done_wide(uint32_t args, uint64_t v) {
  bdj_set_u64(args, v);
  return BDJ_C_DONE;
}

/*
 * The call whose C call number is `which`, of the method whose live record is `cm`, made by a method whose live record
 * is `caller` on the thread whose monitor token is `token` (the thread record's THREAD_TOKEN, as the loop's own
 * monitor code uses it),
 * its argument slots in place from the block address `args` (the receiver first; 8 bytes a slot, read
 * through C_ARG and C_ARG_HIGH; a long's or a double's two words in the slot of its first half, the next slot unused).
 * Every argument a case uses is read into a local before anything is written. Answers:
 *   C_DONE, finished: the result, if the method has one, written at `args` (c_done for one slot, c_done_wide for a
 *     long or a double, laid out as bdj_native_done writes a native's two-slot result), and the elements touched in
 *     *work; the loop sets sp to the arguments' base plus the method's result slots;
 *   C_LEAVE, with nothing changed: TypeScript's, which is then the one definition of what the call does;
 *   C_BYTECODE, with nothing changed: the method's own bytecode is to run, given only where TypeScript's twin
 *     declines the same call; the loop enters it as an ordinary call when its code is written and it may (else as
 *     C_LEAVE).
 * A call that allocates does so through bdj_alloc, last but for its stores, so that one finding no room changes nothing.
 */
static int c_call(uint32_t which, uint32_t cm, uint32_t caller, uint32_t token, uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  switch (which) {
    case BDJ_C_CALL_MATH_MIN_INT: {
      uint32_t x = C_ARG(0), y = C_ARG(1);
      return c_done(args, as_i32(x) < as_i32(y) ? x : y);
    }
    case BDJ_C_CALL_MATH_MAX_INT: {
      uint32_t x = C_ARG(0), y = C_ARG(1);
      return c_done(args, as_i32(x) > as_i32(y) ? x : y);
    }
    case BDJ_C_CALL_ARRAYCOPY: {
      uint32_t src = C_ARG(0), dst = C_ARG(2);
      int32_t sp = as_i32(C_ARG(1)), dp = as_i32(C_ARG(3)), len = as_i32(C_ARG(4));
      uint32_t sr = src == 0 ? 0 : object_class(first, top, src);
      uint32_t dr = dst == 0 ? 0 : object_class(first, top, dst);
      if (sr == 0 || dr == 0) return BDJ_C_LEAVE;
      uint32_t table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
      uint32_t sid = bdj_u32(src + BDJ_OBJECT_CLASS), did = bdj_u32(dst + BDJ_OBJECT_CLASS);
      if (table != 0 && (sid == table || did == table)) return BDJ_C_LEAVE;
      uint32_t sf = bdj_u32(sr + BDJ_CLASS_FLAGS), df = bdj_u32(dr + BDJ_CLASS_FLAGS);
      if ((sf & df & BDJ_CLASS_IS_ARRAY) == 0) return BDJ_C_LEAVE;
      uint32_t sc = bdj_u32(sr + BDJ_CLASS_COMPONENT), dc = bdj_u32(dr + BDJ_CLASS_COMPONENT);
      if ((sf & BDJ_CLASS_IS_REF_ARRAY) == 0 || (df & BDJ_CLASS_IS_REF_ARRAY) == 0) {
        /* primitives: one component class (a short[] is not a char[]) */
        if (((sf | df) & BDJ_CLASS_IS_REF_ARRAY) != 0 || sc != dc) return BDJ_C_LEAVE;
      } else if (src != dst && sc != dc) {
        /* references needing no store check: into an Object[] */
        uint32_t dcr = bdj_live_class(dc);
        if (dcr == 0 || (bdj_u32(dcr + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_ROOT) == 0) return BDJ_C_LEAVE;
      }
      uint32_t eb = bdj_u32(sr + BDJ_CLASS_ELEMENT_BYTES);
      if ((eb != 1 && eb != 2 && eb != 4 && eb != 8) || bdj_u32(dr + BDJ_CLASS_ELEMENT_BYTES) != eb) return BDJ_C_LEAVE;
      uint32_t sn, dn;
      if (!array_of(first, top, src, 0, eb, &sn) || !array_of(first, top, dst, 0, eb, &dn)) return BDJ_C_LEAVE;
      if (sp < 0 || dp < 0 || len < 0) return BDJ_C_LEAVE;
      if ((uint64_t)(uint32_t)sp + (uint32_t)len > sn || (uint64_t)(uint32_t)dp + (uint32_t)len > dn) return BDJ_C_LEAVE;
      block_move(dst + BDJ_OBJECT_HEADER_BYTES + (uint32_t)dp * eb, src + BDJ_OBJECT_HEADER_BYTES + (uint32_t)sp * eb, (uint32_t)len * eb);
      *work = (uint32_t)len;
      return BDJ_C_DONE;
    }
    case BDJ_C_CALL_STRING_CHAR_AT: {
      uint32_t s = C_ARG(0), index = C_ARG(1);
      uint32_t fields = string_fields(first, top, s, 1);
      uint32_t value = fields == 0 ? 0 : bdj_u32(s + (fields & 0xffffu));
      uint32_t n;
      if (fields == 0 || !array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n) || index >= n) return BDJ_C_LEAVE;
      return c_done(args, bdj_u16(value + BDJ_OBJECT_HEADER_BYTES + 2u * index));
    }
    case BDJ_C_CALL_STRING_GET_CHARS: {
      uint32_t s = C_ARG(0), dst = C_ARG(3);
      int32_t begin = as_i32(C_ARG(1)), end = as_i32(C_ARG(2)), at = as_i32(C_ARG(4));
      uint32_t fields = string_fields(first, top, s, 1);
      uint32_t value = fields == 0 ? 0 : bdj_u32(s + (fields & 0xffffu));
      uint32_t n, dn;
      if (fields == 0 || !array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n)) return BDJ_C_LEAVE;
      if (!array_of(first, top, dst, BDJ_CLASS_IS_CHAR_ARRAY, 2, &dn)) return BDJ_C_LEAVE;
      if (begin < 0 || end < begin || (uint32_t)end > n || at < 0) return BDJ_C_LEAVE;
      uint32_t count = (uint32_t)(end - begin);
      if ((uint64_t)(uint32_t)at + count > dn) return BDJ_C_LEAVE;
      block_move(dst + BDJ_OBJECT_HEADER_BYTES + 2u * (uint32_t)at, value + BDJ_OBJECT_HEADER_BYTES + 2u * (uint32_t)begin, 2u * count);
      *work = count;
      return BDJ_C_DONE;
    }
    case BDJ_C_CALL_STRING_INDEX_OF: {
      uint32_t s = C_ARG(0);
      int32_t ch = as_i32(C_ARG(1)), from = as_i32(C_ARG(2));
      uint32_t fields = string_fields(first, top, s, 1);
      uint32_t value = fields == 0 ? 0 : bdj_u32(s + (fields & 0xffffu));
      uint32_t n;
      if (fields == 0 || !array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n)) return BDJ_C_LEAVE;
      if (from < 0) from = 0;
      else if ((uint32_t)from >= n) return c_done(args, UINT32_MAX);
      if (ch >= 0x10000) return BDJ_C_LEAVE;
      uint32_t at = value + BDJ_OBJECT_HEADER_BYTES;
      for (uint32_t i = (uint32_t)from; i < n; i++) {
        if ((int32_t)bdj_u16(at + 2u * i) == ch) {
          *work = i - (uint32_t)from;
          return c_done(args, i);
        }
      }
      *work = n - (uint32_t)from;
      return c_done(args, UINT32_MAX);
    }
    case BDJ_C_CALL_STRING_HASH_CODE: {
      uint32_t s = C_ARG(0);
      uint32_t fields = string_fields(first, top, s, 1);
      uint32_t h;
      if (fields == 0 || !string_hash(first, top, s, fields, &h, work)) return BDJ_C_LEAVE;
      return c_done(args, h);
    }
    case BDJ_C_CALL_STRING_EQUALS: {
      uint32_t s = C_ARG(0), o = C_ARG(1);
      if (s == o) return c_done(args, 1);
      if (o == 0) return c_done(args, 0);
      uint32_t orec = object_class(first, top, o);
      if (orec == 0) return BDJ_C_LEAVE;
      if (bdj_u32(o + BDJ_OBJECT_CLASS) != bdj_u32(cm + BDJ_METHOD_CLASS)) return c_done(args, 0);
      uint32_t sf = string_fields(first, top, s, 1), of = string_fields(first, top, o, 1);
      if (sf == 0 || of == 0) return BDJ_C_LEAVE;
      uint32_t va = bdj_u32(s + (sf & 0xffffu)), vb = bdj_u32(o + (of & 0xffffu));
      uint32_t na, nb;
      if (!array_of(first, top, va, BDJ_CLASS_IS_CHAR_ARRAY, 2, &na) || !array_of(first, top, vb, BDJ_CLASS_IS_CHAR_ARRAY, 2, &nb)) return BDJ_C_LEAVE;
      if (na != nb) return c_done(args, 0);
      for (uint32_t i = 0; i < na; i++) {
        if (bdj_u16(va + BDJ_OBJECT_HEADER_BYTES + 2u * i) != bdj_u16(vb + BDJ_OBJECT_HEADER_BYTES + 2u * i)) {
          *work = i;
          return c_done(args, 0);
        }
      }
      *work = na;
      return c_done(args, 1);
    }
    case BDJ_C_CALL_STRING_STARTS_WITH: {
      uint32_t s = C_ARG(0), p = C_ARG(1);
      int32_t off = as_i32(C_ARG(2));
      uint32_t sf = string_fields(first, top, s, 1);
      uint32_t pf = p == 0 ? 0 : string_fields(first, top, p, 1);
      if (sf == 0 || pf == 0) return BDJ_C_LEAVE;
      uint32_t va = bdj_u32(s + (sf & 0xffffu)), vp = bdj_u32(p + (pf & 0xffffu));
      uint32_t na, np;
      if (!array_of(first, top, va, BDJ_CLASS_IS_CHAR_ARRAY, 2, &na) || !array_of(first, top, vp, BDJ_CLASS_IS_CHAR_ARRAY, 2, &np)) return BDJ_C_LEAVE;
      if (off < 0 || (int64_t)off > (int64_t)na - (int64_t)np) return c_done(args, 0);
      for (uint32_t i = 0; i < np; i++) {
        if (bdj_u16(va + BDJ_OBJECT_HEADER_BYTES + 2u * ((uint32_t)off + i)) != bdj_u16(vp + BDJ_OBJECT_HEADER_BYTES + 2u * i)) {
          *work = i;
          return c_done(args, 0);
        }
      }
      *work = np;
      return c_done(args, 1);
    }
    case BDJ_C_CALL_APPEND_STRING: {
      uint32_t b = C_ARG(0), str = C_ARG(1);
      uint32_t cr = bdj_live_class(bdj_u32(cm + BDJ_METHOD_CLASS));
      uint32_t bf = string_fields(first, top, b, 0);
      if (cr == 0 || bf == 0 || bf != bdj_u32(cr + BDJ_CLASS_STRING_FIELDS)) return BDJ_C_LEAVE;
      /* null, appended as "null": the bytecode's, as TypeScript's twin declines it */
      if (str == 0) return BDJ_C_BYTECODE;
      uint32_t sf = string_fields(first, top, str, 1);
      if (sf == 0) return BDJ_C_LEAVE;
      uint32_t src = bdj_u32(str + (sf & 0xffffu)), value = bdj_u32(b + (bf & 0xffffu));
      uint32_t sn, vn;
      if (!array_of(first, top, src, BDJ_CLASS_IS_CHAR_ARRAY, 2, &sn) || !array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, &vn)) return BDJ_C_LEAVE;
      int32_t count = bdj_i32(b + (bf >> 16));
      if (count < 0) return BDJ_C_LEAVE;
      /* the builder must grow first: the bytecode's, as TypeScript's twin declines it */
      if ((uint64_t)(uint32_t)count + sn > vn) return BDJ_C_BYTECODE;
      block_move(value + BDJ_OBJECT_HEADER_BYTES + 2u * (uint32_t)count, src + BDJ_OBJECT_HEADER_BYTES, 2u * sn);
      bdj_set_u32(b + (bf >> 16), (uint32_t)count + sn);
      *work = sn;
      return c_done(args, b);
    }
    case BDJ_C_CALL_HASHMAP_HASH: {
      uint32_t key = C_ARG(0);
      if (key == 0) return c_done(args, 0);
      uint32_t krec = object_class(first, top, key);
      if (krec == 0) return BDJ_C_LEAVE;
      /* a key of any other class: its own hashCode, through the bytecode, as TypeScript's twin declines it */
      if ((bdj_u32(krec + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_STRING) == 0) return BDJ_C_BYTECODE;
      uint32_t fields = string_fields(first, top, key, 1);
      uint32_t h;
      if (fields == 0 || !string_hash(first, top, key, fields, &h, work)) return BDJ_C_LEAVE;
      return c_done(args, h ^ (h >> 16));
    }
    case BDJ_C_CALL_GET_CLASS: {
      uint32_t rec = object_class(first, top, C_ARG(0));
      uint32_t mirror = rec == 0 ? 0 : bdj_u32(rec + BDJ_CLASS_MIRROR);
      if (mirror == 0) return BDJ_C_LEAVE;
      return c_done(args, mirror);
    }
    case BDJ_C_CALL_STRING_FROM_CHARS: {
      uint32_t s = C_ARG(0), chars = C_ARG(1);
      int32_t offset = as_i32(C_ARG(2)), count = as_i32(C_ARG(3));
      uint32_t fields = string_fields(first, top, s, 1);
      uint32_t n;
      if (fields == 0) return BDJ_C_LEAVE;
      /* null chars, a count of 0 or below, or a range outside the chars: the bytecode's, as TypeScript's twin declines them */
      if (chars == 0) return BDJ_C_BYTECODE;
      if (!array_of(first, top, chars, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n)) return BDJ_C_LEAVE;
      if (offset < 0 || count <= 0 || (int64_t)offset > (int64_t)n - (int64_t)count) return BDJ_C_BYTECODE;
      /* the copy, of the chars' own class, whose element bytes the record gives (2: array_of checked the kind) */
      uint32_t id = bdj_u32(chars + BDJ_OBJECT_CLASS);
      uint32_t at = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 2u * (uint32_t)count);
      if (at == 0) return BDJ_C_LEAVE;
      bdj_set_u32(at + BDJ_OBJECT_CLASS, id);
      bdj_set_u32(at + BDJ_OBJECT_HASH, 0);
      bdj_set_u32(at + BDJ_OBJECT_MONITOR, 0);
      bdj_set_u32(at + BDJ_OBJECT_LENGTH, (uint32_t)count);
      block_move(at + BDJ_OBJECT_HEADER_BYTES, chars + BDJ_OBJECT_HEADER_BYTES + 2u * (uint32_t)offset, 2u * (uint32_t)count);
      bdj_set_u32(s + (fields & 0xffffu), at);
      *work = (uint32_t)count;
      return BDJ_C_DONE;
    }
    case BDJ_C_CALL_STRING_LAST_INDEX_OF: {
      uint32_t s = C_ARG(0);
      int32_t ch = as_i32(C_ARG(1)), from = as_i32(C_ARG(2));
      uint32_t fields = string_fields(first, top, s, 1);
      uint32_t value = fields == 0 ? 0 : bdj_u32(s + (fields & 0xffffu));
      uint32_t n;
      if (ch >= 0x10000 || fields == 0 || !array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n)) return BDJ_C_LEAVE;
      int64_t i = (int64_t)from < (int64_t)n - 1 ? (int64_t)from : (int64_t)n - 1;
      uint32_t at = value + BDJ_OBJECT_HEADER_BYTES;
      for (int64_t k = i; k >= 0; k--) {
        if ((int32_t)bdj_u16(at + 2u * (uint32_t)k) == ch) {
          *work = (uint32_t)(i - k);
          return c_done(args, (uint32_t)k);
        }
      }
      *work = i < 0 ? 0 : (uint32_t)(i + 1);
      return c_done(args, UINT32_MAX);
    }
    case BDJ_C_CALL_UNSAFE_GET_OBJECT:
    case BDJ_C_CALL_UNSAFE_PUT_OBJECT:
    case BDJ_C_CALL_UNSAFE_CAS_OBJECT: {
      /* the receiver (Unsafe) in slot 0, the array in slot 1, the offset a long in slots 2 and 3, the values after it */
      uint32_t o = C_ARG(1), index = C_ARG(2), index_high = C_ARG_HIGH(2);
      uint32_t v4 = which == BDJ_C_CALL_UNSAFE_GET_OBJECT ? 0 : C_ARG(4);
      uint32_t v5 = which == BDJ_C_CALL_UNSAFE_CAS_OBJECT ? C_ARG(5) : 0;
      uint32_t table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
      uint32_t n;
      /* a caller outside the class library: TypeScript's, whose natives test it */
      uint32_t cr = caller == 0 ? 0 : bdj_live_class(bdj_u32(caller + BDJ_METHOD_CLASS));
      if (cr == 0 || (bdj_u32(cr + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_LIBRARY) == 0) return BDJ_C_LEAVE;
      if (o == 0 || !array_of(first, top, o, BDJ_CLASS_IS_REF_ARRAY, 4, &n)) return BDJ_C_LEAVE;
      if (table != 0 && bdj_u32(o + BDJ_OBJECT_CLASS) == table) return BDJ_C_LEAVE;
      if (index_high != 0 || index >= n) return BDJ_C_LEAVE;
      /* a value of another class than the component's: TypeScript's, whose native tests it as the verifier types it */
      if (which != BDJ_C_CALL_UNSAFE_GET_OBJECT) {
        uint32_t v = which == BDJ_C_CALL_UNSAFE_PUT_OBJECT ? v4 : v5;
        if (!storable_in(first, top, bdj_live_class(bdj_u32(o + BDJ_OBJECT_CLASS)), v)) return BDJ_C_LEAVE;
      }
      uint32_t e = o + BDJ_OBJECT_HEADER_BYTES + 4u * index;
      if (which == BDJ_C_CALL_UNSAFE_GET_OBJECT) return c_done(args, bdj_u32(e));
      if (which == BDJ_C_CALL_UNSAFE_PUT_OBJECT) {
        bdj_set_u32(e, v4);
        return BDJ_C_DONE;
      }
      if (bdj_u32(e) != v4) return c_done(args, 0);
      bdj_set_u32(e, v5);
      return c_done(args, 1);
    }
    case BDJ_C_CALL_OBJECT_HASH_CODE: {
      uint32_t o = C_ARG(0);
      if (object_class(first, top, o) == 0) return BDJ_C_LEAVE;
      uint32_t h = bdj_u32(o + BDJ_OBJECT_HASH) & 0x7fffffffu;
      if (h == 0) return BDJ_C_LEAVE;
      return c_done(args, h);
    }
    case BDJ_C_CALL_INT_BITS_TO_FLOAT:
    case BDJ_C_CALL_FLOAT_TO_RAW_INT_BITS: {
      /* the bits as they are; a NaN (all exponent bits, a fraction) is TypeScript's */
      uint32_t bits = C_ARG(0);
      if ((bits & 0x7f800000u) == 0x7f800000u && (bits & 0x007fffffu) != 0) return BDJ_C_LEAVE;
      return c_done(args, bits);
    }
    case BDJ_C_CALL_CRC32_UPDATE_BYTES:
    case BDJ_C_CALL_PNG_UPDATE_CRC: {
      /*
       * (crc, b, off, len): the array and range tested by the kernels' own check, which reads nothing past the top.
       * The PNG form is the raw register, zlib's crc32 inverted on the way in and out. The standard CRC-32 is
       * computed: PNGImageDecoder's own crc_table is not read here, whereas the TypeScript twin tests that table and
       * runs it when it is not the standard one; the two differ only if that private table has been altered.
       */
      uint32_t crc = C_ARG(0), sum;
      int32_t len = as_i32(C_ARG(3));
      if (bdj_crc32_of(which == BDJ_C_CALL_PNG_UPDATE_CRC ? ~crc : crc, C_ARG(1), as_i32(C_ARG(2)), len, &sum) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
      *work = (uint32_t)len;
      return c_done(args, which == BDJ_C_CALL_PNG_UPDATE_CRC ? ~sum : sum);
    }
    case BDJ_C_CALL_RECTANGLE_INIT: {
      /* (this, x, y, width, height): the receiver's class assignable to the parameters' Rectangle, its fields inside it */
      uint32_t r = C_ARG(0), x = C_ARG(1), y = C_ARG(2), w = C_ARG(3), h = C_ARG(4);
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_RECTANGLE_INIT_WORDS, first, top);
      uint32_t rec = r == 0 || p == 0 ? 0 : object_class(first, top, r);
      if (rec == 0 || !bdj_is_assignable(bdj_u32(r + BDJ_OBJECT_CLASS), C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INIT_CLASS))) return BDJ_C_LEAVE;
      uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
      uint32_t ox = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INIT_X), oy = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INIT_Y);
      uint32_t ow = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INIT_WIDTH), oh = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INIT_HEIGHT);
      if (!int_field_ok(ox, size) || !int_field_ok(oy, size) || !int_field_ok(ow, size) || !int_field_ok(oh, size)) return BDJ_C_LEAVE;
      if (!BDJ_REF_OK(first, top, r, size)) return BDJ_C_LEAVE;
      bdj_set_u32(r + ox, x);
      bdj_set_u32(r + oy, y);
      bdj_set_u32(r + ow, w);
      bdj_set_u32(r + oh, h);
      *work = 4;
      return BDJ_C_DONE;
    }
    case BDJ_C_CALL_DRAW_SPAN: {
      /* (this, x, y, length, rgb): every test and the drawing in draw.c, beside the kernels it draws with */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_DRAW_SPAN_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return (int)bdj_call_draw_span(args, p, token, first, top, work);
    }
    case BDJ_C_CALL_FILL_RECT: {
      /* (this, x, y, w, h): every row as drawSpanN's call draws it, in draw.c */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_FILL_RECT_WORDS, first, top);
      if (p == 0) return BDJ_C_BYTECODE;
      return (int)bdj_call_fill_rect(args, p, token, first, top, work);
    }
    case BDJ_C_CALL_DRAW_IMAGE: {
      /* (this, img, dx, dy, dw, dh, sx, sy, sw, sh, flipX, flipY, bg, observer): in draw.c, as drawSpanN's */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_DRAW_IMAGE_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return (int)bdj_call_draw_image(args, p, token, first, top, work);
    }
    case BDJ_C_CALL_INFLATE_BYTES: {
      /* (this, handle, b, off, len): the inflaters' table, the stream and zlib in streams.c */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_INFLATE_BYTES_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return (int)bdj_call_inflate_bytes(args, p, first, top, work);
    }
    /* the class library's small routines, in calls.c */
    case BDJ_C_CALL_TABLE_SIZE_FOR:
      return bdj_call_table_size_for(args);
    case BDJ_C_CALL_LOWER_CASE_HASH:
      return bdj_call_lower_case_hash(args, first, top, work);
    case BDJ_C_CALL_NAME_IS_VALID:
      return bdj_call_name_is_valid(args, first, top, work);
    case BDJ_C_CALL_NORMALIZE:
      return bdj_call_normalize(args, first, top, work);
    case BDJ_C_CALL_PARSE_INT:
      return bdj_call_parse_int(args, first, top, work);
    case BDJ_C_CALL_BIG_MUL_ADD:
      return bdj_call_big_mul_add(args, work);
    case BDJ_C_CALL_BIG_ADD_ONE:
      return bdj_call_big_add_one(args, work);
    case BDJ_C_CALL_BIG_DESTRUCTIVE_MUL_ADD:
      return bdj_call_big_destructive_mul_add(args, work);
    case BDJ_C_CALL_B2I_BIG:
      return bdj_call_b2i_big(args, work);
    case BDJ_C_CALL_SHA_COMPRESS: {
      /* (this, buf, ofs): the receiver's state and W through the parameter table */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_SHA_COMPRESS_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_sha_compress(args, p, first, top, work);
    }
    case BDJ_C_CALL_ARRAY_LIST_GET: {
      /* (this, index) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_ARRAY_LIST_GET_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_array_list_get(args, p, first, top, work);
    }
    case BDJ_C_CALL_DIRECT_GET_RGB: {
      /* (this, pixel) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_DIRECT_GET_RGB_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_direct_get_rgb(args, p, first, top, work);
    }
    case BDJ_C_CALL_DIS_READ_INT:
    case BDJ_C_CALL_DIS_READ_UNSIGNED_SHORT: {
      /* (this): the stream under it a ByteArrayInputStream whose monitor this thread may take */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_DIS_READ_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_dis_read(args, p, which == BDJ_C_CALL_DIS_READ_INT ? 4u : 2u, token, first, top, work);
    }
    case BDJ_C_CALL_MANIFEST_READ_LINE: {
      /* (this, b, off, len) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_MANIFEST_READ_LINE_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_manifest_read_line(args, p, first, top, work);
    }
    case BDJ_C_CALL_BACK_BUFFER_CLEAR: {
      /* (this) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_BACK_BUFFER_CLEAR_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_back_buffer_clear(args, p, first, top, work);
    }
    /* the calls that allocate once, in calls.c */
    case BDJ_C_CALL_STRING_FROM_BYTES: {
      /* (this, bytes, offset, length, charsetName) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_STRING_FROM_BYTES_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_string_from_bytes(args, p, first, top, work);
    }
    case BDJ_C_CALL_COPY_OF_RANGE_CHARS: {
      /* (original, from, to) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_COPY_OF_RANGE_CHARS_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_copy_of_range_chars(args, p, first, top, work);
    }
    case BDJ_C_CALL_CLONE_ARRAY:
      /* (this) */
      return bdj_call_clone_array(args, first, top, work);
    case BDJ_C_CALL_RECTANGLE_INTERSECTION: {
      /* (this, r) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_rectangle_intersection(args, p, first, top, work);
    }
    case BDJ_C_CALL_RECTANGLE_IS_EMPTY:
    case BDJ_C_CALL_RECTANGLE_COPY:
    case BDJ_C_CALL_RECTANGLE_SET_BOUNDS_FROM:
    case BDJ_C_CALL_RECTANGLE_SET_BOUNDS:
    case BDJ_C_CALL_RECTANGLE_RESHAPE:
    case BDJ_C_CALL_RECTANGLE_SET_SIZE:
    case BDJ_C_CALL_RECTANGLE_RESIZE: {
      /* (this), (this, r), (this, x, y, width, height) or (this, width, height) */
      uint32_t p = c_params(cm, which, BDJ_C_PARAMS_RECTANGLE_FIELDS_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_call_rectangle_fields(which, args, p, first, top, work);
    }
    default:
      return BDJ_C_LEAVE;
  }
}

/*
 * The loop hook's twin whose number is `which`, of the method whose live record is `m`, at its hooked goto: the frame's
 * locals in place from the block address `locals`, the method's code `code_length` words. Answers as c_call does, but
 * for the frame: C_DONE with the locals the hook sets written and the pc the frame goes on at (below `code_length`) in
 * *to, the elements touched in *work; C_LEAVE, with nothing changed, for TypeScript's hook; C_BYTECODE, with nothing
 * changed, for the goto to be taken, given only where TypeScript's hook declines.
 */
static int c_hook(uint32_t which, uint32_t m, uint32_t locals, uint32_t code_length, uint32_t first, uint32_t top, uint32_t *work, uint32_t *to) {
  switch (which) {
    case BDJ_C_CALL_SET_PIXELS_INTS:
    case BDJ_C_CALL_SET_PIXELS_BYTES: {
      uint32_t p = c_params(m, which, BDJ_C_PARAMS_SET_PIXELS_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_hook_set_pixels(locals, bdj_u32(m + BDJ_METHOD_MAX_LOCALS), p, which == BDJ_C_CALL_SET_PIXELS_BYTES ? BDJ_PIXELS_BYTES : 0u, code_length, first, top, work, to);
    }
    case BDJ_C_CALL_BYTE_RUN: {
      uint32_t p = c_params(m, which, BDJ_C_PARAMS_BYTE_RUN_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_hook_byte_run(locals, bdj_u32(m + BDJ_METHOD_MAX_LOCALS), p, code_length, work, to);
    }
    case BDJ_C_CALL_BYTES_WIDEN: {
      uint32_t p = c_params(m, which, BDJ_C_PARAMS_BYTES_WIDEN_WORDS, first, top);
      if (p == 0) return BDJ_C_LEAVE;
      return bdj_hook_bytes_widen(locals, bdj_u32(m + BDJ_METHOD_MAX_LOCALS), p, code_length, work, to);
    }
    default:
      return BDJ_C_LEAVE;
  }
}

/* fcmpl and fcmpg, dcmpl and dcmpg: 1, -1 or 0, or `nan` when either is NaN. */
static inline int32_t compare_f(double a, double b, int32_t nan) {
  return a > b ? 1 : a < b ? -1 : a == b ? 0 : nan;
}

int32_t bdj_run(uint32_t t, int32_t budget) {
  uint32_t depth = bdj_thread_depth(t);
  if (depth == 0) {
    bdj_set_i32(t + BDJ_THREAD_BUDGET, budget);
    bdj_thread_exit(t, BDJ_EXIT_UNSUPPORTED, BDJ_NO_OPCODE, 0);
    return BDJ_EXIT_UNSUPPORTED;
  }
  /* the frame a return or an unwind does not leave in C (its depth and those below) */
  uint32_t entry = bdj_u32(t + BDJ_THREAD_ENTRY_DEPTH);
  if (entry == 0) entry = 1;
  /* the thread's areas, which TypeScript replaces only between runs */
  uint32_t frames_off = bdj_thread_frames(t);
  uint32_t frames_cap = bdj_thread_frames_capacity(t);
  uint32_t vals_off = bdj_thread_values(t);
  uint32_t vals_limit = bdj_thread_values_limit(t);
  /*
   * The values area as the thread's record names it, before any slot is read through it: the payload of a live table
   * object (its start bit set and its class HEAP_TABLE_CLASS, TABLE_PAYLOAD bytes before the area) whose length word
   * covers THREAD_VALUES_LIMIT slots, never more than THREAD_MAX_SLOTS, and which is neither the thread's record nor its
   * frames' table. A record a forged store has rewritten (a long's words over them) exits as an empty one does. Which
   * thread's table it is the record cannot tell (a table names no owner): a forgery pointing at another live table of
   * the right length still passes, and is then read as slots of plain values, as any table may be written over.
   */
  {
    uint32_t lo = bdj_u32(BDJ_HEAP_MARKS) + bdj_u32(BDJ_HEAP_MARKS_BYTES);
    uint32_t hi = bdj_u32(BDJ_HEAP_TOP);
    uint32_t obj = vals_off - BDJ_TABLE_PAYLOAD;
    uint32_t table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
    int whole = vals_off >= BDJ_TABLE_PAYLOAD && vals_limit <= BDJ_THREAD_MAX_SLOTS && BDJ_REF_OK(lo, hi, obj, BDJ_OBJECT_HEADER_BYTES) &&
                obj != t - BDJ_TABLE_PAYLOAD && obj != frames_off - BDJ_TABLE_PAYLOAD &&
                ((bdj_u8(bdj_u32(BDJ_HEAP_STARTS) + (obj >> 6)) >> ((obj >> 3) & 7)) & 1) != 0 && table != 0 &&
                bdj_u32(obj + BDJ_OBJECT_CLASS) == table;
    /* the length word counts 32-bit words; its words must end below the top as well as hold the slots */
    uint64_t words = whole ? (uint64_t)bdj_u32(obj + BDJ_OBJECT_LENGTH) : 0;
    if (!whole || words * 4u < (uint64_t)vals_limit * BDJ_SLOT_BYTES || (uint64_t)vals_off + words * 4u > (uint64_t)hi) {
      bdj_set_i32(t + BDJ_THREAD_BUDGET, budget);
      bdj_thread_exit(t, BDJ_EXIT_UNSUPPORTED, BDJ_NO_OPCODE, 0);
      return BDJ_EXIT_UNSUPPORTED;
    }
  }
  uint32_t f = frames_off + (depth - 1) * BDJ_FRAME_RECORD_BYTES;
  uint32_t pc = bdj_frame_pc(f);
  uint32_t sp = bdj_frame_sp(f);
  uint32_t lb = bdj_frame_base(f);
  uint32_t m;
  uint32_t code_off;
  uint32_t code_length;
  uint32_t ret_targets;
  ENTER_FRAME();
  /* where the block's objects begin and end (bdj.h BDJ_REF_OK); the top moves only when the loop allocates */
  uint32_t first = bdj_u32(BDJ_HEAP_MARKS) + bdj_u32(BDJ_HEAP_MARKS_BYTES);
  uint32_t top = bdj_u32(BDJ_HEAP_TOP);
  /* a call's state between its case and `invoke`: the method selected, the one resolved, the pc after the call */
  uint32_t callee = 0;
  uint32_t resolved = 0;
  /* a call's resolved method's record (the call site's), between its case and `invoke`; 0 when it is the callee's */
  uint32_t site = 0;
  uint32_t next = 0;
  /* a return's value slots, between its case and `ret` */
  uint32_t nret = 0;
  /* an unwind's state: the exception, and the exception table entry its search goes on at */
  uint32_t exc = bdj_u32(t + BDJ_THREAD_EXCEPTION);
  uint32_t from = exc != 0 ? bdj_u32(t + BDJ_THREAD_UNWIND_FROM) : 0;
  /* the thread's monitor token: what a monitor entry's owner holds while the thread owns it (0: the loop takes none) */
  uint32_t token = bdj_u32(t + BDJ_THREAD_TOKEN);

  /*
   * The outer loop runs once per exception thrown: the unwind at its head, then the instructions (the inner loop) from
   * the handler, or from the top frame's pc when there is no exception. An athrow or a pending exception leaves the
   * inner loop forward to `unwound`, so both loops stay reducible (a jump into the middle of the instruction loop from
   * outside it would make it irreducible, and the compiler's dispatch for that slows every instruction).
   */
  for (;;) {
  if (exc != 0) {
    /*
     * Throwing `exc` from the instruction at pc: the frame's exception table is searched from entry `from` for the
     * first entry whose range covers pc and whose catch class takes the exception (0 takes any); a match empties the
     * operand stack to the exception alone and continues at the handler. With none, the frame is popped and the
     * search goes on in its caller at its call's pc, until a frame TypeScript must pop (EXIT_THROW). Each entry looked
     * at and each frame popped costs one instruction of the budget, so an unwind ends with the budget like a run of
     * instructions (the exception and the entry to go on at kept in the thread record). An entry whose catch class is
     * not resolved exits for TypeScript to resolve it (EXIT_RESOLVE, RESOLVE_CATCH).
     */
    if (!BDJ_REF_OK(first, top, exc, BDJ_OBJECT_HEADER_BYTES)) {
      PEND(0, 0);
      EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, exc);
    }
    uint32_t ec = bdj_u32(exc + BDJ_OBJECT_CLASS);
    for (;;) {
      uint32_t count = bdj_u32(m + BDJ_METHOD_HANDLER_COUNT);
      uint32_t table = bdj_u32(m + BDJ_METHOD_HANDLERS);
      uint32_t handler = UINT32_MAX;
      for (uint32_t i = from; i < count; i++) {
        if (budget <= 0) {
          budget = 0;
          PEND(exc, i);
          EXIT(BDJ_EXIT_BUDGET, 0, 0);
        }
        budget--;
        uint32_t e = table + i * BDJ_HANDLER_BYTES;
        if (pc < bdj_u32(e + BDJ_HANDLER_START) || pc >= bdj_u32(e + BDJ_HANDLER_END)) continue;
        uint32_t c = bdj_u32(e + BDJ_HANDLER_CATCH);
        if ((c & BDJ_TABLE_UNRESOLVED) != 0) {
          PEND(exc, i);
          EXIT(BDJ_EXIT_RESOLVE, BDJ_RESOLVE_CATCH, i);
        }
        if (c == 0 || bdj_is_assignable(ec, c)) {
          handler = bdj_u32(e + BDJ_HANDLER_PC);
          break;
        }
      }
      if (handler != UINT32_MAX) {
        uint32_t locals = bdj_u32(m + BDJ_METHOD_MAX_LOCALS);
        uint32_t args = bdj_u32(m + BDJ_METHOD_ARG_SLOTS);
        sp = lb + (locals > args ? locals : args);
        SET_U(sp, exc);
        sp++;
        pc = handler;
        PEND(0, 0);
        exc = 0;
        break;
      }
      /* a frame holding a monitor the loop may not give back here (see `ret`) is TypeScript's to pop too */
      uint32_t held = 0;
      uint32_t fflags = bdj_frame_flags(f);
      if ((fflags & BDJ_FRAME_HOLDS_LOCK) != 0) {
        uint32_t lock = bdj_u32(f + BDJ_FRAME_LOCK);
        held = token == 0 || !BDJ_REF_OK(first, top, lock, BDJ_OBJECT_HEADER_BYTES) ? 0 : monitor_entry(lock);
        if (held != 0 && !monitor_can_exit(held, token)) held = 0;
      }
      if (depth <= entry || (fflags & BDJ_FRAME_HAS_CONTINUATION) != 0 || ((fflags & BDJ_FRAME_HOLDS_LOCK) != 0 && held == 0)) {
        PEND(exc, 0);
        EXIT(BDJ_EXIT_THROW, exc, 0);
      }
      if (budget <= 0) {
        budget = 0;
        PEND(exc, count);
        EXIT(BDJ_EXIT_BUDGET, 0, 0);
      }
      budget--;
      if (held != 0) monitor_exit(held);
      depth--;
      bdj_thread_set_depth(t, depth);
      f = frames_off + (depth - 1) * BDJ_FRAME_RECORD_BYTES;
      pc = bdj_frame_pc(f);
      sp = bdj_frame_sp(f);
      lb = bdj_frame_base(f);
      /* the exception stays in the record should the caller's frame be one the loop cannot run (ENTER_FRAME exits) */
      PEND(exc, 0);
      ENTER_FRAME();
      from = 0;
    }
  }

  for (;;) {
    if (budget <= 0) {
      budget = 0;
      EXIT(BDJ_EXIT_BUDGET, 0, 0);
    }
    budget--;
    if (pc >= code_length) EXIT(BDJ_EXIT_UNSUPPORTED, BDJ_NO_OPCODE, 0);
    uint32_t op = CODE(pc);
    switch (op) {
      case 0: /* nop */
        pc++;
        break;
      case 1: /* aconst_null */
        SET_U(sp, 0);
        sp++;
        pc++;
        break;
      case 2: /* iconst_m1 */
      case 3: /* iconst_0 */
      case 4: /* iconst_1 */
      case 5: /* iconst_2 */
      case 6: /* iconst_3 */
      case 7: /* iconst_4 */
      case 8: /* iconst_5 */
        SET_U(sp, op - 3u);
        sp++;
        pc++;
        break;
      case 9: /* lconst_0 */
      case 10: /* lconst_1 */
        SET_L(sp, (int64_t)(op - 9u));
        sp += 2;
        pc++;
        break;
      case 11: /* fconst_0 */
      case 12: /* fconst_1 */
      case 13: /* fconst_2 */
        SET_F(sp, (float)(op - 11u));
        sp++;
        pc++;
        break;
      case 14: /* dconst_0 */
      case 15: /* dconst_1 */
        SET_D(sp, (double)(op - 14u));
        sp += 2;
        pc++;
        break;
      case 16: /* bipush */
        SET_U(sp, (uint32_t)S1(pc + 1));
        sp++;
        pc += 2;
        break;
      case 17: /* sipush */
        SET_U(sp, (uint32_t)S2(pc + 1));
        sp++;
        pc += 3;
        break;
      case 18: /* ldc */
        EXIT(BDJ_EXIT_RESOLVE, op, U1(pc + 1));
      case 19: /* ldc_w */
      case 20: /* ldc2_w */
        EXIT(BDJ_EXIT_RESOLVE, op, U2(pc + 1));
      case 21: /* iload */
      case 23: /* fload */
      case 25: /* aload */
        RAW(sp) = RAW(lb + U1(pc + 1));
        sp++;
        pc += 2;
        break;
      case 22: /* lload */
      case 24: /* dload */
        RAW(sp) = RAW(lb + U1(pc + 1));
        sp += 2;
        pc += 2;
        break;
      case 26: /* iload_0 */
      case 27: /* iload_1 */
      case 28: /* iload_2 */
      case 29: /* iload_3 */
        RAW(sp) = RAW(lb + op - 26u);
        sp++;
        pc++;
        break;
      case 30: /* lload_0 */
      case 31: /* lload_1 */
      case 32: /* lload_2 */
      case 33: /* lload_3 */
        RAW(sp) = RAW(lb + op - 30u);
        sp += 2;
        pc++;
        break;
      case 34: /* fload_0 */
      case 35: /* fload_1 */
      case 36: /* fload_2 */
      case 37: /* fload_3 */
        RAW(sp) = RAW(lb + op - 34u);
        sp++;
        pc++;
        break;
      case 38: /* dload_0 */
      case 39: /* dload_1 */
      case 40: /* dload_2 */
      case 41: /* dload_3 */
        RAW(sp) = RAW(lb + op - 38u);
        sp += 2;
        pc++;
        break;
      case 42: /* aload_0 */
      case 43: /* aload_1 */
      case 44: /* aload_2 */
      case 45: /* aload_3 */
        RAW(sp) = RAW(lb + op - 42u);
        sp++;
        pc++;
        break;
      case 46: /* iaload */
      case 48: /* faload */
      case 50: { /* aaload */
        ELEMENT(sp - 2, sp - 1, 4);
        SET_U(sp - 2, bdj_u32(at));
        sp--;
        pc++;
        break;
      }
      case 47: /* laload */
      case 49: { /* daload */
        ELEMENT(sp - 2, sp - 1, 8);
        RAW(sp - 2) = bdj_u64(at);
        pc++;
        break;
      }
      case 51: { /* baload: sign-extended */
        ELEMENT(sp - 2, sp - 1, 1);
        SET_U(sp - 2, ((uint32_t)bdj_u8(at) ^ 0x80u) - 0x80u);
        sp--;
        pc++;
        break;
      }
      case 52: { /* caload: zero-extended */
        ELEMENT(sp - 2, sp - 1, 2);
        SET_U(sp - 2, (uint32_t)bdj_u16(at));
        sp--;
        pc++;
        break;
      }
      case 53: { /* saload: sign-extended */
        ELEMENT(sp - 2, sp - 1, 2);
        SET_U(sp - 2, ((uint32_t)bdj_u16(at) ^ 0x8000u) - 0x8000u);
        sp--;
        pc++;
        break;
      }
      case 54: /* istore */
      case 56: /* fstore */
      case 58: /* astore */
        sp--;
        RAW(lb + U1(pc + 1)) = RAW(sp);
        pc += 2;
        break;
      case 55: /* lstore */
      case 57: /* dstore */
        sp -= 2;
        RAW(lb + U1(pc + 1)) = RAW(sp);
        pc += 2;
        break;
      case 59: /* istore_0 */
      case 60: /* istore_1 */
      case 61: /* istore_2 */
      case 62: /* istore_3 */
        sp--;
        RAW(lb + op - 59u) = RAW(sp);
        pc++;
        break;
      case 63: /* lstore_0 */
      case 64: /* lstore_1 */
      case 65: /* lstore_2 */
      case 66: /* lstore_3 */
        sp -= 2;
        RAW(lb + op - 63u) = RAW(sp);
        pc++;
        break;
      case 67: /* fstore_0 */
      case 68: /* fstore_1 */
      case 69: /* fstore_2 */
      case 70: /* fstore_3 */
        sp--;
        RAW(lb + op - 67u) = RAW(sp);
        pc++;
        break;
      case 71: /* dstore_0 */
      case 72: /* dstore_1 */
      case 73: /* dstore_2 */
      case 74: /* dstore_3 */
        sp -= 2;
        RAW(lb + op - 71u) = RAW(sp);
        pc++;
        break;
      case 75: /* astore_0 */
      case 76: /* astore_1 */
      case 77: /* astore_2 */
      case 78: /* astore_3 */
        sp--;
        RAW(lb + op - 75u) = RAW(sp);
        pc++;
        break;
      case 79: /* iastore */
      case 81: { /* fastore */
        ELEMENT(sp - 3, sp - 2, 4);
        bdj_set_u32(at, GET_U(sp - 1));
        sp -= 3;
        pc++;
        break;
      }
      case 80: /* lastore */
      case 82: { /* dastore */
        ELEMENT(sp - 4, sp - 3, 8);
        bdj_set_u64(at, RAW(sp - 2));
        sp -= 4;
        pc++;
        break;
      }
      case 83: { /* aastore */
        ELEMENT(sp - 3, sp - 2, 4);
        uint32_t v = GET_U(sp - 1);
        if (v != 0) {
          uint32_t vc;
          uint32_t vr;
          uint32_t ac;
          uint32_t ar;
          CLASS_OF(vc, vr, v);
          CLASS_OF(ac, ar, arr);
          (void)vr;
          (void)ac;
          if (!bdj_is_assignable(vc, bdj_u32(ar + BDJ_CLASS_COMPONENT))) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_ARRAY_STORE, vc);
        }
        bdj_set_u32(at, v);
        sp -= 3;
        pc++;
        break;
      }
      case 84: { /* bastore: a boolean[] keeps the low bit, a byte[] the low 8 */
        ELEMENT(sp - 3, sp - 2, 1);
        uint32_t ac;
        uint32_t ar;
        CLASS_OF(ac, ar, arr);
        (void)ac;
        uint32_t v = GET_U(sp - 1);
        bdj_set_u8(at, (uint8_t)((bdj_u32(ar + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_BOOLEAN_ARRAY) != 0 ? v & 1u : v & 0xffu));
        sp -= 3;
        pc++;
        break;
      }
      case 85: /* castore */
      case 86: { /* sastore */
        ELEMENT(sp - 3, sp - 2, 2);
        bdj_set_u16(at, (uint16_t)(GET_U(sp - 1) & 0xffffu));
        sp -= 3;
        pc++;
        break;
      }
      case 87: /* pop */
        sp--;
        pc++;
        break;
      case 88: /* pop2 */
        sp -= 2;
        pc++;
        break;
      case 89: /* dup */
        RAW(sp) = RAW(sp - 1);
        sp++;
        pc++;
        break;
      case 90: { /* dup_x1 */
        uint64_t v1 = RAW(sp - 1);
        RAW(sp - 1) = RAW(sp - 2);
        RAW(sp - 2) = v1;
        RAW(sp) = v1;
        sp++;
        pc++;
        break;
      }
      case 91: { /* dup_x2 */
        uint64_t v1 = RAW(sp - 1);
        RAW(sp - 1) = RAW(sp - 2);
        RAW(sp - 2) = RAW(sp - 3);
        RAW(sp - 3) = v1;
        RAW(sp) = v1;
        sp++;
        pc++;
        break;
      }
      case 92: /* dup2 */
        RAW(sp) = RAW(sp - 2);
        RAW(sp + 1) = RAW(sp - 1);
        sp += 2;
        pc++;
        break;
      case 93: { /* dup2_x1 */
        uint64_t v1 = RAW(sp - 1);
        uint64_t v2 = RAW(sp - 2);
        uint64_t v3 = RAW(sp - 3);
        RAW(sp - 3) = v2;
        RAW(sp - 2) = v1;
        RAW(sp - 1) = v3;
        RAW(sp) = v2;
        RAW(sp + 1) = v1;
        sp += 2;
        pc++;
        break;
      }
      case 94: { /* dup2_x2 */
        uint64_t v1 = RAW(sp - 1);
        uint64_t v2 = RAW(sp - 2);
        uint64_t v3 = RAW(sp - 3);
        uint64_t v4 = RAW(sp - 4);
        RAW(sp - 4) = v2;
        RAW(sp - 3) = v1;
        RAW(sp - 2) = v4;
        RAW(sp - 1) = v3;
        RAW(sp) = v2;
        RAW(sp + 1) = v1;
        sp += 2;
        pc++;
        break;
      }
      case 95: { /* swap */
        uint64_t v1 = RAW(sp - 1);
        RAW(sp - 1) = RAW(sp - 2);
        RAW(sp - 2) = v1;
        pc++;
        break;
      }
      case 96: /* iadd */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) + GET_U(sp));
        pc++;
        break;
      case 97: /* ladd */
        sp -= 2;
        RAW(sp - 2) = RAW(sp - 2) + RAW(sp);
        pc++;
        break;
      case 98: /* fadd */
        sp--;
        SET_F(sp - 1, GET_F(sp - 1) + GET_F(sp));
        pc++;
        break;
      case 99: /* dadd */
        sp -= 2;
        SET_D(sp - 2, GET_D(sp - 2) + GET_D(sp));
        pc++;
        break;
      case 100: /* isub */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) - GET_U(sp));
        pc++;
        break;
      case 101: /* lsub */
        sp -= 2;
        RAW(sp - 2) = RAW(sp - 2) - RAW(sp);
        pc++;
        break;
      case 102: /* fsub */
        sp--;
        SET_F(sp - 1, GET_F(sp - 1) - GET_F(sp));
        pc++;
        break;
      case 103: /* dsub */
        sp -= 2;
        SET_D(sp - 2, GET_D(sp - 2) - GET_D(sp));
        pc++;
        break;
      case 104: /* imul */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) * GET_U(sp));
        pc++;
        break;
      case 105: /* lmul */
        sp -= 2;
        RAW(sp - 2) = RAW(sp - 2) * RAW(sp);
        pc++;
        break;
      case 106: /* fmul */
        sp--;
        SET_F(sp - 1, GET_F(sp - 1) * GET_F(sp));
        pc++;
        break;
      case 107: /* dmul */
        sp -= 2;
        SET_D(sp - 2, GET_D(sp - 2) * GET_D(sp));
        pc++;
        break;
      case 108: { /* idiv */
        int32_t b = GET_I(sp - 1);
        if (b == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_ARITHMETIC, 0);
        int32_t a = GET_I(sp - 2);
        /* MIN / -1 overflows: Java's answer is MIN, which 0 - a in unsigned gives, as it gives -a for every other a */
        sp--;
        SET_U(sp - 1, b == -1 ? 0u - (uint32_t)a : (uint32_t)(a / b));
        pc++;
        break;
      }
      case 109: { /* ldiv */
        int64_t b = GET_L(sp - 2);
        if (b == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_ARITHMETIC, 0);
        int64_t a = GET_L(sp - 4);
        sp -= 2;
        RAW(sp - 2) = b == -1 ? 0u - (uint64_t)a : (uint64_t)(a / b);
        pc++;
        break;
      }
      case 110: /* fdiv */
        sp--;
        SET_F(sp - 1, GET_F(sp - 1) / GET_F(sp));
        pc++;
        break;
      case 111: /* ddiv */
        sp -= 2;
        SET_D(sp - 2, GET_D(sp - 2) / GET_D(sp));
        pc++;
        break;
      case 112: { /* irem */
        int32_t b = GET_I(sp - 1);
        if (b == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_ARITHMETIC, 0);
        int32_t a = GET_I(sp - 2);
        /* anything % -1 is 0, MIN % -1 included (which C leaves undefined) */
        sp--;
        SET_U(sp - 1, b == -1 ? 0u : (uint32_t)(a % b));
        pc++;
        break;
      }
      case 113: { /* lrem */
        int64_t b = GET_L(sp - 2);
        if (b == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_ARITHMETIC, 0);
        int64_t a = GET_L(sp - 4);
        sp -= 2;
        RAW(sp - 2) = b == -1 ? 0u : (uint64_t)(a % b);
        pc++;
        break;
      }
      case 114: /* frem */
        sp--;
        SET_F(sp - 1, bdj_fmodf(GET_F(sp - 1), GET_F(sp)));
        pc++;
        break;
      case 115: /* drem */
        sp -= 2;
        SET_D(sp - 2, bdj_fmod(GET_D(sp - 2), GET_D(sp)));
        pc++;
        break;
      case 116: /* ineg */
        SET_U(sp - 1, 0u - GET_U(sp - 1));
        pc++;
        break;
      case 117: /* lneg */
        RAW(sp - 2) = 0u - RAW(sp - 2);
        pc++;
        break;
      case 118: /* fneg */
        SET_U(sp - 1, GET_U(sp - 1) ^ 0x80000000u);
        pc++;
        break;
      case 119: /* dneg */
        RAW(sp - 2) ^= 0x8000000000000000ull;
        pc++;
        break;
      case 120: /* ishl */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) << (GET_U(sp) & 31u));
        pc++;
        break;
      case 121: /* lshl */
        sp--;
        RAW(sp - 2) = RAW(sp - 2) << (GET_U(sp) & 63u);
        pc++;
        break;
      case 122: /* ishr */
        sp--;
        SET_U(sp - 1, shr32(GET_U(sp - 1), GET_U(sp) & 31u));
        pc++;
        break;
      case 123: /* lshr */
        sp--;
        RAW(sp - 2) = shr64(RAW(sp - 2), GET_U(sp) & 63u);
        pc++;
        break;
      case 124: /* iushr */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) >> (GET_U(sp) & 31u));
        pc++;
        break;
      case 125: /* lushr */
        sp--;
        RAW(sp - 2) = RAW(sp - 2) >> (GET_U(sp) & 63u);
        pc++;
        break;
      case 126: /* iand */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) & GET_U(sp));
        pc++;
        break;
      case 127: /* land */
        sp -= 2;
        RAW(sp - 2) &= RAW(sp);
        pc++;
        break;
      case 128: /* ior */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) | GET_U(sp));
        pc++;
        break;
      case 129: /* lor */
        sp -= 2;
        RAW(sp - 2) |= RAW(sp);
        pc++;
        break;
      case 130: /* ixor */
        sp--;
        SET_U(sp - 1, GET_U(sp - 1) ^ GET_U(sp));
        pc++;
        break;
      case 131: /* lxor */
        sp -= 2;
        RAW(sp - 2) ^= RAW(sp);
        pc++;
        break;
      case 132: { /* iinc */
        uint32_t n = lb + U1(pc + 1);
        SET_U(n, GET_U(n) + (uint32_t)S1(pc + 2));
        pc += 3;
        break;
      }
      case 133: /* i2l */
        SET_L(sp - 1, (int64_t)GET_I(sp - 1));
        sp++;
        pc++;
        break;
      case 134: /* i2f */
        SET_F(sp - 1, (float)GET_I(sp - 1));
        pc++;
        break;
      case 135: /* i2d */
        SET_D(sp - 1, (double)GET_I(sp - 1));
        sp++;
        pc++;
        break;
      case 136: /* l2i */
        sp--;
        SET_U(sp - 1, (uint32_t)RAW(sp - 1));
        pc++;
        break;
      case 137: /* l2f */
        sp--;
        SET_F(sp - 1, (float)GET_L(sp - 1));
        pc++;
        break;
      case 138: /* l2d */
        SET_D(sp - 2, (double)GET_L(sp - 2));
        pc++;
        break;
      case 139: /* f2i */
        SET_U(sp - 1, (uint32_t)java_d2i((double)GET_F(sp - 1)));
        pc++;
        break;
      case 140: /* f2l */
        SET_L(sp - 1, java_d2l((double)GET_F(sp - 1)));
        sp++;
        pc++;
        break;
      case 141: /* f2d */
        SET_D(sp - 1, (double)GET_F(sp - 1));
        sp++;
        pc++;
        break;
      case 142: /* d2i */
        sp--;
        SET_U(sp - 1, (uint32_t)java_d2i(GET_D(sp - 1)));
        pc++;
        break;
      case 143: /* d2l */
        SET_L(sp - 2, java_d2l(GET_D(sp - 2)));
        pc++;
        break;
      case 144: /* d2f */
        sp--;
        SET_F(sp - 1, (float)GET_D(sp - 1));
        pc++;
        break;
      case 145: /* i2b */
        SET_U(sp - 1, ((GET_U(sp - 1) & 0xffu) ^ 0x80u) - 0x80u);
        pc++;
        break;
      case 146: /* i2c */
        SET_U(sp - 1, GET_U(sp - 1) & 0xffffu);
        pc++;
        break;
      case 147: /* i2s */
        SET_U(sp - 1, ((GET_U(sp - 1) & 0xffffu) ^ 0x8000u) - 0x8000u);
        pc++;
        break;
      case 148: { /* lcmp */
        int64_t a = GET_L(sp - 4);
        int64_t b = GET_L(sp - 2);
        sp -= 3;
        SET_U(sp - 1, (uint32_t)(a > b ? 1 : a < b ? -1 : 0));
        pc++;
        break;
      }
      case 149: /* fcmpl */
      case 150: /* fcmpg */
        sp--;
        SET_U(sp - 1, (uint32_t)compare_f(GET_F(sp - 1), GET_F(sp), op == 149 ? -1 : 1));
        pc++;
        break;
      case 151: /* dcmpl */
      case 152: { /* dcmpg */
        double a = GET_D(sp - 4);
        double b = GET_D(sp - 2);
        sp -= 3;
        SET_U(sp - 1, (uint32_t)compare_f(a, b, op == 151 ? -1 : 1));
        pc++;
        break;
      }
      case 153: /* ifeq */
        sp--;
        BRANCH(GET_I(sp) == 0, S2(pc + 1), 3);
        break;
      case 154: /* ifne */
        sp--;
        BRANCH(GET_I(sp) != 0, S2(pc + 1), 3);
        break;
      case 155: /* iflt */
        sp--;
        BRANCH(GET_I(sp) < 0, S2(pc + 1), 3);
        break;
      case 156: /* ifge */
        sp--;
        BRANCH(GET_I(sp) >= 0, S2(pc + 1), 3);
        break;
      case 157: /* ifgt */
        sp--;
        BRANCH(GET_I(sp) > 0, S2(pc + 1), 3);
        break;
      case 158: /* ifle */
        sp--;
        BRANCH(GET_I(sp) <= 0, S2(pc + 1), 3);
        break;
      case 159: /* if_icmpeq */
        sp -= 2;
        BRANCH(GET_I(sp) == GET_I(sp + 1), S2(pc + 1), 3);
        break;
      case 160: /* if_icmpne */
        sp -= 2;
        BRANCH(GET_I(sp) != GET_I(sp + 1), S2(pc + 1), 3);
        break;
      case 161: /* if_icmplt */
        sp -= 2;
        BRANCH(GET_I(sp) < GET_I(sp + 1), S2(pc + 1), 3);
        break;
      case 162: /* if_icmpge */
        sp -= 2;
        BRANCH(GET_I(sp) >= GET_I(sp + 1), S2(pc + 1), 3);
        break;
      case 163: /* if_icmpgt */
        sp -= 2;
        BRANCH(GET_I(sp) > GET_I(sp + 1), S2(pc + 1), 3);
        break;
      case 164: /* if_icmple */
        sp -= 2;
        BRANCH(GET_I(sp) <= GET_I(sp + 1), S2(pc + 1), 3);
        break;
      case 165: /* if_acmpeq */
        sp -= 2;
        BRANCH(GET_U(sp) == GET_U(sp + 1), S2(pc + 1), 3);
        break;
      case 166: /* if_acmpne */
        sp -= 2;
        BRANCH(GET_U(sp) != GET_U(sp + 1), S2(pc + 1), 3);
        break;
      case 167: /* goto */
        pc += (uint32_t)S2(pc + 1);
        break;
      case 168: /* jsr */
        SET_U(sp, pc + 3);
        sp++;
        pc += (uint32_t)S2(pc + 1);
        break;
      case 169: { /* ret */
        uint32_t to = GET_U(lb + U1(pc + 1));
        if (!ret_target(ret_targets, code_length, to)) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, to);
        pc = to;
        break;
      }
      case 170: { /* tableswitch */
        uint32_t p = (pc + 4) & ~3u;
        if (p + 12 > code_length) EXIT(BDJ_EXIT_UNSUPPORTED, op, 0);
        int32_t low = S4(p + 4);
        int32_t high = S4(p + 8);
        /* the table's entries, high - low + 1 (none when low > high, where every key takes the default, as in the
         * TypeScript interpreter), counted in 64 bits so that no bound can wrap */
        if (low <= high && (int64_t)p + 12 + 4 * ((int64_t)high - low + 1) > (int64_t)code_length) EXIT(BDJ_EXIT_UNSUPPORTED, op, 0);
        sp--;
        int32_t i = GET_I(sp);
        pc += (uint32_t)(i < low || i > high ? S4(p) : S4(p + 12 + ((uint32_t)i - (uint32_t)low) * 4));
        break;
      }
      case 171: { /* lookupswitch */
        uint32_t p = (pc + 4) & ~3u;
        if (p + 8 > code_length) EXIT(BDJ_EXIT_UNSUPPORTED, op, 0);
        int32_t pairs = S4(p + 4);
        if (pairs < 0 || (int64_t)p + 8 + 8 * (int64_t)pairs > (int64_t)code_length) EXIT(BDJ_EXIT_UNSUPPORTED, op, 0);
        sp--;
        int32_t key = GET_I(sp);
        int32_t offset = S4(p);
        /* a binary search of the pairs, sorted by key, as the TypeScript interpreter searches them */
        int32_t lo = 0;
        int32_t hi = pairs - 1;
        while (lo <= hi) {
          int32_t mid = lo + (hi - lo) / 2;
          int32_t k = S4(p + 8 + (uint32_t)mid * 8);
          if (k < key) {
            lo = mid + 1;
          } else if (k > key) {
            hi = mid - 1;
          } else {
            offset = S4(p + 12 + (uint32_t)mid * 8);
            break;
          }
        }
        pc += (uint32_t)offset;
        break;
      }
      case 172: /* ireturn */
      case 174: /* freturn */
      case 176: /* areturn */
        sp--;
        RAW(lb) = RAW(sp);
        nret = 1;
        goto ret;
      case 173: /* lreturn */
      case 175: /* dreturn */
        sp -= 2;
        RAW(lb) = RAW(sp);
        nret = 2;
        goto ret;
      case 177: /* return */
        nret = 0;
        goto ret;
      case 178: /* getstatic */
      case 179: /* putstatic */
      case 180: /* getfield */
      case 181: /* putfield */
      case 187: /* new */
      case 189: /* anewarray */
        EXIT(BDJ_EXIT_RESOLVE, op, U2(pc + 1));
      case 188: /* newarray */
        EXIT(BDJ_EXIT_RESOLVE, op, U1(pc + 1));
      case 190: { /* arraylength */
        uint32_t arr = GET_U(sp - 1);
        if (arr == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(arr, BDJ_OBJECT_HEADER_BYTES);
        SET_U(sp - 1, bdj_u32(arr + BDJ_OBJECT_LENGTH));
        pc++;
        break;
      }
      case 192: /* checkcast: null passes, with nothing resolved */
        if (GET_U(sp - 1) == 0) {
          pc += 3;
          break;
        }
        EXIT(BDJ_EXIT_RESOLVE, op, U2(pc + 1));
      case 193: /* instanceof: null is 0, with nothing resolved */
        if (GET_U(sp - 1) == 0) {
          pc += 3;
          break;
        }
        EXIT(BDJ_EXIT_RESOLVE, op, U2(pc + 1));
      case 182: /* invokevirtual */
      case 183: /* invokespecial */
      case 184: /* invokestatic */
      case 185: /* invokeinterface */
        EXIT(BDJ_EXIT_RESOLVE, op, U2(pc + 1));
      case 186: /* invokedynamic: TypeScript links the call site and carries out the call, every time */
        EXIT(BDJ_EXIT_RESOLVE, op, U2(pc + 1));
      case 191: { /* athrow: null throws NullPointerException */
        uint32_t e = GET_U(sp - 1);
        if (e == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(e, BDJ_OBJECT_HEADER_BYTES);
        exc = e;
        from = 0;
        goto unwound;
      }
      case 194: /* monitorenter */
      case 195: { /* monitorexit */
        uint32_t o = GET_U(sp - 1);
        if (o == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(o, BDJ_OBJECT_HEADER_BYTES);
        /* the common cases here; an object with no monitor yet, contention, a release to hand on and an exit by a
           thread that does not hold it are TypeScript's */
        uint32_t e = token == 0 ? 0 : monitor_entry(o);
        if (e != 0 && (op == 194 ? monitor_enter(e, token) : monitor_can_exit(e, token))) {
          if (op == 195) monitor_exit(e);
          sp--;
          pc++;
          break;
        }
        EXIT(BDJ_EXIT_MONITOR, op == 194 ? BDJ_MONITOR_ENTER : BDJ_MONITOR_EXIT, o);
      }
      case 196: { /* wide */
        uint32_t wop = U1(pc + 1);
        uint32_t n = lb + U2(pc + 2);
        switch (wop) {
          case 21: /* iload */
          case 23: /* fload */
          case 25: /* aload */
            RAW(sp) = RAW(n);
            sp++;
            break;
          case 22: /* lload */
          case 24: /* dload */
            RAW(sp) = RAW(n);
            sp += 2;
            break;
          case 54: /* istore */
          case 56: /* fstore */
          case 58: /* astore */
            sp--;
            RAW(n) = RAW(sp);
            break;
          case 55: /* lstore */
          case 57: /* dstore */
            sp -= 2;
            RAW(n) = RAW(sp);
            break;
          case 132: /* iinc */
            SET_U(n, GET_U(n) + (uint32_t)S2(pc + 4));
            pc += 2;
            break;
          case 169: { /* ret */
            uint32_t to = GET_U(n);
            if (!ret_target(ret_targets, code_length, to)) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, to);
            pc = to - 4u;
            break;
          }
          default: /* checked code has none: the check rejects a wide of any other sub-opcode */
            EXIT(BDJ_EXIT_UNSUPPORTED, op, wop);
        }
        pc += 4;
        break;
      }
      case 197: /* multianewarray: always TypeScript's (EXIT_NO_ROOM), so that no part of a nest is left behind */
        EXIT(BDJ_EXIT_NO_ROOM, 0, 0);
      case 198: /* ifnull */
        sp--;
        BRANCH(GET_U(sp) == 0, S2(pc + 1), 3);
        break;
      case 199: /* ifnonnull */
        sp--;
        BRANCH(GET_U(sp) != 0, S2(pc + 1), 3);
        break;
      case 200: /* goto_w */
        pc += (uint32_t)S4(pc + 1);
        break;
      case 201: /* jsr_w */
        SET_U(sp, pc + 5);
        sp++;
        pc += (uint32_t)S4(pc + 1);
        break;
      case 203: { /* goto with a loop hook (see the file's head) */
        /*
         * A hook with a C twin (the method's METHOD_C_CALL, which no call of a method with bytecode and no intrinsic
         * reads): the twin runs over the frame's locals and is counted as a C call is. Done, the frame goes on at the
         * pc it answers, the budget taken down by an eighth of its work; its bytecode to run, the goto is taken;
         * otherwise, and for a hook with no twin, TypeScript runs the hook.
         */
        uint32_t which = bdj_u32(m + BDJ_METHOD_C_CALL);
        if (which != 0 && which < BDJ_C_CALL_COUNT) {
          uint32_t work = 0, to = 0;
          int answer = c_hook(which, m, vals_off + lb * BDJ_SLOT_BYTES, code_length, first, top, &work, &to);
          c_call_counts[which][(uint32_t)answer < 3 ? (uint32_t)answer : BDJ_C_LEAVE]++;
          if (answer == BDJ_C_DONE) {
            uint32_t extra = work >> 3;
            budget = (uint32_t)budget > extra ? budget - (int32_t)extra : 0;
            pc = to;
            break;
          }
          if (answer == BDJ_C_BYTECODE) {
            pc += (uint32_t)S2(pc + 1);
            break;
          }
        }
        EXIT(BDJ_EXIT_HOOK, 0, 0);
      }
      case BDJ_QUICK_GETFIELD + BDJ_QUICK_KIND_INT:
      case BDJ_QUICK_GETFIELD + BDJ_QUICK_KIND_FLOAT:
      case BDJ_QUICK_GETFIELD + BDJ_QUICK_KIND_REF: {
        uint32_t o = GET_U(sp - 1);
        uint32_t off = CODE(pc + 1);
        if (o == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(o, (uint64_t)off + 4);
        SET_U(sp - 1, bdj_u32(o + off));
        pc += 3;
        break;
      }
      case BDJ_QUICK_GETFIELD + BDJ_QUICK_KIND_DOUBLE:
      case BDJ_QUICK_GETFIELD + BDJ_QUICK_KIND_LONG: {
        uint32_t o = GET_U(sp - 1);
        uint32_t off = CODE(pc + 1);
        if (o == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(o, (uint64_t)off + 8);
        RAW(sp - 1) = bdj_u64(o + off);
        sp++;
        pc += 3;
        break;
      }
      case BDJ_QUICK_PUTFIELD + BDJ_QUICK_KIND_INT:
      case BDJ_QUICK_PUTFIELD + BDJ_QUICK_KIND_FLOAT:
      case BDJ_QUICK_PUTFIELD + BDJ_QUICK_KIND_REF: {
        uint32_t o = GET_U(sp - 2);
        uint32_t off = CODE(pc + 1);
        if (o == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(o, (uint64_t)off + 4);
        bdj_set_u32(o + off, GET_U(sp - 1));
        sp -= 2;
        pc += 3;
        break;
      }
      case BDJ_QUICK_PUTFIELD + BDJ_QUICK_KIND_DOUBLE:
      case BDJ_QUICK_PUTFIELD + BDJ_QUICK_KIND_LONG: {
        uint32_t o = GET_U(sp - 3);
        uint32_t off = CODE(pc + 1);
        if (o == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        NEED_REF(o, (uint64_t)off + 8);
        bdj_set_u64(o + off, RAW(sp - 2));
        sp -= 3;
        pc += 3;
        break;
      }
      case BDJ_QUICK_GETSTATIC + BDJ_QUICK_KIND_INT:
      case BDJ_QUICK_GETSTATIC + BDJ_QUICK_KIND_FLOAT:
      case BDJ_QUICK_GETSTATIC + BDJ_QUICK_KIND_REF:
        SET_U(sp, bdj_u32(CODE(pc + 1)));
        sp++;
        pc += 3;
        break;
      case BDJ_QUICK_GETSTATIC + BDJ_QUICK_KIND_DOUBLE:
      case BDJ_QUICK_GETSTATIC + BDJ_QUICK_KIND_LONG:
        RAW(sp) = bdj_u64(CODE(pc + 1));
        sp += 2;
        pc += 3;
        break;
      case BDJ_QUICK_PUTSTATIC + BDJ_QUICK_KIND_INT:
      case BDJ_QUICK_PUTSTATIC + BDJ_QUICK_KIND_FLOAT:
      case BDJ_QUICK_PUTSTATIC + BDJ_QUICK_KIND_REF:
        sp--;
        bdj_set_u32(CODE(pc + 1), GET_U(sp));
        pc += 3;
        break;
      case BDJ_QUICK_PUTSTATIC + BDJ_QUICK_KIND_DOUBLE:
      case BDJ_QUICK_PUTSTATIC + BDJ_QUICK_KIND_LONG:
        sp -= 2;
        bdj_set_u64(CODE(pc + 1), RAW(sp));
        pc += 3;
        break;
      case BDJ_QUICK_LDC:
        SET_U(sp, CODE(pc + 1));
        sp++;
        pc += 2;
        break;
      case BDJ_QUICK_LDC_W:
        SET_U(sp, CODE(pc + 1));
        sp++;
        pc += 3;
        break;
      case BDJ_QUICK_LDC2_W:
        RAW(sp) = ((uint64_t)CODE(pc + 2) << 32) | CODE(pc + 1);
        sp += 2;
        pc += 3;
        break;
      case BDJ_QUICK_NEW: {
        uint32_t n = CODE(pc + 2);
        uint32_t at = bdj_alloc(n);
        if (at == 0) EXIT(BDJ_EXIT_NO_ROOM, n, 0);
        /* the whole header first; the payload is zero already (alloc.c) */
        bdj_set_u32(at + BDJ_OBJECT_CLASS, CODE(pc + 1));
        bdj_set_u32(at + BDJ_OBJECT_HASH, 0);
        bdj_set_u32(at + BDJ_OBJECT_MONITOR, 0);
        bdj_set_u32(at + BDJ_OBJECT_LENGTH, 0);
        top = bdj_u32(BDJ_HEAP_TOP);
        SET_U(sp, at);
        sp++;
        pc += 3;
        break;
      }
      case BDJ_QUICK_NEWARRAY:
      case BDJ_QUICK_ANEWARRAY: {
        int32_t n = GET_I(sp - 1);
        if (n < 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NEGATIVE_ARRAY_SIZE, n);
        uint32_t id = CODE(pc + 1);
        uint32_t eb = 4;
        if (op == BDJ_QUICK_NEWARRAY) {
          uint32_t rec = bdj_class_at(id);
          eb = rec == 0 ? 0 : bdj_u32(rec + BDJ_CLASS_ELEMENT_BYTES);
          if (eb == 0) EXIT(BDJ_EXIT_NO_ROOM, 0, 0);
        }
        /* in 64 bits: a length near 2^31 times 8 does not fit 32 */
        uint64_t bytes = BDJ_OBJECT_HEADER_BYTES + (uint64_t)(uint32_t)n * eb;
        if (bytes > BDJ_BLOCK_MAX_BYTES) EXIT(BDJ_EXIT_NO_ROOM, bytes > 0xffffffffu ? 0xffffffffu : (uint32_t)bytes, 0);
        uint32_t at = bdj_alloc((uint32_t)bytes);
        if (at == 0) EXIT(BDJ_EXIT_NO_ROOM, (uint32_t)bytes, 0);
        bdj_set_u32(at + BDJ_OBJECT_CLASS, id);
        bdj_set_u32(at + BDJ_OBJECT_HASH, 0);
        bdj_set_u32(at + BDJ_OBJECT_MONITOR, 0);
        bdj_set_u32(at + BDJ_OBJECT_LENGTH, (uint32_t)n);
        top = bdj_u32(BDJ_HEAP_TOP);
        SET_U(sp - 1, at);
        pc += op == BDJ_QUICK_NEWARRAY ? 2 : 3;
        break;
      }
      case BDJ_QUICK_CHECKCAST:
      case BDJ_QUICK_INSTANCEOF: {
        uint32_t o = GET_U(sp - 1);
        int is = 0;
        if (o != 0) {
          uint32_t oc;
          uint32_t orec;
          CLASS_OF(oc, orec, o);
          (void)orec;
          is = bdj_is_assignable(oc, CODE(pc + 1));
          if (!is && op == BDJ_QUICK_CHECKCAST) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_CLASS_CAST, CODE(pc + 1));
        }
        if (op == BDJ_QUICK_INSTANCEOF) SET_U(sp - 1, (uint32_t)is);
        pc += 3;
        break;
      }
      case BDJ_QUICK_NEEDS_INIT:
        EXIT(BDJ_EXIT_INIT_CLASS, CODE(pc + 1), 0);
      case BDJ_QUICK_WRONG_RETURN: /* a return its method's descriptor does not name: it throws, and never returns */
        EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_WRONG_RETURN, 0);
      case BDJ_QUICK_INVOKEVIRTUAL:
      case BDJ_QUICK_INVOKESPECIAL:
      case BDJ_QUICK_INVOKEINTERFACE: {
        resolved = CODE(pc + 1);
        uint32_t rm = bdj_live_method(resolved);
        if (rm == 0) EXIT(BDJ_EXIT_CALL, 0, resolved);
        /* the receiver, under the arguments the call site's descriptor names (the resolved method's) */
        uint32_t recv = GET_U(sp - bdj_u32(rm + BDJ_METHOD_ARG_SLOTS));
        if (recv == 0) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_NULL_POINTER, 0);
        site = rm;
        next = pc + 3;
        if (op == BDJ_QUICK_INVOKESPECIAL) {
          callee = resolved;
          goto invoke;
        }
        /*
         * The selection, from the receiver's class. The code check knows no types, so a receiver may be no instance of
         * the method's class: its tables then give whatever they hold at the method's place, or none, and `invoke`
         * runs a method selected only when it takes and leaves the call site's slots. A receiver that does not
         * implement an interface selects none for invokeinterface, and TypeScript throws IncompatibleClassChangeError.
         */
        uint32_t rc;
        uint32_t rrec;
        CLASS_OF(rc, rrec, recv);
        (void)rrec;
        if (op == BDJ_QUICK_INVOKEVIRTUAL) {
          callee = bdj_select_virtual(rc, resolved);
          goto invoke;
        }
        callee = bdj_select_interface(rc, resolved);
        next = pc + 5;
        goto invoke;
      }
      case BDJ_QUICK_INVOKESTATIC:
        callee = resolved = CODE(pc + 1);
        site = 0;
        next = pc + 3;
        goto invoke;
      default: /* an undefined opcode: checked code has none */
        EXIT(BDJ_EXIT_UNSUPPORTED, op, 0);
    }
    continue;

  invoke : {
    /*
     * A call of `callee` (0 for none selected) from the instruction at pc, its arguments on the stack: entered here
     * when its method is plain bytecode with code written, else left to TypeScript (EXIT_CALL). The frame is pushed as
     * threads-native.ts pushNativeFrame pushes one, after the caller's pc, next pc and sp (the arguments' base, which
     * becomes the callee's locals' base) are stored in its record, so that a stack walk sees the call. A synchronized
     * method's monitor (its receiver's, or its class's java.lang.Class object's) is taken last, once nothing else can
     * exit, and recorded in its frame (FRAME_LOCK); a call whose monitor the loop cannot take, or whose frame would
     * need larger areas or pass the slot limit, is TypeScript's, which takes the monitor first as the interpreter does.
     */
    uint32_t cm = callee == 0 ? 0 : bdj_live_method(callee);
    if (site == 0) site = cm;
    /*
     * A method selected for the call takes the call site's argument slots and leaves its result slots (METHOD_SHAPE),
     * or the frames would no longer have the depths the code check proved: VerifyError, the receiver its detail.
     */
    if (cm != 0 && cm != site && bdj_u32(cm + BDJ_METHOD_SHAPE) != bdj_u32(site + BDJ_METHOD_SHAPE)) {
      EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_VERIFY, GET_U(sp - bdj_u32(site + BDJ_METHOD_ARG_SLOTS)));
    }
    uint32_t cflags = cm == 0 ? 0 : bdj_u32(cm + BDJ_METHOD_FLAGS);
    uint32_t ccode = cm == 0 ? 0 : bdj_u32(cm + BDJ_METHOD_CODE);
    if (ccode == 0 || (cflags & (BDJ_METHOD_IS_NATIVE | BDJ_METHOD_IS_ABSTRACT | BDJ_METHOD_HAS_INTRINSIC | BDJ_METHOD_CODE_REJECTED)) != 0) {
      /*
       * A call the loop finishes itself (METHOD_C_CALL): its arguments read where they lie on the stack (from the
       * arguments' base, sp less the method's argument slots), its result written where they began, the budget taken
       * down by an eighth of the elements it touched, to 0 at most (never below: the work is done whole, so a slice of
       * any size ends, at the next instruction). Each answer is counted. A call at the frame limit is TypeScript's,
       * which throws StackOverflowError there as the method's own frame would; so is any call c_call leaves. One whose
       * bytecode c_call answers is to run (C_BYTECODE) is entered below as a plain method is, when its code is written
       * (METHOD_CODE not 0) and it is not native, abstract, rejected or synchronized. It is entered although it has an
       * intrinsic (METHOD_HAS_INTRINSIC), the one way the loop enters such a method's bytecode: its intrinsic, which
       * declines that call, is not asked. Otherwise it is TypeScript's, as one c_call leaves.
       */
      uint32_t which = cm == 0 ? 0 : bdj_u32(cm + BDJ_METHOD_C_CALL);
      uint32_t nargs = which == 0 ? 0 : bdj_u32(cm + BDJ_METHOD_ARG_SLOTS);
      if (which != 0 && which < BDJ_C_CALL_COUNT && nargs <= sp && depth < BDJ_THREAD_MAX_FRAMES) {
        uint32_t work = 0;
        int answer = c_call(which, cm, m, token, vals_off + (sp - nargs) * BDJ_SLOT_BYTES, first, top, &work);
        c_call_counts[which][(uint32_t)answer < 3 ? (uint32_t)answer : BDJ_C_LEAVE]++;
        if (answer == BDJ_C_DONE) {
          /* a call may have allocated */
          top = bdj_u32(BDJ_HEAP_TOP);
          sp = sp - nargs + (bdj_u32(site + BDJ_METHOD_SHAPE) >> 16);
          uint32_t extra = work >> 3;
          budget = (uint32_t)budget > extra ? budget - (int32_t)extra : 0;
          pc = next;
          continue;
        }
        if (answer == BDJ_C_BYTECODE && ccode != 0 &&
            (cflags & (BDJ_METHOD_IS_NATIVE | BDJ_METHOD_IS_ABSTRACT | BDJ_METHOD_CODE_REJECTED | BDJ_METHOD_IS_SYNCHRONIZED)) == 0) {
          goto enter;
        }
      }
      /*
       * A native that is not synchronized and has no intrinsic, with room for one more frame record: its marker frame
       * pushed here, as threads-native.ts pushNativeMarker pushes one (the caller's pc, next pc and sp, the arguments'
       * base, stored first; the marker's slots none, at the caller's FRAME_END), and the call left to TypeScript at
       * the marker (EXIT_CALL with the marker on top), which runs the native and hands a value back through
       * bdj_native_done. A call at the frame limit, or one whose marker would need a larger frames area, is
       * TypeScript's from the call instruction as before.
       */
      if (cm != 0 && (cflags & (BDJ_METHOD_IS_NATIVE | BDJ_METHOD_IS_ABSTRACT | BDJ_METHOD_HAS_INTRINSIC | BDJ_METHOD_IS_SYNCHRONIZED)) == BDJ_METHOD_IS_NATIVE &&
          depth < BDJ_THREAD_MAX_FRAMES && depth < frames_cap) {
        uint32_t base = sp - bdj_u32(cm + BDJ_METHOD_ARG_SLOTS);
        uint32_t end = bdj_frame_end(f);
        bdj_frame_set_pc(f, pc);
        bdj_frame_set_next_pc(f, next);
        bdj_frame_set_sp(f, base);
        f = frames_off + depth * BDJ_FRAME_RECORD_BYTES;
        bdj_set_u32(f + BDJ_FRAME_METHOD, callee);
        bdj_set_u32(f + BDJ_FRAME_BASE, end);
        bdj_set_u32(f + BDJ_FRAME_SP, end);
        bdj_set_u32(f + BDJ_FRAME_PC, 0);
        bdj_set_u32(f + BDJ_FRAME_NEXT_PC, 0);
        bdj_set_u32(f + BDJ_FRAME_END, end);
        bdj_set_u32(f + BDJ_FRAME_FLAGS, BDJ_FRAME_MARKER);
        bdj_set_u32(f + BDJ_FRAME_RESULT_SLOTS, bdj_u32(cm + BDJ_METHOD_SHAPE) >> 16);
        bdj_set_u32(f + BDJ_FRAME_LOCK, 0);
        depth++;
        bdj_thread_set_depth(t, depth);
        pc = 0;
        sp = end;
        lb = end;
        EXIT(BDJ_EXIT_CALL, callee, resolved);
      }
      /* the instruction after the call in the caller's record, for TypeScript (driver.ts callExit) */
      bdj_frame_set_next_pc(f, next);
      EXIT(BDJ_EXIT_CALL, cm == 0 ? 0 : callee, resolved);
    }
  enter:;
    uint32_t args = bdj_u32(cm + BDJ_METHOD_ARG_SLOTS);
    uint32_t base = sp - args;
    if (depth >= BDJ_THREAD_MAX_FRAMES) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_STACK_OVERFLOW, 0);
    uint64_t end = (uint64_t)base + bdj_u32(cm + BDJ_METHOD_FRAME_SLOTS);
    uint32_t lock = 0;
    if ((cflags & BDJ_METHOD_IS_SYNCHRONIZED) != 0) {
      uint32_t lr = (cflags & BDJ_METHOD_IS_STATIC) != 0 ? bdj_live_class(bdj_u32(cm + BDJ_METHOD_CLASS)) : 0;
      lock = (cflags & BDJ_METHOD_IS_STATIC) != 0 ? (lr == 0 ? 0 : bdj_u32(lr + BDJ_CLASS_MIRROR)) : GET_U(base);
      uint32_t le = lock == 0 || token == 0 || !BDJ_REF_OK(first, top, lock, BDJ_OBJECT_HEADER_BYTES) ? 0 : monitor_entry(lock);
      if (le == 0 || end > BDJ_THREAD_MAX_SLOTS || end > vals_limit || depth >= frames_cap || !monitor_enter(le, token)) {
        bdj_frame_set_next_pc(f, next);
        EXIT(BDJ_EXIT_CALL, callee, resolved);
      }
    }
    if (end > BDJ_THREAD_MAX_SLOTS) EXIT(BDJ_EXIT_THROW_NEW, BDJ_THROW_NEW_STACK_OVERFLOW, 0);
    if (end > vals_limit || depth >= frames_cap) EXIT(BDJ_EXIT_NEEDS_STACK, (uint32_t)end, depth + 1);
    bdj_frame_set_pc(f, pc);
    bdj_frame_set_next_pc(f, next);
    bdj_frame_set_sp(f, base);
    uint32_t locals = bdj_u32(cm + BDJ_METHOD_MAX_LOCALS);
    if (locals < args) locals = args;
    f = frames_off + depth * BDJ_FRAME_RECORD_BYTES;
    bdj_set_u32(f + BDJ_FRAME_METHOD, callee);
    bdj_set_u32(f + BDJ_FRAME_BASE, base);
    bdj_set_u32(f + BDJ_FRAME_SP, base + locals);
    bdj_set_u32(f + BDJ_FRAME_PC, 0);
    bdj_set_u32(f + BDJ_FRAME_NEXT_PC, 0);
    bdj_set_u32(f + BDJ_FRAME_END, (uint32_t)end);
    bdj_set_u32(f + BDJ_FRAME_FLAGS, lock != 0 ? BDJ_FRAME_HOLDS_LOCK : 0);
    bdj_set_u32(f + BDJ_FRAME_RESULT_SLOTS, bdj_u32(site + BDJ_METHOD_SHAPE) >> 16);
    bdj_set_u32(f + BDJ_FRAME_LOCK, lock);
    depth++;
    bdj_thread_set_depth(t, depth);
    m = cm;
    code_off = ccode;
    code_length = bdj_u32(cm + BDJ_METHOD_CODE_LENGTH);
    ret_targets = bdj_u32(cm + BDJ_METHOD_RET_TARGETS);
    lb = base;
    sp = base + locals;
    pc = 0;
    continue;
  }

  ret : {
    /*
     * A return of `nret` value slots, the value already at the frame's base. A frame at the entry depth or below, or
     * one with a continuation, is TypeScript's to pop, and so is one holding a monitor the loop may not give back (the
     * thread does not hold it, or a last release must hand it on); any other is popped here, its monitor given back,
     * and its caller goes on at its next pc with the value on its stack where the arguments began, its sp past the
     * slots the call site's result takes (FRAME_RESULT_SLOTS, stored when the frame was pushed), not the slots the
     * return instruction moved.
     */
    uint32_t rflags = bdj_frame_flags(f);
    if (depth <= entry || (rflags & BDJ_FRAME_HAS_CONTINUATION) != 0) EXIT(BDJ_EXIT_RETURNED, nret, CODE(pc));
    if ((rflags & BDJ_FRAME_HOLDS_LOCK) != 0) {
      uint32_t lock = bdj_u32(f + BDJ_FRAME_LOCK);
      uint32_t le = token == 0 || !BDJ_REF_OK(first, top, lock, BDJ_OBJECT_HEADER_BYTES) ? 0 : monitor_entry(lock);
      if (le == 0 || !monitor_can_exit(le, token)) EXIT(BDJ_EXIT_RETURNED, nret, CODE(pc));
      monitor_exit(le);
    }
    uint32_t result_end = lb + bdj_u32(f + BDJ_FRAME_RESULT_SLOTS);
    depth--;
    bdj_thread_set_depth(t, depth);
    f = frames_off + (depth - 1) * BDJ_FRAME_RECORD_BYTES;
    pc = bdj_frame_next_pc(f);
    sp = result_end;
    lb = bdj_frame_base(f);
    ENTER_FRAME();
    continue;
  }

  }
  unwound:;
  }
}

uint32_t bdj_native_done(uint32_t t, uint32_t slots, uint32_t lo, uint32_t hi) {
  /*
   * The thread's top frame must be a native's marker over a caller, inside the frames area and the frame limit; the
   * value's slots inside the caller's frame, which lies inside the values area. Anything else changes nothing.
   */
  uint32_t depth = bdj_thread_depth(t);
  if (depth < 2 || depth > BDJ_THREAD_MAX_FRAMES || depth > bdj_thread_frames_capacity(t) || slots > 2) return 1;
  uint32_t marker = bdj_thread_frames(t) + (depth - 1) * BDJ_FRAME_RECORD_BYTES;
  if ((bdj_frame_flags(marker) & BDJ_FRAME_MARKER) == 0) return 2;
  uint32_t caller = marker - BDJ_FRAME_RECORD_BYTES;
  uint32_t sp = bdj_frame_sp(caller);
  uint32_t end = bdj_frame_end(caller);
  if ((uint64_t)sp + slots > end || end > bdj_thread_values_limit(t)) return 3;
  if (slots != 0) {
    uint32_t at = bdj_thread_values(t) + sp * BDJ_SLOT_BYTES;
    bdj_set_u64(at, slots == 2 ? ((uint64_t)hi << 32 | lo) : lo);
    bdj_frame_set_sp(caller, sp + slots);
  }
  uint32_t next = bdj_frame_next_pc(caller);
  bdj_frame_set_pc(caller, next);
  bdj_thread_set_depth(t, depth - 1);
  bdj_thread_set_pc(t, next);
  bdj_thread_set_sp(t, sp + slots);
  bdj_thread_set_base(t, bdj_frame_base(caller));
  return 0;
}
