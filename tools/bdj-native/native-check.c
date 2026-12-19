/*
 * Original code for Seikou: runs the BD-J C module's allocator natively, over a block in the process's own memory
 * (malloc), as a native host would: lays out a header as Block does for a small maximum, attaches the block, and
 * allocates and frees a few thousand times, checking that allocations never overlap, come zeroed, and leave the
 * header's accounting right; and, first, finds class and method records through a directory built by hand, as tables.h
 * finds them, and reads and writes a thread's slots and frame records through threads.h; then runs the instruction
 * loop (loop.c) over a method assembled by hand, a counting loop with arithmetic, to its return, in budget slices,
 * and over a second one in quick forms that allocates an object and an int array through the allocator, stores into
 * and loads from both, and over two that call, return and throw (a static call, an exception caught in the caller
 * and one that leaves the entry frame), and over two that take and give back monitors (recursive entries, a
 * synchronized call, return and unwind, and the cases the loop must refuse or leave to TypeScript), and over one whose
 * calls of System.arraycopy and String.charAt the loop finishes itself, then with forged arguments it must leave to
 * TypeScript without reaching past the top, and over one that calls a native, whose marker frame the loop pushes and
 * bdj_native_done pops (with forged threads it must refuse), and over the class library's small routines the loop
 * finishes in C (calls.c), with good and forged arguments; runs the kernels (CRC-32 and Adler-32 through zlib) over
 * arrays laid out by hand and with forged arrays and ranges they must refuse; runs the drawing kernels (draw.c) over
 * the whole alpha table, whose hash must be the TypeScript's, over back buffers drawn onto themselves, and with forged
 * arrays and ranges; runs the plane copy (plane.c) into a plane in this process's memory against a restatement of
 * graphics-plane.ts's loop, and with forged planes, rectangles and arrays; and compares the module's fmod and fmodf (fmod.c) with this machine's C library over a million
 * operand pairs. Built and run by native-check.sh (npm run bdj-native:check).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <signal.h>
#include <unistd.h>

#include "bdj.h"
#include "threads.h"

#define MAX_BYTES (BDJ_HEAP_HEADER_BYTES + 4u * 1024 * 1024)
#define LIMIT (3 * 1024 * 1024)
#define LIVE 16384

static uint8_t *block;
static int failures;

static void fail(const char *what, unsigned step) {
  if (failures++ < 10) fprintf(stderr, "native-check: step %u: %s\n", step, what);
}

static uint32_t word(uint32_t at) {
  uint32_t v;
  memcpy(&v, block + at, 4);
  return v;
}

static void set_word(uint32_t at, uint32_t v) {
  memcpy(block + at, &v, 4);
}

/*
 * What Block.freeSpan does: clear the span's start bit, take it from the bytes in use, and list it, on its size
 * class's list or (over 256 bytes) the large list, after which the C allocator leaves every larger size to TypeScript.
 */
static void release(uint32_t at, uint32_t n) {
  block[BDJ_HEAP_HEADER_BYTES + (at >> 6)] &= (uint8_t)~(1u << ((at >> 3) & 7));
  set_word(BDJ_HEAP_USED, word(BDJ_HEAP_USED) - n);
  if (n <= BDJ_SIZE_CLASS_MAX_BYTES) {
    uint32_t head = BDJ_HEAP_HEADS + (n >> 3) * 4;
    set_word(at, word(head));
    set_word(head, at);
  } else {
    set_word(at, word(BDJ_HEAP_LARGE_HEAD));
    set_word(at + 4, n);
    set_word(BDJ_HEAP_LARGE_HEAD, at);
  }
}

/*
 * The record functions over a directory built by hand at `first`: chunk 0 and chunk 2 present, chunk 1 absent, a
 * capacity of 3. Every id gets the address the layout's arithmetic gives, or 0 where it has no place; the block is
 * left as it was.
 */
static void check_records(uint32_t first) {
  uint32_t directory = first, chunk0 = first + 64, chunk2 = first + 64 + 4096;
  set_word(directory, chunk0);
  set_word(directory + 4, 0);
  set_word(directory + 8, chunk2);
  const uint32_t words[2] = {BDJ_HEAP_CLASS_DIRECTORY, BDJ_HEAP_METHOD_DIRECTORY};
  const uint32_t capacities[2] = {BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, BDJ_HEAP_METHOD_DIRECTORY_CAPACITY};
  const uint32_t sizes[2] = {BDJ_CLASS_RECORD_BYTES, BDJ_METHOD_RECORD_BYTES};
  for (int k = 0; k < 2; k++) {
    if ((k == 0 ? bdj_class_record(5) : bdj_method_record(5)) != 0) fail("a record found with no directory", 0);
    set_word(words[k], directory);
    set_word(capacities[k], 3);
    for (uint32_t id = 0; id < 5 * BDJ_TABLE_CHUNK_RECORDS; id++) {
      uint32_t chunk = id >> BDJ_TABLE_CHUNK_SHIFT;
      uint32_t base = chunk == 0 ? chunk0 : chunk == 2 ? chunk2 : 0;
      uint32_t want = base == 0 ? 0 : base + (id & BDJ_TABLE_CHUNK_MASK) * sizes[k];
      uint32_t got = k == 0 ? bdj_class_record(id) : bdj_method_record(id);
      if (got != want) {
        fail(k == 0 ? "a class record's address is wrong" : "a method record's address is wrong", id);
        break;
      }
    }
    set_word(words[k], 0);
    set_word(capacities[k], 0);
  }
  memset(block + directory, 0, 12);
}

/* FNV-1a 64 over the block's bytes [from, to): whether a run changed anything there. */
static uint64_t fnv_block(uint32_t from, uint32_t to) {
  uint64_t h = 0xcbf29ce484222325ull;
  for (uint32_t i = from; i < to; i++) {
    h ^= block[i];
    h *= 0x100000001b3ull;
  }
  return h;
}

/* The class id values_table gives a thread's values table when the block names no table class. */
#define VALUES_TABLE_ID 1000u

/*
 * Makes the `slots` slots at `values` the payload of a live table object, as a heap thread's values area is and as
 * bdj_run requires at entry: the start bit of the object TABLE_PAYLOAD bytes before them, the block's table class
 * (VALUES_TABLE_ID, set as the block's, when it names none) and its length in 32-bit words. It writes the
 * TABLE_PAYLOAD bytes below `values`, which a layout keeps free (past the thread's record).
 */
static void values_table(uint32_t values, uint32_t slots) {
  uint32_t obj = values - BDJ_TABLE_PAYLOAD;
  if (word(BDJ_HEAP_TABLE_CLASS) == 0) set_word(BDJ_HEAP_TABLE_CLASS, VALUES_TABLE_ID);
  set_word(obj + BDJ_OBJECT_CLASS, word(BDJ_HEAP_TABLE_CLASS));
  set_word(obj + BDJ_OBJECT_LENGTH, slots * BDJ_SLOT_BYTES / 4);
  block[word(BDJ_HEAP_STARTS) + (obj >> 6)] |= (uint8_t)(1u << ((obj >> 3) & 7));
}

/* Undoes values_table but for the object's header words, which the layout's own clearing takes. */
static void values_untable(uint32_t values) {
  uint32_t obj = values - BDJ_TABLE_PAYLOAD;
  block[word(BDJ_HEAP_STARTS) + (obj >> 6)] &= (uint8_t)~(1u << ((obj >> 3) & 7));
  if (word(BDJ_HEAP_TABLE_CLASS) == VALUES_TABLE_ID) set_word(BDJ_HEAP_TABLE_CLASS, 0);
}

/*
 * The slot accessors of threads.h over a thread record and a values area laid out by hand at `first`: bdj_slot_check
 * writes every kind of value and reads it back through the getters, and the bytes it leaves are the layout's
 * (little-endian; a float's bits in the low word and 0 above; a long's and a double's 8 bytes in their first slot; a
 * NaN's payload kept). The frame accessors find a record laid out by hand. The block is left as it was.
 */
static void check_threads(uint32_t first) {
  uint32_t rec = first, values = first + 64, frames = values + 64 * BDJ_SLOT_BYTES, ref = first + 8;
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  if (bdj_slot_check(rec, 3, 6, ref, 0) != 0) fail("the slot accessors do not read back what they wrote", 0);
  if (bdj_slot_check(rec, 3, 6, ref, 1) != 0) fail("the slot accessors do not read back what they wrote (as written by TypeScript)", 0);
  static const uint8_t want[][8] = {
    {0x00, 0x00, 0x00, 0x80, 0, 0, 0, 0},                   /* INT32_MIN */
    {0xff, 0xff, 0xff, 0x7f, 0, 0, 0, 0},                   /* INT32_MAX */
    {0, 0, 0, 0, 0, 0, 0, 0x80},                            /* INT64_MIN, at 3 + 6 */
    {0, 0, 0, 0, 0, 0, 0, 0},                               /* its second slot, unused */
    {0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f},       /* INT64_MAX */
    {0, 0, 0, 0, 0, 0, 0, 0},
    {0, 0, 0, 0, 0, 0, 0, 0x80},                            /* -0.0 */
    {0, 0, 0, 0, 0, 0, 0, 0},
    {0xef, 0xbe, 0xad, 0xde, 0x00, 0x00, 0xf8, 0x7f},       /* a double NaN with a payload */
    {0, 0, 0, 0, 0, 0, 0, 0},
    {0x01, 0x00, 0xa0, 0x7f, 0, 0, 0, 0},                   /* a float NaN with a payload */
    {0x00, 0x00, 0x00, 0x80, 0, 0, 0, 0},                   /* -0.0f */
  };
  const uint32_t slots[12] = {3, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18};
  for (unsigned i = 0; i < 12; i++) {
    if (memcmp(block + values + slots[i] * BDJ_SLOT_BYTES, want[i], 8) != 0) fail("a slot's bytes are not the layout's", slots[i]);
  }
  if (word(values + 19 * BDJ_SLOT_BYTES) != ref || word(values + 20 * BDJ_SLOT_BYTES) != 0) fail("a reference slot is wrong", 19);
  /* a frame record, then the frame accessors */
  uint32_t f = frames + BDJ_FRAME_RECORD_BYTES;
  set_word(f + BDJ_FRAME_METHOD, 7);
  set_word(f + BDJ_FRAME_BASE, 2);
  set_word(f + BDJ_FRAME_SP, 5);
  set_word(f + BDJ_FRAME_END, 9);
  set_word(f + BDJ_FRAME_FLAGS, BDJ_FRAME_HOLDS_LOCK);
  bdj_thread_set_depth(rec, 2);
  bdj_frame_set_pc(bdj_frame_at(rec, 1), 33);
  if (bdj_frame_at(rec, 1) != f || bdj_frame_method(f) != 7 || bdj_frame_base(f) != 2 || bdj_frame_sp(f) != 5 ||
      bdj_frame_end(f) != 9 || bdj_frame_flags(f) != BDJ_FRAME_HOLDS_LOCK || word(f + BDJ_FRAME_PC) != 33 || bdj_thread_depth(rec) != 2) {
    fail("a frame record is not where the accessors read it", 0);
  }
  memset(block + first, 0, frames + 4 * BDJ_FRAME_RECORD_BYTES - first);
}

/*
 * The loop over a hand-assembled static int sum(int n): the sum over i < n of i * 31 + (i >> 3), in a frame on a
 * thread laid out by hand at `first` (a method directory and record, its code, a thread record, values and frames),
 * run to its return in slices of 1000 instructions. The result, the instructions counted (4 to set up, 15 an
 * iteration, 5 to leave) and the exit's details must be right. The block is left as it was.
 */
static void check_loop(uint32_t first) {
  static const uint8_t SUM[] = {
    0x03, 0x3d, 0x03, 0x3c,             /*  0 iconst_0 istore_2 iconst_0 istore_1 */
    0x1b, 0x1a, 0xa2, 0x00, 0x14,       /*  4 iload_1 iload_0 if_icmpge +20 (26) */
    0x1c, 0x1b, 0x10, 0x1f, 0x68,       /*  9 iload_2 iload_1 bipush 31 imul */
    0x1b, 0x06, 0x7a, 0x60, 0x60, 0x3d, /* 14 iload_1 iconst_3 ishr iadd iadd istore_2 */
    0x84, 0x01, 0x01,                   /* 20 iinc 1 1 */
    0xa7, 0xff, 0xed,                   /* 23 goto -19 (4) */
    0x1c, 0xac,                         /* 26 iload_2 ireturn */
  };
  const uint32_t n = 1000;
  uint32_t directory = first, chunk = first + 16, code = chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  /* the thread's record and values 8-aligned, as the heap's table objects always are (the loop reads a slot as 64 bits) */
  uint32_t rec = (code + 4 * sizeof SUM + 8 + 7) & ~7u, values = rec + 96, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = frames + 4 * BDJ_FRAME_RECORD_BYTES;
  set_word(directory, chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, directory);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < sizeof SUM; i++) set_word(code + 4 * i, SUM[i]);
  uint32_t m = bdj_method_record(1);
  if (m != chunk + BDJ_METHOD_RECORD_BYTES) fail("the method record is not where the loop finds it", 0);
  set_word(m + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(m + BDJ_METHOD_CODE, code);
  set_word(m + BDJ_METHOD_CODE_LENGTH, sizeof SUM);
  set_word(m + BDJ_METHOD_MAX_LOCALS, 3);
  set_word(m + BDJ_METHOD_ARG_SLOTS, 1);
  set_word(m + BDJ_METHOD_FRAME_SLOTS, 6);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_DEPTH, 1);
  /* the values among the block's objects, below its top, as a heap thread's are */
  uint32_t top_was = word(BDJ_HEAP_TOP);
  set_word(BDJ_HEAP_TOP, end);
  set_word(frames + BDJ_FRAME_METHOD, 1);
  set_word(frames + BDJ_FRAME_SP, 3);
  set_word(frames + BDJ_FRAME_END, 6);
  bdj_slot_set_int(rec, 0, (int32_t)n);
  uint32_t want = 0;
  for (uint32_t i = 0; i < n; i++) want += i * 31 + (i >> 3);
  int32_t exit;
  uint32_t runs = 0;
  uint64_t used = 0;
  while ((exit = bdj_run(rec, 1000)) == BDJ_EXIT_BUDGET) {
    runs++;
    used += 1000;
    if (runs > 100) break;
  }
  used += 1000 - (uint32_t)(int32_t)word(rec + BDJ_THREAD_BUDGET);
  if (exit != BDJ_EXIT_RETURNED) fail("the loop did not return", (unsigned)exit);
  if ((uint32_t)bdj_slot_int(rec, 0) != want) fail("the loop's result is wrong", (unsigned)bdj_slot_int(rec, 0));
  if (used != 4 + 15 * (uint64_t)n + 5) fail("the loop counted the wrong number of instructions", (unsigned)used);
  if (word(rec + BDJ_THREAD_EXIT_A) != 1 || word(rec + BDJ_THREAD_EXIT_B) != 0xac || word(frames + BDJ_FRAME_PC) != 27) {
    fail("the return's exit is not recorded", word(frames + BDJ_FRAME_PC));
  }
  printf("native-check: the loop summed %u iterations in %u runs (%llu instructions): %u\n", n, runs + 1, (unsigned long long)used, want);
  /*
   * A thread record whose values offset or limit a forged store has rewritten: misaligned, before the block's objects,
   * reaching past its top, or longer than THREAD_MAX_SLOTS; or aligned among the objects but no values table: the
   * payload of a live object of another class (an int[] of 64 put past the frames), the middle of the thread's own
   * table, the thread's record, its frames, or its own table with one slot more than its length holds. Each run exits
   * as an empty thread does, before any slot is read or written, and the block (but the record's exit words) is as it
   * was.
   */
  {
    uint32_t other = end;
    set_word(BDJ_HEAP_TOP, other + BDJ_OBJECT_HEADER_BYTES + 64 * 4);
    set_word(other + BDJ_OBJECT_CLASS, 5);
    set_word(other + BDJ_OBJECT_LENGTH, 64);
    block[word(BDJ_HEAP_STARTS) + (other >> 6)] |= (uint8_t)(1u << ((other >> 3) & 7));
    end = word(BDJ_HEAP_TOP);
    const uint32_t forged[][2] = {{values + 4, 64}, {8, 64}, {values, 0x40000000u},
                                  {values, BDJ_THREAD_MAX_SLOTS + 1}, {end - 8, 2}, {0, 64},
                                  {other + BDJ_TABLE_PAYLOAD, 4}, {values + 8, 63}, {rec, 2}, {frames, 2}, {values, 65}};
    for (unsigned k = 0; k < sizeof forged / sizeof forged[0]; k++) {
      set_word(rec + BDJ_THREAD_DEPTH, 1);
      set_word(frames + BDJ_FRAME_PC, 0);
      set_word(frames + BDJ_FRAME_SP, 3);
      set_word(rec + BDJ_THREAD_VALUES, forged[k][0]);
      set_word(rec + BDJ_THREAD_VALUES_LIMIT, forged[k][1]);
      set_word(rec + BDJ_THREAD_EXIT_KIND, 0);
      set_word(rec + BDJ_THREAD_EXIT_A, 0);
      set_word(rec + BDJ_THREAD_EXIT_B, 0);
      set_word(rec + BDJ_THREAD_BUDGET, 1000);
      uint64_t before = fnv_block(first, end);
      int32_t got = bdj_run(rec, 1000);
      if (got != BDJ_EXIT_UNSUPPORTED || word(rec + BDJ_THREAD_EXIT_KIND) != BDJ_EXIT_UNSUPPORTED ||
          word(rec + BDJ_THREAD_EXIT_A) != BDJ_NO_OPCODE) {
        fail("a forged values area ran", k);
      }
      set_word(rec + BDJ_THREAD_EXIT_KIND, 0);
      set_word(rec + BDJ_THREAD_EXIT_A, 0);
      if (fnv_block(first, end) != before) fail("a forged values area changed the block", k);
      set_word(rec + BDJ_THREAD_VALUES, values);
      set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
    }
    printf("native-check: %u forged values areas refused at entry\n", (unsigned)(sizeof forged / sizeof forged[0]));
    block[word(BDJ_HEAP_STARTS) + (other >> 6)] &= (uint8_t)~(1u << ((other >> 3) & 7));
  }
  set_word(BDJ_HEAP_TOP, top_was);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, 0);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 0);
  values_untable(values);
  memset(block + first, 0, end - first);
}

/*
 * The loop's object and array instructions over a method in quick forms laid out by hand, with a class directory
 * holding int[]'s record: an object allocated (QUICK_NEW), an int field written and read, an int[10] allocated
 * (QUICK_NEWARRAY), an element stored and loaded, its length read; returns field + length. The hand-built tables sit
 * below HEAP_TOP so the allocations come after them; the block's header and memory are left as they were.
 */
static void check_objects(uint32_t first) {
  const uint32_t OBJECT_ID = 3, INT_ARRAY_ID = 4;
  const uint32_t code_words[] = {
    BDJ_QUICK_NEW, OBJECT_ID, 24,                          /*  0 new (24 bytes) */
    0x4b,                                                  /*  3 astore_0 */
    0x2a, 0x10, 77,                                        /*  4 aload_0 bipush 77 */
    BDJ_QUICK_PUTFIELD + BDJ_QUICK_KIND_INT, 16, 0,        /*  7 putfield (offset 16) */
    0x2a, BDJ_QUICK_GETFIELD + BDJ_QUICK_KIND_INT, 16, 0,  /* 10 aload_0 getfield (offset 16) */
    0x3c,                                                  /* 14 istore_1 */
    0x10, 10, BDJ_QUICK_NEWARRAY, INT_ARRAY_ID,            /* 15 bipush 10 newarray int */
    0x4d,                                                  /* 19 astore_2 */
    0x2c, 0x06, 0x1b, 0x4f,                                /* 20 aload_2 iconst_3 iload_1 iastore */
    0x2c, 0x06, 0x2e,                                      /* 24 aload_2 iconst_3 iaload */
    0x2c, 0xbe, 0x60, 0xac,                                /* 27 aload_2 arraylength iadd ireturn */
  };
  const uint32_t length = sizeof code_words / 4;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  /* 8-aligned, as in check_loop */
  uint32_t rec = (code + 4 * length + 8 + 7) & ~7u, values = rec + 96, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  uint32_t ints = bdj_class_record(INT_ARRAY_ID);
  set_word(ints + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(ints + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < length; i++) set_word(code + 4 * i, code_words[i]);
  uint32_t m = bdj_method_record(1);
  set_word(m + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(m + BDJ_METHOD_CODE, code);
  set_word(m + BDJ_METHOD_CODE_LENGTH, length);
  set_word(m + BDJ_METHOD_MAX_LOCALS, 3);
  set_word(m + BDJ_METHOD_ARG_SLOTS, 0);
  set_word(m + BDJ_METHOD_FRAME_SLOTS, 6);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_DEPTH, 1);
  set_word(frames + BDJ_FRAME_METHOD, 1);
  set_word(frames + BDJ_FRAME_SP, 3);
  set_word(frames + BDJ_FRAME_END, 6);
  /* the tables are below the top, as the heap's own are */
  set_word(BDJ_HEAP_TOP, end);
  int32_t exit = bdj_run(rec, 1000);
  if (exit != BDJ_EXIT_RETURNED) fail("the object method did not return", (unsigned)exit);
  if (bdj_slot_int(rec, 0) != 87) fail("the object method's result is wrong", (unsigned)bdj_slot_int(rec, 0));
  uint32_t object = end, array = end + 24;
  if (word(object + BDJ_OBJECT_CLASS) != OBJECT_ID || word(object + 16) != 77) fail("the object is not where the allocator puts it, or not written", word(object));
  if (word(array + BDJ_OBJECT_CLASS) != INT_ARRAY_ID || word(array + BDJ_OBJECT_LENGTH) != 10 || word(array + 16 + 12) != 77) {
    fail("the array is not where the allocator puts it, or not written", word(array));
  }
  if (word(BDJ_HEAP_TOP) != array + 56 || word(BDJ_HEAP_ALLOCATIONS) != 2) fail("the allocations are not counted", word(BDJ_HEAP_TOP));
  printf("native-check: an object and an int array allocated, stored into and read through the loop: %d\n", bdj_slot_int(rec, 0));
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, array + 56 - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * Calls, returns and an unwind in the loop alone, over two static methods laid out by hand: caller(n, e) calls
 * callee(n, e) by QUICK_INVOKESTATIC inside a range whose handler catches class `catch_id` and answers -1; callee
 * answers n + 1, or throws e when n is 0. With n = 5 the call and the return run in C (6); with n = 0 the exception
 * is thrown in the callee, which is popped, and caught in the caller (-1); with an unrelated catch class the unwind
 * stops at the entry frame with EXIT_THROW and the exception in the thread record. The block is left as it was.
 */
static void check_calls(uint32_t first) {
  const uint32_t EXC_ID = 3, OTHER_ID = 5;
  const uint32_t caller_words[] = {
    0x1a, 0x2b, BDJ_QUICK_INVOKESTATIC, 2, 0, /* 0 iload_0 aload_1 invokestatic callee */
    0xac,                                      /* 5 ireturn */
    0x57, 0x10, 0xff, 0xac,                    /* 6 pop bipush -1 ireturn */
  };
  const uint32_t callee_words[] = {
    0x1a, 0x9a, 0x00, 0x05, /* 0 iload_0 ifne +5 (6) */
    0x2b, 0xbf,             /* 4 aload_1 athrow */
    0x1a, 0x04, 0x60, 0xac, /* 6 iload_0 iconst_1 iadd ireturn */
  };
  const uint32_t nc = sizeof caller_words / 4, ne = sizeof callee_words / 4;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, caller_code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t callee_code = caller_code + 4 * nc, table = callee_code + 4 * ne, display = table + BDJ_HANDLER_BYTES;
  uint32_t rec = (display + 16 + 7) & ~7u, values = rec + 96, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  const uint32_t ids[2] = {EXC_ID, OTHER_ID};
  for (int k = 0; k < 2; k++) {
    uint32_t c = bdj_class_record(ids[k]);
    set_word(c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
    set_word(c + BDJ_CLASS_DEPTH, 0);
    set_word(c + BDJ_CLASS_DISPLAY, display + 4 * k);
    set_word(display + 4 * k, ids[k]);
  }
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < nc; i++) set_word(caller_code + 4 * i, caller_words[i]);
  for (uint32_t i = 0; i < ne; i++) set_word(callee_code + 4 * i, callee_words[i]);
  set_word(table + BDJ_HANDLER_START, 0);
  set_word(table + BDJ_HANDLER_END, 6);
  set_word(table + BDJ_HANDLER_PC, 6);
  uint32_t mc = bdj_method_record(1), me = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(mc + BDJ_METHOD_CODE, caller_code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 2);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(mc + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 5);
  set_word(mc + BDJ_METHOD_HANDLERS, table);
  set_word(mc + BDJ_METHOD_HANDLER_COUNT, 1);
  set_word(me + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(me + BDJ_METHOD_CODE, callee_code);
  set_word(me + BDJ_METHOD_CODE_LENGTH, ne);
  set_word(me + BDJ_METHOD_MAX_LOCALS, 2);
  set_word(me + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(me + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(me + BDJ_METHOD_FRAME_SLOTS, 4);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  /* the tables are below the top, as the heap's own are; the exception object above them */
  set_word(BDJ_HEAP_TOP, end);
  uint32_t exc = bdj_alloc(16);
  set_word(exc + BDJ_OBJECT_CLASS, EXC_ID);
  const int32_t ns[3] = {5, 0, 0};
  const uint32_t catches[3] = {EXC_ID, EXC_ID, OTHER_ID};
  const int32_t wants[3] = {6, -1, 0};
  for (int k = 0; k < 3; k++) {
    set_word(table + BDJ_HANDLER_CATCH, catches[k]);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 2);
    set_word(frames + BDJ_FRAME_END, 5);
    bdj_slot_set_int(rec, 0, ns[k]);
    bdj_slot_set_ref(rec, 1, exc);
    int32_t exit = bdj_run(rec, 1000);
    if (k < 2) {
      if (exit != BDJ_EXIT_RETURNED || bdj_slot_int(rec, 0) != wants[k] || bdj_thread_depth(rec) != 1) fail("a call in C did not return its value", (unsigned)k);
      if (word(rec + BDJ_THREAD_EXCEPTION) != 0) fail("a caught exception was left in the thread record", (unsigned)k);
    } else if (exit != BDJ_EXIT_THROW || word(rec + BDJ_THREAD_EXIT_A) != exc || word(rec + BDJ_THREAD_EXCEPTION) != exc ||
               bdj_thread_depth(rec) != 1 || word(frames + BDJ_FRAME_PC) != 2) {
      fail("an uncaught exception did not stop at the entry frame", (unsigned)exit);
    }
  }
  printf("native-check: a static call and its return, an exception caught in the caller and one passed out, in C alone\n");
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, exc + 16 - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * Monitors in the loop alone, over two static methods laid out by hand with a monitor table of 4 entries: caller(n, o)
 * enters o's monitor twice, calls callee(n, o) (static synchronized, on its class's mirror) inside a range whose
 * handler catches anything, and leaves o's monitor twice, answering callee's value or -1; callee answers n + 1, or
 * throws o when n is 0. Free monitors are taken and given back in C (the call and its return, the unwind through the
 * synchronized frame), and a held count is entered and left again; a monitor another thread holds, a count at its
 * limit, an entry index past the table and an entry naming another object each exit EXIT_MONITOR changing nothing;
 * a release that must be handed on (MONITOR_QUEUED) leaves the return, and the unwind, to TypeScript. The block is left
 * as it was.
 */
static void check_monitors(uint32_t first) {
  const uint32_t CLASS_ID = 6, TOKEN = 7, OTHER = 9;
  const uint32_t caller_words[] = {
    0x2b, 0xc2, 0x2b, 0xc2,                         /*  0 aload_1 monitorenter aload_1 monitorenter */
    0x1a, 0x2b, BDJ_QUICK_INVOKESTATIC, 2, 0,       /*  4 iload_0 aload_1 invokestatic callee */
    0x2b, 0xc3, 0x2b, 0xc3, 0xac,                   /*  9 aload_1 monitorexit aload_1 monitorexit ireturn */
    0x57, 0x2b, 0xc3, 0x2b, 0xc3, 0x10, 0xff, 0xac, /* 14 pop, the same exits, bipush -1 ireturn */
  };
  const uint32_t callee_words[] = {
    0x1a, 0x9a, 0x00, 0x05, /* 0 iload_0 ifne +5 (6) */
    0x2b, 0xbf,             /* 4 aload_1 athrow */
    0x1a, 0x04, 0x60, 0xac, /* 6 iload_0 iconst_1 iadd ireturn */
  };
  const uint32_t nc = sizeof caller_words / 4, ne = sizeof callee_words / 4;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, caller_code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t callee_code = caller_code + 4 * nc, table = callee_code + 4 * ne;
  uint32_t monitors = (table + BDJ_HANDLER_BYTES + 7) & ~7u;
  uint32_t rec = monitors + 4 * BDJ_MONITOR_ENTRY_BYTES, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < nc; i++) set_word(caller_code + 4 * i, caller_words[i]);
  for (uint32_t i = 0; i < ne; i++) set_word(callee_code + 4 * i, callee_words[i]);
  set_word(table + BDJ_HANDLER_START, 4);
  set_word(table + BDJ_HANDLER_END, 9);
  set_word(table + BDJ_HANDLER_PC, 14);
  set_word(table + BDJ_HANDLER_CATCH, 0);
  uint32_t mc = bdj_method_record(1), me = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(mc + BDJ_METHOD_CODE, caller_code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 2);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(mc + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 5);
  set_word(mc + BDJ_METHOD_HANDLERS, table);
  set_word(mc + BDJ_METHOD_HANDLER_COUNT, 1);
  set_word(me + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | BDJ_METHOD_IS_SYNCHRONIZED);
  set_word(me + BDJ_METHOD_CLASS, CLASS_ID);
  set_word(me + BDJ_METHOD_CODE, callee_code);
  set_word(me + BDJ_METHOD_CODE_LENGTH, ne);
  set_word(me + BDJ_METHOD_MAX_LOCALS, 2);
  set_word(me + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(me + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(me + BDJ_METHOD_FRAME_SLOTS, 4);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(rec + BDJ_THREAD_TOKEN, TOKEN);
  set_word(BDJ_HEAP_TOP, end);
  uint32_t o = bdj_alloc(16), mirror = bdj_alloc(16), stranger = bdj_alloc(16);
  /* the class's mirror, and the monitor table: entry 1 is o's, entry 2 the mirror's, entry 3 another object's */
  set_word(bdj_class_record(CLASS_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(bdj_class_record(CLASS_ID) + BDJ_CLASS_MIRROR, mirror);
  set_word(BDJ_HEAP_MONITORS, monitors);
  set_word(BDJ_HEAP_MONITORS_CAPACITY, 4);
  const uint32_t objects[3] = {o, mirror, stranger};
  for (uint32_t i = 0; i < 3; i++) {
    set_word(objects[i] + BDJ_OBJECT_MONITOR, i + 1);
    set_word(monitors + (i + 1) * BDJ_MONITOR_ENTRY_BYTES + BDJ_MONITOR_OBJECT, objects[i]);
  }
  uint32_t eo = monitors + BDJ_MONITOR_ENTRY_BYTES, em = eo + BDJ_MONITOR_ENTRY_BYTES;
  /* one case: the entries' owner, count and flags set, a run of caller(n, o), its exit and value */
  struct { int32_t n; uint32_t o_owner, o_count, m_flags, o_index; int32_t exit; uint32_t depth; int32_t value; } cases[] = {
    {5, 0, 0, 0, 1, BDJ_EXIT_RETURNED, 1, 6},                         /* a call and its return, all in C */
    {0, 0, 0, 0, 1, BDJ_EXIT_RETURNED, 1, -1},                        /* an unwind through the synchronized frame */
    {5, TOKEN, 3, 0, 1, BDJ_EXIT_RETURNED, 1, 6},                     /* held 3 times already: entered and left again */
    {5, OTHER, 1, 0, 1, BDJ_EXIT_MONITOR, 1, 0},                      /* another thread holds it */
    {5, TOKEN, UINT32_MAX, 0, 1, BDJ_EXIT_MONITOR, 1, 0},             /* its count at its limit */
    {5, 0, 0, 0, 4, BDJ_EXIT_MONITOR, 1, 0},                          /* an index past the table */
    {5, 0, 0, 0, 3, BDJ_EXIT_MONITOR, 1, 0},                          /* another object's entry */
    {5, 0, 0, BDJ_MONITOR_QUEUED, 1, BDJ_EXIT_RETURNED, 2, 6},        /* the callee's last release must be handed on */
    {0, 0, 0, BDJ_MONITOR_QUEUED, 1, BDJ_EXIT_THROW, 2, 0},           /* and so must the unwind's */
  };
  for (unsigned k = 0; k < sizeof cases / sizeof cases[0]; k++) {
    set_word(eo + BDJ_MONITOR_OWNER, cases[k].o_owner);
    set_word(eo + BDJ_MONITOR_COUNT, cases[k].o_count);
    set_word(em + BDJ_MONITOR_OWNER, 0);
    set_word(em + BDJ_MONITOR_COUNT, 0);
    set_word(em + BDJ_MONITOR_FLAGS, cases[k].m_flags);
    set_word(o + BDJ_OBJECT_MONITOR, cases[k].o_index);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(rec + BDJ_THREAD_EXCEPTION, 0);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 2);
    set_word(frames + BDJ_FRAME_END, 5);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    bdj_slot_set_int(rec, 0, cases[k].n);
    bdj_slot_set_ref(rec, 1, o);
    uint8_t before[4 * BDJ_MONITOR_ENTRY_BYTES];
    memcpy(before, block + monitors, sizeof before);
    int32_t exit = bdj_run(rec, 1000);
    uint32_t depth = bdj_thread_depth(rec);
    if (exit != cases[k].exit || depth != cases[k].depth) {
      fail("a monitor case exited otherwise", k);
      continue;
    }
    if (exit == BDJ_EXIT_RETURNED && depth == 1) {
      if (bdj_slot_int(rec, 0) != cases[k].value) fail("a monitor case's value is wrong", k);
      if (word(eo + BDJ_MONITOR_OWNER) != cases[k].o_owner || word(eo + BDJ_MONITOR_COUNT) != cases[k].o_count) fail("o's monitor was not given back as it was", k);
      if (word(em + BDJ_MONITOR_OWNER) != 0 || word(em + BDJ_MONITOR_COUNT) != 0) fail("the mirror's monitor was not given back", k);
    } else if (exit == BDJ_EXIT_MONITOR) {
      if (word(rec + BDJ_THREAD_EXIT_A) != BDJ_MONITOR_ENTER || word(rec + BDJ_THREAD_EXIT_B) != o || word(frames + BDJ_FRAME_PC) != 1) fail("a refused monitorenter's exit is wrong", k);
      if (memcmp(before, block + monitors, sizeof before) != 0) fail("a refused monitorenter changed the table", k);
    } else {
      /* the callee's frame left to TypeScript, holding the mirror's monitor, which the loop did not give back */
      uint32_t f = frames + BDJ_FRAME_RECORD_BYTES;
      if (bdj_frame_flags(f) != BDJ_FRAME_HOLDS_LOCK || word(f + BDJ_FRAME_LOCK) != mirror) fail("the synchronized frame does not name its lock", k);
      if (word(em + BDJ_MONITOR_OWNER) != TOKEN || word(em + BDJ_MONITOR_COUNT) != 1) fail("the mirror's monitor is not held once", k);
      if (word(eo + BDJ_MONITOR_OWNER) != TOKEN || word(eo + BDJ_MONITOR_COUNT) != 2) fail("o's monitor is not held twice", k);
      if (exit == BDJ_EXIT_THROW && word(rec + BDJ_THREAD_EXCEPTION) != o) fail("the exception is not pending", k);
    }
  }
  printf("native-check: monitors entered, left, refused and left to TypeScript in the loop as the cases require\n");
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, stranger + 16 - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* The module's fmod and fmodf against this machine's C library, bit for bit (any NaN equal), on random bit patterns. */
static void check_fmod(void) {
  uint64_t x = 0x9e3779b97f4a7c15ull;
  unsigned wrong = 0;
  for (unsigned i = 0; i < 1000000; i++) {
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    uint64_t y = x * 0xd1342543de82ef95ull;
    double a = bits_double(x), b = bits_double(i % 3 == 0 ? (x & 0xfff0000000000000ull) | (y >> 12) : y);
    double r = bdj_fmod(a, b), c = fmod(a, b);
    if (!(r != r && c != c) && double_bits(r) != double_bits(c)) wrong++;
    float fa = bits_float((uint32_t)x), fb = bits_float((uint32_t)(i % 3 == 0 ? ((x & 0xff800000u) | ((y >> 41) & 0x7fffffu)) : (y >> 32)));
    float fr = bdj_fmodf(fa, fb), fc = fmodf(fa, fb);
    if (!(fr != fr && fc != fc) && float_bits(fr) != float_bits(fc)) wrong++;
  }
  if (wrong != 0) fail("fmod or fmodf differs from the C library's", wrong);
  else printf("native-check: fmod and fmodf equal the C library's on a million operand pairs each\n");
}

/* Lays out `block`'s header as Block does for a new block of MAX_BYTES at most; answers the first object's offset. */
/*
 * Calls the loop finishes itself (METHOD_C_CALL), over a static method laid out by hand: caller(src, dst, s, i) calls
 * System.arraycopy(src, 1, dst, 0, 3) (a native whose record names C_CALL_ARRAYCOPY) by QUICK_INVOKESTATIC, then
 * s.charAt(i) (an intrinsic's record naming C_CALL_STRING_CHAR_AT) by QUICK_INVOKESPECIAL, and answers the char. src
 * and dst are char[5] and s a String whose value is dst: both calls finish in C ('l'). Then each with a forged
 * argument: a source length past the top, one whose bytes wrap 32 bits, a source reference whose header lies past the
 * top, one misaligned, one below the first object, a destination that is no array, both arrays' references wholly past
 * the top, a String whose value has a forged length, and a String whose fields lie past the top. Each is left to
 * TypeScript (EXIT_CALL naming the call, the destination as it was before the call, and arraycopy's argument slots,
 * which the call reads in place, as they were), and no access of any run is made at or past the top. Each answer is
 * counted under its call (bdj_c_call_count). The block is left as it was.
 */
static void check_c_calls(uint32_t first) {
  const uint32_t CHARS_ID = 3, STRING_ID = 4, CHAR_ID = 9;
  const uint32_t caller_words[] = {
    0x2a, 0x04, 0x2b, 0x03, 0x06, BDJ_QUICK_INVOKESTATIC, 2, 0, /*  0 aload_0 iconst_1 aload_1 iconst_0 iconst_3 arraycopy */
    0x2c, 0x1d, BDJ_QUICK_INVOKESPECIAL, 3, 0,                 /*  8 aload_2 iload_3 charAt */
    0xac,                                                      /* 13 ireturn */
  };
  const uint32_t nc = sizeof caller_words / 4;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t rec = (code + 4 * nc + 7) & ~7u, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  uint32_t chars = bdj_class_record(CHARS_ID), string = bdj_class_record(STRING_ID), prim = bdj_class_record(CHAR_ID);
  set_word(prim + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_PRIMITIVE);
  set_word(chars + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY);
  set_word(chars + BDJ_CLASS_ELEMENT_BYTES, 2);
  set_word(chars + BDJ_CLASS_COMPONENT, CHAR_ID);
  set_word(string + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_STRING);
  set_word(string + BDJ_CLASS_STRING_FIELDS, 16u | (24u << 16));
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < nc; i++) set_word(code + 4 * i, caller_words[i]);
  uint32_t mc = bdj_method_record(1), copy = bdj_method_record(2), at = bdj_method_record(3);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 4);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 4);
  set_word(mc + BDJ_METHOD_SHAPE, 4 | (1u << 16));
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 10);
  set_word(copy + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | BDJ_METHOD_IS_NATIVE | BDJ_METHOD_RETURNS_VOID);
  set_word(copy + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(copy + BDJ_METHOD_SHAPE, 5);
  set_word(copy + BDJ_METHOD_C_CALL, BDJ_C_CALL_ARRAYCOPY);
  set_word(at + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC);
  set_word(at + BDJ_METHOD_CLASS, STRING_ID);
  set_word(at + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(at + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(at + BDJ_METHOD_C_CALL, BDJ_C_CALL_STRING_CHAR_AT);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* src "hello", dst, s (value dst), a second char[] for a forged length, and a String at the top whose fields lie past it */
  uint32_t src = bdj_alloc(32), dst = bdj_alloc(32), s = bdj_alloc(32), other = bdj_alloc(32), tail = bdj_alloc(16);
  const uint16_t hello[5] = {'h', 'e', 'l', 'l', 'o'};
  const uint32_t arrays[3] = {src, dst, other};
  for (int k = 0; k < 3; k++) {
    set_word(arrays[k] + BDJ_OBJECT_CLASS, CHARS_ID);
    set_word(arrays[k] + BDJ_OBJECT_LENGTH, 5);
  }
  memcpy(block + src + BDJ_OBJECT_HEADER_BYTES, hello, sizeof hello);
  set_word(s + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(tail + BDJ_OBJECT_CLASS, STRING_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the objects are not where the allocator puts them", top);
  enum { CASES = 10 };
  /* each case: the arguments, a forged length for src (0 for none), and the call it must be left at (0: none) */
  struct { uint32_t src, dst, s, src_length, value, value_length, left_at; } cases[CASES] = {
    {src, dst, s, 0, dst, 0, 0},
    {src, dst, s, 0x7fffffffu, dst, 0, 2},
    {src, dst, s, 0x80000000u, dst, 0, 2},
    {top - 8, dst, s, 0, dst, 0, 2},
    {src + 4, dst, s, 0, dst, 0, 2},
    {first - 64, dst, s, 0, dst, 0, 2},
    {src, s, s, 0, dst, 0, 2},
    {top + 64, top + 128, s, 0, dst, 0, 2},
    {src, dst, s, 0, other, 0xffffffffu, 3},
    {src, dst, tail, 0, dst, 0, 3},
  };
  unsigned refused = 0;
  uint32_t copy_done = bdj_c_call_count(BDJ_C_CALL_ARRAYCOPY, BDJ_C_DONE), copy_left = bdj_c_call_count(BDJ_C_CALL_ARRAYCOPY, BDJ_C_LEAVE);
  uint32_t at_done = bdj_c_call_count(BDJ_C_CALL_STRING_CHAR_AT, BDJ_C_DONE), at_left = bdj_c_call_count(BDJ_C_CALL_STRING_CHAR_AT, BDJ_C_LEAVE);
  for (int k = 0; k < CASES; k++) {
    memset(block + dst + BDJ_OBJECT_HEADER_BYTES, 0, 10);
    set_word(src + BDJ_OBJECT_LENGTH, cases[k].src_length != 0 ? cases[k].src_length : 5);
    set_word(other + BDJ_OBJECT_LENGTH, cases[k].value_length != 0 ? cases[k].value_length : 5);
    set_word(s + 16, cases[k].value);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 4);
    set_word(frames + BDJ_FRAME_END, 10);
    bdj_slot_set_ref(rec, 0, cases[k].src);
    bdj_slot_set_ref(rec, 1, cases[k].dst);
    bdj_slot_set_ref(rec, 2, cases[k].s);
    bdj_slot_set_int(rec, 3, 1);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    if (bdj_trace_max >= top) fail("a C call read or wrote at or past the top", (unsigned)k);
    int copied = memcmp(block + dst + BDJ_OBJECT_HEADER_BYTES, hello + 1, 6) == 0;
    if (cases[k].left_at == 0) {
      if (exit != BDJ_EXIT_RETURNED || bdj_slot_int(rec, 0) != 'l' || !copied) fail("the C calls did not finish", (unsigned)k);
    } else if (exit != BDJ_EXIT_CALL || word(rec + BDJ_THREAD_EXIT_B) != cases[k].left_at) {
      fail("a C call with a forged argument was not left to TypeScript", (unsigned)k);
    } else if (copied != (cases[k].left_at == 3)) {
      fail("a C call left to TypeScript changed the destination", (unsigned)k);
    } else if (cases[k].left_at == 2 && (bdj_slot_ref(rec, 4) != cases[k].src || bdj_slot_int(rec, 5) != 1 || bdj_slot_ref(rec, 6) != cases[k].dst ||
                                         bdj_slot_int(rec, 7) != 0 || bdj_slot_int(rec, 8) != 3)) {
      fail("a C call left to TypeScript changed its argument slots", (unsigned)k);
    } else refused++;
  }
  /* arraycopy finishes in the first run and in the two left at charAt; charAt finishes in the first */
  if (bdj_c_call_count(BDJ_C_CALL_ARRAYCOPY, BDJ_C_DONE) - copy_done != 3 || bdj_c_call_count(BDJ_C_CALL_ARRAYCOPY, BDJ_C_LEAVE) - copy_left != CASES - 3 ||
      bdj_c_call_count(BDJ_C_CALL_STRING_CHAR_AT, BDJ_C_DONE) - at_done != 1 || bdj_c_call_count(BDJ_C_CALL_STRING_CHAR_AT, BDJ_C_LEAVE) - at_left != 2 ||
      bdj_c_call_count(BDJ_C_CALL_ARRAYCOPY, BDJ_C_BYTECODE) != 0 || bdj_c_call_count(BDJ_C_CALL_COUNT, BDJ_C_DONE) != 0 || bdj_c_call_count(BDJ_C_CALL_ARRAYCOPY, 3) != 0) {
    fail("the C calls' answers were not counted as given", 0);
  }
  if (refused == CASES - 1) {
    printf("native-check: arraycopy and charAt finished in C; forged lengths, references and fields left to TypeScript, their argument slots untouched, no access at or past the top; every answer counted\n");
  }
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* What one call of check_more_c_calls runs: the call, its arguments' loads (iload or lload of a local), whether it is
 * an instance method, whether it answers a value. */
typedef struct {
  uint32_t call, nloads, loads[5][2], instance, answers;
} c_case;

/* Stand-ins in check_more_c_calls' table for the objects it allocates, resolved when a run starts. */
enum { T_PLAIN = 0xf1000001u, T_REFS, T_S, T_CHARS, T_TAIL, T_TOP_8, T_REFS_4, T_LOW, T_BYTES };

/* How a run of check_more_c_calls must end: finished with its value, finished (any value), or left to TypeScript. */
enum { FINISHED, FINISHED_ANY, LEFT };

/* One run of check_more_c_calls: its call, its six locals (a long as two words, low first, in the slot of its first),
 * an object word forged for the run (a stand-in and an offset, with the value), the room before a collection, the
 * table class, its end, and whether its caller's class is outside the class library (no CLASS_IS_LIBRARY). */
typedef struct {
  uint32_t k, local[6], local_hi[6], forge_obj, forge_off, forge_value, room, table, end, want, stranger;
} c_run;

/*
 * The C calls of String(char[], int, int), String.lastIndexOf, Unsafe's object accessors on reference arrays,
 * Object.hashCode and the Float bits natives, each through a caller laid out by hand whose six locals are the call's
 * arguments: with arguments it finishes (its answer, its stores, the new string's value checked), and with forged or
 * unfinished ones it leaves to TypeScript (EXIT_CALL at the callee, the objects and the top as they were): an index
 * past the array, a long index of more than 32 bits, an object that is no reference array or no String, a length past
 * the top, a reference past the top, misaligned or below the objects, a table object, a count of 0 or past the chars,
 * a negative offset, no room for the copy, a supplementary char, no identity hash yet, a NaN; and Unsafe's, called
 * from a class outside the class library or storing a value the array's component class does not take. No access of
 * any run is made at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_more_c_calls(uint32_t first) {
  const uint32_t REFS_ID = 3, STRING_ID = 4, CHARS_ID = 5, PLAIN_ID = 6, LIBRARY_ID = 7, BYTES_ID = 8, CHAR_ID = 9;
  enum { I = 0x15, L = 0x16 };
  static const c_case cases[] = {
    /* 0 */ {BDJ_C_CALL_UNSAFE_GET_OBJECT, 3, {{I, 0}, {I, 1}, {L, 2}}, 1, 1},
    /* 1 */ {BDJ_C_CALL_UNSAFE_PUT_OBJECT, 4, {{I, 0}, {I, 1}, {L, 2}, {I, 4}}, 1, 0},
    /* 2 */ {BDJ_C_CALL_UNSAFE_CAS_OBJECT, 5, {{I, 0}, {I, 1}, {L, 2}, {I, 4}, {I, 5}}, 1, 1},
    /* 3 */ {BDJ_C_CALL_STRING_FROM_CHARS, 4, {{I, 0}, {I, 1}, {I, 2}, {I, 3}}, 1, 0},
    /* 4 */ {BDJ_C_CALL_STRING_LAST_INDEX_OF, 3, {{I, 0}, {I, 1}, {I, 2}}, 1, 1},
    /* 5 */ {BDJ_C_CALL_OBJECT_HASH_CODE, 1, {{I, 0}}, 1, 1},
    /* 6 */ {BDJ_C_CALL_INT_BITS_TO_FLOAT, 1, {{I, 0}}, 0, 1},
    /* 7 */ {BDJ_C_CALL_FLOAT_TO_RAW_INT_BITS, 1, {{I, 0}}, 0, 1},
    /* 8 */ {BDJ_C_CALL_CRC32_UPDATE_BYTES, 4, {{I, 0}, {I, 1}, {I, 2}, {I, 3}}, 0, 1},
    /* 9 */ {BDJ_C_CALL_PNG_UPDATE_CRC, 4, {{I, 0}, {I, 1}, {I, 2}, {I, 3}}, 0, 1},
  };
  static const c_run runs[] = {
    {0, {T_PLAIN, T_REFS, 2}, {0}, 0, 0, 0, 0, 0, FINISHED, T_S, 0},
    {0, {T_PLAIN, T_REFS, 0}, {0}, 0, 0, 0, 0, 0, FINISHED, 0, 0},
    {0, {T_PLAIN, T_REFS, 4}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_REFS, 0}, {0, 0, 1}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_S, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_PLAIN, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_REFS, 1}, {0}, T_REFS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_TOP_8, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_REFS_4, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_LOW, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_REFS, 2}, {0}, 0, 0, 0, 0, 1, LEFT, 0, 0},
    {0, {T_PLAIN, 0, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {0, {T_PLAIN, T_REFS, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 1},
    {1, {T_PLAIN, T_REFS, 1, 0, T_PLAIN}, {0}, 0, 0, 0, 0, 0, FINISHED_ANY, 0, 0},
    {1, {T_PLAIN, T_REFS, 4, 0, T_PLAIN}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {1, {T_PLAIN, T_REFS, 0, 0, T_PLAIN}, {0, 0, 0x80000000u}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {1, {T_PLAIN, T_REFS, 1, 0, T_PLAIN}, {0}, 0, 0, 0, 0, 1, LEFT, 0, 0},
    {1, {T_PLAIN, T_REFS, 1, 0, T_PLAIN}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 1},
    {1, {T_PLAIN, T_REFS, 1, 0, T_CHARS}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {1, {T_PLAIN, T_REFS, 1, 0, T_TOP_8}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {2, {T_PLAIN, T_REFS, 2, 0, T_S, T_PLAIN}, {0}, 0, 0, 0, 0, 0, FINISHED, 1, 0},
    {2, {T_PLAIN, T_REFS, 3, 0, T_S, T_PLAIN}, {0}, 0, 0, 0, 0, 0, FINISHED, 0, 0},
    {2, {T_PLAIN, T_REFS, 5, 0, T_S, T_PLAIN}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {2, {T_PLAIN, T_CHARS, 0, 0, 0, T_PLAIN}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {2, {T_PLAIN, T_REFS, 2, 0, T_S, T_CHARS}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {2, {T_PLAIN, T_REFS, 2, 0, T_S, T_PLAIN}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 1},
    {3, {T_S, T_CHARS, 1, 3}, {0}, 0, 0, 0, 0, 0, FINISHED_ANY, 0, 0},
    {3, {T_S, T_CHARS, 1, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_CHARS, 3, 3}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_CHARS, 0xffffffffu, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_CHARS, 0, 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_CHARS, 0x7fffffffu, 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_CHARS, 0, 2}, {0}, T_CHARS, BDJ_OBJECT_LENGTH, 0x40000000u, 0, 0, LEFT, 0, 0},
    {3, {T_PLAIN, T_CHARS, 0, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_TAIL, T_CHARS, 0, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_REFS, 0, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, 0, 0, 2}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {3, {T_S, T_CHARS, 0, 2}, {0}, 0, 0, 0, 8, 0, LEFT, 0, 0},
    {4, {T_S, 'l', 10}, {0}, 0, 0, 0, 0, 0, FINISHED, 3, 0},
    {4, {T_S, 'l', 2}, {0}, 0, 0, 0, 0, 0, FINISHED, 2, 0},
    {4, {T_S, 'z', 4}, {0}, 0, 0, 0, 0, 0, FINISHED, 0xffffffffu, 0},
    {4, {T_S, 'h', 0xffffffffu}, {0}, 0, 0, 0, 0, 0, FINISHED, 0xffffffffu, 0},
    {4, {T_S, 'h', 0x80000000u}, {0}, 0, 0, 0, 0, 0, FINISHED, 0xffffffffu, 0},
    {4, {T_S, 'h', 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, FINISHED, 0, 0},
    {4, {T_S, 0x10000, 4}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {4, {T_S, 'l', 4}, {0}, T_CHARS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, 0, LEFT, 0, 0},
    {4, {T_S, 'l', 4}, {0}, T_S, 16, T_TOP_8, 0, 0, LEFT, 0, 0},
    {4, {T_TAIL, 'l', 4}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {5, {T_PLAIN}, {0}, T_PLAIN, BDJ_OBJECT_HASH, 0x1234, 0, 0, FINISHED, 0x1234, 0},
    {5, {T_PLAIN}, {0}, T_PLAIN, BDJ_OBJECT_HASH, 0x80000005u, 0, 0, FINISHED, 5, 0},
    {5, {T_PLAIN}, {0}, T_PLAIN, BDJ_OBJECT_HASH, 0x80000000u, 0, 0, LEFT, 0, 0},
    {5, {T_PLAIN}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {5, {T_TOP_8}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {5, {T_PLAIN}, {0}, T_PLAIN, BDJ_OBJECT_CLASS, 77, 0, 0, LEFT, 0, 0},
    {6, {0x3f800000u}, {0}, 0, 0, 0, 0, 0, FINISHED, 0x3f800000u, 0},
    {6, {0x7f800000u}, {0}, 0, 0, 0, 0, 0, FINISHED, 0x7f800000u, 0},
    {6, {0x7fc00000u}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {7, {0x80000000u}, {0}, 0, 0, 0, 0, 0, FINISHED, 0x80000000u, 0},
    {7, {0xff800001u}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0x1234, T_BYTES, 8, 0}, {0}, 0, 0, 0, 0, 0, FINISHED, 0x1234, 0},
    {8, {0x1234, T_BYTES, 0, 8}, {0}, 0, 0, 0, 0, 0, FINISHED_ANY, 0, 0},
    {8, {0x1234, T_BYTES, 3, 5}, {0}, 0, 0, 0, 0, 0, FINISHED_ANY, 0, 0},
    {8, {0, T_BYTES, 0xffffffffu, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 0, 0xffffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 1, 8}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 9, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 0x7fffffffu, 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 4, 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_LENGTH, 0x80000000u, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_CLASS, 77, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_CLASS, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_PLAIN, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_CHARS, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_REFS, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_TAIL, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_TOP_8, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_LOW, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, 0, 0, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {8, {0, T_BYTES + 100, 0, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0x1234, T_BYTES, 8, 0}, {0}, 0, 0, 0, 0, 0, FINISHED, 0x1234, 0},
    {9, {0x1234, T_BYTES, 0, 8}, {0}, 0, 0, 0, 0, 0, FINISHED_ANY, 0, 0},
    {9, {0x1234, T_BYTES, 3, 5}, {0}, 0, 0, 0, 0, 0, FINISHED_ANY, 0, 0},
    {9, {0, T_BYTES, 0xffffffffu, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 0, 0xffffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 1, 8}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 9, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 0x7fffffffu, 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 4, 0x7fffffffu}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_LENGTH, 0x80000000u, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_CLASS, 77, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES, 0, 8}, {0}, T_BYTES, BDJ_OBJECT_CLASS, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_PLAIN, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_CHARS, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_REFS, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_TAIL, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_TOP_8, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_LOW, 0, 1}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, 0, 0, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
    {9, {0, T_BYTES + 100, 0, 0}, {0}, 0, 0, 0, 0, 0, LEFT, 0, 0},
  };
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t rec = (code + 4 * 16 + 7) & ~7u, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  uint32_t refs_c = bdj_class_record(REFS_ID), string_c = bdj_class_record(STRING_ID), chars_c = bdj_class_record(CHARS_ID);
  set_word(refs_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_REF_ARRAY);
  set_word(refs_c + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(refs_c + BDJ_CLASS_COMPONENT, PLAIN_ID);
  /* the callers' class: the class library's, as the Unsafe calls require, but where a run says not */
  set_word(bdj_class_record(LIBRARY_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_LIBRARY);
  set_word(string_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_STRING);
  set_word(string_c + BDJ_CLASS_STRING_FIELDS, 16u | (24u << 16));
  set_word(chars_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY);
  set_word(chars_c + BDJ_CLASS_ELEMENT_BYTES, 2);
  set_word(chars_c + BDJ_CLASS_COMPONENT, CHAR_ID);
  set_word(bdj_class_record(PLAIN_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(bdj_class_record(BYTES_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(BYTES_ID) + BDJ_CLASS_ELEMENT_BYTES, 1);
  set_word(bdj_class_record(CHAR_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_PRIMITIVE);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 6);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 6);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 14);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* refs (a reference array of 4), s (a String), chars "hello", a plain object, then a String at the top whose fields lie past it */
  uint32_t refs = bdj_alloc(32), s = bdj_alloc(32), chars = bdj_alloc(32), bytes = bdj_alloc(24), plain = bdj_alloc(16), tail = bdj_alloc(16);
  set_word(refs + BDJ_OBJECT_CLASS, REFS_ID);
  set_word(refs + BDJ_OBJECT_LENGTH, 4);
  set_word(s + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(s + 16, chars);
  set_word(chars + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(chars + BDJ_OBJECT_LENGTH, 5);
  const uint16_t hello[5] = {'h', 'e', 'l', 'l', 'o'};
  memcpy(block + chars + BDJ_OBJECT_HEADER_BYTES, hello, sizeof hello);
  set_word(bytes + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(bytes + BDJ_OBJECT_LENGTH, 8);
  set_word(plain + BDJ_OBJECT_CLASS, PLAIN_ID);
  set_word(tail + BDJ_OBJECT_CLASS, STRING_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the objects are not where the allocator puts them", top);
  const uint32_t stand_in[9] = {plain, refs, s, chars, tail, top - 8, refs + 4, first - 64, bytes};
  static uint8_t before[256];
  uint32_t span = top - refs;
  if (span > sizeof before) fail("the objects take more than the check keeps", span);
  unsigned passed = 0;
  const unsigned nruns = sizeof runs / sizeof runs[0];
  for (unsigned r = 0; r < nruns; r++) {
    const c_run *run = &runs[r];
    const c_case *c = &cases[run->k];
#define RESOLVE(v) ((v) >= T_PLAIN && (v) <= T_BYTES ? stand_in[(v) - T_PLAIN] : (v))
    for (uint32_t i = 0; i < 4; i++) set_word(refs + BDJ_OBJECT_HEADER_BYTES + 4 * i, i == 2 ? s : 0);
    uint32_t nc = 0, args = 0;
    for (uint32_t i = 0; i < c->nloads; i++) {
      set_word(code + 4 * nc++, c->loads[i][0]);
      set_word(code + 4 * nc++, c->loads[i][1]);
      args += c->loads[i][0] == L ? 2 : 1;
    }
    set_word(code + 4 * nc++, c->instance ? BDJ_QUICK_INVOKESPECIAL : BDJ_QUICK_INVOKESTATIC);
    set_word(code + 4 * nc++, 2);
    set_word(code + 4 * nc++, 0);
    set_word(code + 4 * nc++, c->answers ? 0xac : 0xb1);
    set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
    set_word(mc + BDJ_METHOD_CLASS, run->stranger ? PLAIN_ID : LIBRARY_ID);
    set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | (c->answers ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(mc + BDJ_METHOD_SHAPE, 6 | (c->answers << 16));
    set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC | (c->instance ? 0 : BDJ_METHOD_IS_STATIC) |
                                            (c->answers ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(callee + BDJ_METHOD_CLASS, STRING_ID);
    set_word(callee + BDJ_METHOD_ARG_SLOTS, args);
    set_word(callee + BDJ_METHOD_SHAPE, args | (c->answers << 16));
    set_word(callee + BDJ_METHOD_C_CALL, c->call);
    uint32_t forge_at = run->forge_obj == 0 ? 0 : RESOLVE(run->forge_obj) + run->forge_off;
    uint32_t forged_was = forge_at == 0 ? 0 : word(forge_at);
    if (forge_at != 0) set_word(forge_at, RESOLVE(run->forge_value));
    uint32_t room_was = word(BDJ_HEAP_ROOM), used_was = word(BDJ_HEAP_USED);
    if (run->room != 0) set_word(BDJ_HEAP_ROOM, run->room);
    set_word(BDJ_HEAP_TABLE_CLASS, run->table ? REFS_ID : 0);
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 6);
    set_word(frames + BDJ_FRAME_END, 14);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    for (uint32_t i = 0; i < 6; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, RESOLVE(run->local[i]));
      set_word(values + i * BDJ_SLOT_BYTES + 4, run->local_hi[i]);
    }
    memcpy(before, block + refs, span);
    uint32_t top_before = word(BDJ_HEAP_TOP);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    uint32_t top_after = word(BDJ_HEAP_TOP);
    if (bdj_trace_max >= top_after) fail("a C call read or wrote at or past the top", r);
    int same = memcmp(before, block + refs, span) == 0 && top_after == top_before;
    int ok = 0;
    if (run->end == LEFT) {
      ok = exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same;
      if (!ok) fail("a C call it must leave was not left to TypeScript as it was", r);
    } else if (exit != BDJ_EXIT_RETURNED) {
      fail("a C call it must finish was not finished", r);
    } else if (run->end == FINISHED && word(values) != RESOLVE(run->want)) {
      fail("a C call answered wrong", r);
    } else if (run->k == 1 && word(refs + BDJ_OBJECT_HEADER_BYTES + 4) != plain) {
      fail("Unsafe.putObject did not store", r);
    } else if (run->k == 2 && run->want == 1 && word(refs + BDJ_OBJECT_HEADER_BYTES + 8) != plain) {
      fail("Unsafe.compareAndSwapObject did not swap", r);
    } else if (run->k == 2 && run->want == 0 && !same) {
      fail("Unsafe.compareAndSwapObject changed what it did not swap", r);
    } else if (run->k == 3) {
      uint32_t copy = word(s + 16);
      ok = copy == top_before && top_after == top_before + 24 && word(copy + BDJ_OBJECT_CLASS) == CHARS_ID &&
           word(copy + BDJ_OBJECT_LENGTH) == 3 && memcmp(block + copy + BDJ_OBJECT_HEADER_BYTES, hello + 1, 6) == 0 &&
           memcmp(block + chars + BDJ_OBJECT_HEADER_BYTES, hello, sizeof hello) == 0;
      if (!ok) fail("String(char[], int, int) did not make its copy", r);
    } else {
      ok = 1;
    }
    if (ok) passed++;
    /* put back what the run changed: the forgery, the room, the string's value, the copy */
    if (forge_at != 0) set_word(forge_at, forged_was);
    set_word(BDJ_HEAP_TABLE_CLASS, 0);
    set_word(s + 16, chars);
    if (top_after != top_before) {
      memset(block + top_before, 0, top_after - top_before);
      block[BDJ_HEAP_HEADER_BYTES + (top_before >> 6)] &= (uint8_t)~(1u << ((top_before >> 3) & 7));
      set_word(BDJ_HEAP_TOP, top_before);
    }
    set_word(BDJ_HEAP_ROOM, room_was);
    set_word(BDJ_HEAP_USED, used_was);
#undef RESOLVE
  }
  if (passed == nruns) {
    printf("native-check: String(char[], int, int), lastIndexOf, Unsafe's object accessors, Object.hashCode, the Float bits and the two CRC calls finished in C; forged indexes, lengths, references, a table object, no room, NaNs, Unsafe from outside the class library and stores of another class left to TypeScript, no access at or past the top\n");
  } else {
    fail("not every run of the further C calls passed", passed);
  }
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* One run of check_bytecode_c_calls: the call (0 HashMap.hash, 1 append, 2 String(char[], int, int)), its locals,
 * the builder's count, the callee's flags added and whether its code is written, the frames capacity, how it must end
 * and the value it must answer. */
typedef struct {
  uint32_t k, local[4], count, flags, no_code, frames, end, want;
} b_run;

/* How a run of check_bytecode_c_calls must end: finished in C, the bytecode entered, left to TypeScript, or the
 * frames area too small for the bytecode's frame. */
enum { B_DONE, B_BYTECODE, B_LEFT, B_STACK };

/*
 * The run-the-bytecode answer (C_BYTECODE) of HashMap.hash, append(String) and String(char[], int, int), each through
 * a caller laid out by hand, its callee's code a stand-in (bipush 77; ireturn, or return): a key that is no String, a
 * null to append, chars that do not fit the builder, null chars, a count of 0, a range past the chars each enter the
 * callee's code in the loop (its answer 77, the objects unchanged); the same with the callee's code not written, or
 * rejected, synchronized, native or abstract, is left to TypeScript (EXIT_CALL at the callee, the objects unchanged),
 * and with no room in the frames area for the callee's frame the loop asks for it (EXIT_NEEDS_STACK). Forged
 * references stay left, the easy cases finished. Every answer is counted under its call; no access of any run is made
 * at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_bytecode_c_calls(uint32_t first) {
  const uint32_t STRING_ID = 3, CHARS_ID = 4, PLAIN_ID = 5, BUILDER_ID = 6, CHAR_ID = 7;
  static const uint32_t calls[3] = {BDJ_C_CALL_HASHMAP_HASH, BDJ_C_CALL_APPEND_STRING, BDJ_C_CALL_STRING_FROM_CHARS};
  static const uint32_t nargs[3] = {1, 2, 4}, answers[3] = {1, 1, 0}, instance[3] = {0, 1, 1};
  static const b_run runs[] = {
    {0, {T_PLAIN}, 0, 0, 0, 4, B_BYTECODE, 77},
    {0, {T_PLAIN}, 0, 0, 1, 4, B_LEFT, 0},
    {0, {T_PLAIN}, 0, BDJ_METHOD_CODE_REJECTED, 0, 4, B_LEFT, 0},
    {0, {T_PLAIN}, 0, BDJ_METHOD_IS_SYNCHRONIZED, 0, 4, B_LEFT, 0},
    {0, {T_PLAIN}, 0, BDJ_METHOD_IS_NATIVE, 0, 4, B_LEFT, 0},
    {0, {T_PLAIN}, 0, BDJ_METHOD_IS_ABSTRACT, 0, 4, B_LEFT, 0},
    {0, {T_PLAIN}, 0, 0, 0, 1, B_STACK, 0},
    {0, {T_CHARS}, 0, 0, 0, 4, B_BYTECODE, 77},
    {0, {0}, 0, 0, 0, 4, B_DONE, 0},
    {0, {T_TOP_8}, 0, 0, 0, 4, B_LEFT, 0},
    {0, {T_LOW}, 0, 0, 0, 4, B_LEFT, 0},
    {0, {T_TAIL}, 0, 0, 0, 4, B_LEFT, 0},
    /* append: the builder (T_REFS stands for it) holds `count` chars of a char[5]; s's value is "hello" */
    {1, {T_REFS, T_S}, 0, 0, 0, 4, B_DONE, T_REFS},
    {1, {T_REFS, T_S}, 1, 0, 0, 4, B_BYTECODE, 77},
    {1, {T_REFS, 0}, 0, 0, 0, 4, B_BYTECODE, 77},
    {1, {T_REFS, 0}, 0, 0, 1, 4, B_LEFT, 0},
    {1, {T_REFS, T_S}, 1, BDJ_METHOD_CODE_REJECTED, 0, 4, B_LEFT, 0},
    {1, {T_REFS, T_S}, 0x80000000u, 0, 0, 4, B_LEFT, 0},
    {1, {T_REFS, T_PLAIN}, 0, 0, 0, 4, B_LEFT, 0},
    {1, {T_REFS, T_TOP_8}, 0, 0, 0, 4, B_LEFT, 0},
    {1, {T_S, T_S}, 0, 0, 0, 4, B_LEFT, 0},
    {1, {T_PLAIN, 0}, 0, 0, 0, 4, B_LEFT, 0},
    /* String(char[], int, int) */
    {2, {T_S, 0, 0, 2}, 0, 0, 0, 4, B_BYTECODE, 0},
    {2, {T_S, T_CHARS, 1, 0}, 0, 0, 0, 4, B_BYTECODE, 0},
    {2, {T_S, T_CHARS, 0xffffffffu, 2}, 0, 0, 0, 4, B_BYTECODE, 0},
    {2, {T_S, T_CHARS, 4, 3}, 0, 0, 0, 4, B_BYTECODE, 0},
    {2, {T_S, T_CHARS, 1, 0}, 0, 0, 1, 4, B_LEFT, 0},
    {2, {T_S, T_CHARS, 1, 0}, 0, BDJ_METHOD_IS_ABSTRACT, 0, 4, B_LEFT, 0},
    {2, {T_S, T_CHARS, 1, 0}, 0, 0, 0, 1, B_STACK, 0},
    {2, {T_PLAIN, 0, 0, 2}, 0, 0, 0, 4, B_LEFT, 0},
    {2, {T_TAIL, T_CHARS, 1, 0}, 0, 0, 0, 4, B_LEFT, 0},
    {2, {T_S, T_PLAIN, 1, 0}, 0, 0, 0, 4, B_LEFT, 0},
    {2, {T_S, T_TOP_8, 1, 0}, 0, 0, 0, 4, B_LEFT, 0},
  };
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t callee_code = code + 4 * 16;
  uint32_t rec = (callee_code + 4 * 4 + 7) & ~7u, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  uint32_t string_c = bdj_class_record(STRING_ID), chars_c = bdj_class_record(CHARS_ID), builder_c = bdj_class_record(BUILDER_ID);
  set_word(string_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_STRING);
  set_word(string_c + BDJ_CLASS_STRING_FIELDS, 16u | (24u << 16));
  set_word(builder_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(builder_c + BDJ_CLASS_STRING_FIELDS, 16u | (24u << 16));
  set_word(chars_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY);
  set_word(chars_c + BDJ_CLASS_ELEMENT_BYTES, 2);
  set_word(chars_c + BDJ_CLASS_COMPONENT, CHAR_ID);
  set_word(bdj_class_record(PLAIN_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(bdj_class_record(CHAR_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_PRIMITIVE);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CLASS, PLAIN_ID);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 6);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 6);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 14);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* b (a builder, value its own char[5]), s (a String, value chars "hello"), chars, value, a plain object, then a String at the top whose fields lie past it */
  uint32_t b = bdj_alloc(32), s = bdj_alloc(32), chars = bdj_alloc(32), value = bdj_alloc(32), plain = bdj_alloc(16), tail = bdj_alloc(16);
  set_word(b + BDJ_OBJECT_CLASS, BUILDER_ID);
  set_word(b + 16, value);
  set_word(s + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(s + 16, chars);
  set_word(chars + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(chars + BDJ_OBJECT_LENGTH, 5);
  set_word(value + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(value + BDJ_OBJECT_LENGTH, 5);
  const uint16_t hello[5] = {'h', 'e', 'l', 'l', 'o'};
  memcpy(block + chars + BDJ_OBJECT_HEADER_BYTES, hello, sizeof hello);
  set_word(plain + BDJ_OBJECT_CLASS, PLAIN_ID);
  set_word(tail + BDJ_OBJECT_CLASS, STRING_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the objects are not where the allocator puts them", top);
  /* T_REFS stands for the builder here */
  const uint32_t stand_in[9] = {plain, b, s, chars, tail, top - 8, b + 4, first - 64, 0};
  static uint8_t before[256];
  uint32_t span = top - b;
  if (span > sizeof before) fail("the objects take more than the check keeps", span);
  uint32_t counted[3][3];
  for (int k = 0; k < 3; k++)
    for (int a = 0; a < 3; a++) counted[k][a] = bdj_c_call_count(calls[k], (uint32_t)a);
  uint32_t want_counts[3][3] = {{0}};
  unsigned passed = 0;
  const unsigned nruns = sizeof runs / sizeof runs[0];
  for (unsigned r = 0; r < nruns; r++) {
    const b_run *run = &runs[r];
    uint32_t k = run->k;
#define RESOLVE(v) ((v) >= T_PLAIN && (v) <= T_BYTES ? stand_in[(v) - T_PLAIN] : (v))
    uint32_t nc = 0;
    for (uint32_t i = 0; i < nargs[k]; i++) {
      set_word(code + 4 * nc++, 0x15); /* iload i */
      set_word(code + 4 * nc++, i);
    }
    set_word(code + 4 * nc++, instance[k] ? BDJ_QUICK_INVOKESPECIAL : BDJ_QUICK_INVOKESTATIC);
    set_word(code + 4 * nc++, 2);
    set_word(code + 4 * nc++, 0);
    set_word(code + 4 * nc++, answers[k] ? 0xac : 0xb1);
    set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
    set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | (answers[k] ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(mc + BDJ_METHOD_SHAPE, 6 | (answers[k] << 16));
    /* the callee's own code: bipush 77; ireturn, or return */
    uint32_t cn = 0;
    if (answers[k]) {
      set_word(callee_code + 4 * cn++, 0x10);
      set_word(callee_code + 4 * cn++, 77);
      set_word(callee_code + 4 * cn++, 0xac);
    } else {
      set_word(callee_code + 4 * cn++, 0xb1);
    }
    set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC | (instance[k] ? 0 : BDJ_METHOD_IS_STATIC) |
                                            (answers[k] ? 0 : BDJ_METHOD_RETURNS_VOID) | run->flags);
    set_word(callee + BDJ_METHOD_CLASS, k == 1 ? BUILDER_ID : STRING_ID);
    set_word(callee + BDJ_METHOD_CODE, run->no_code ? 0 : callee_code);
    set_word(callee + BDJ_METHOD_CODE_LENGTH, cn);
    set_word(callee + BDJ_METHOD_MAX_LOCALS, nargs[k]);
    set_word(callee + BDJ_METHOD_ARG_SLOTS, nargs[k]);
    set_word(callee + BDJ_METHOD_FRAME_SLOTS, nargs[k] + 1);
    set_word(callee + BDJ_METHOD_SHAPE, nargs[k] | (answers[k] << 16));
    set_word(callee + BDJ_METHOD_C_CALL, calls[k]);
    set_word(b + 24, run->count);
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, run->frames);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 6);
    set_word(frames + BDJ_FRAME_END, 14);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    for (uint32_t i = 0; i < 6; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, i < 4 ? RESOLVE(run->local[i]) : 0);
      set_word(values + i * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + b, span);
    uint32_t top_before = word(BDJ_HEAP_TOP);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    uint32_t top_after = word(BDJ_HEAP_TOP);
    if (bdj_trace_max >= top_after) fail("a C call read or wrote at or past the top", r);
    int same = memcmp(before, block + b, span) == 0 && top_after == top_before;
    uint32_t depth = word(rec + BDJ_THREAD_DEPTH);
    int ok;
    switch (run->end) {
      case B_DONE:
        ok = exit == BDJ_EXIT_RETURNED && (!answers[k] || word(values) == RESOLVE(run->want));
        /* the one append it finishes copies "hello" into the builder's value and raises its count */
        if (k == 1) ok = ok && word(b + 24) == 5 && memcmp(block + value + BDJ_OBJECT_HEADER_BYTES, hello, sizeof hello) == 0;
        else ok = ok && same;
        want_counts[k][BDJ_C_DONE]++;
        break;
      case B_BYTECODE:
        ok = exit == BDJ_EXIT_RETURNED && same && (!answers[k] || word(values) == run->want);
        want_counts[k][BDJ_C_BYTECODE]++;
        break;
      case B_STACK:
        ok = exit == BDJ_EXIT_NEEDS_STACK && same && depth == 1;
        want_counts[k][BDJ_C_BYTECODE]++;
        break;
      default:
        ok = exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same && depth == 1;
        /* a forged argument is left by the call itself; a callee the loop may not enter, by the loop */
        want_counts[k][run->flags != 0 || run->no_code ? BDJ_C_BYTECODE : BDJ_C_LEAVE]++;
        break;
    }
    if (!ok) fail("a C call's run-the-bytecode answer was not taken as it must be", r);
    passed++;
    /* put back what the run changed: the builder's value */
    memset(block + value + BDJ_OBJECT_HEADER_BYTES, 0, 10);
#undef RESOLVE
  }
  for (int k = 0; k < 3; k++) {
    for (int a = 0; a < 3; a++) {
      if (bdj_c_call_count(calls[k], (uint32_t)a) - counted[k][a] != want_counts[k][a]) fail("the run-the-bytecode answers were not counted as given", (unsigned)(k * 3 + a));
    }
  }
  if (passed == nruns) {
    printf("native-check: HashMap.hash, append and String(char[], int, int) hand what their twins decline to the method's own bytecode, entered in the loop; left to TypeScript when the code is not written, rejected, synchronized, native or abstract; the frames area asked for; forged arguments still left, no access at or past the top; every answer counted\n");
  }
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * A C call that reads a parameter table (METHOD_C_PARAMS, c_params): new Rectangle(x, y, width, height) through a
 * caller laid out by hand, whose five locals are the receiver and the four ints. With a table of the call's number
 * naming the class and its four fields, an instance of the class or of a subclass is finished, the four ints in its
 * fields. Left to TypeScript with the block untouched: a receiver that is a byte[], of a class not assignable,
 * dead (a class id with no live record), misaligned or past the top; no table (0), a table whose word 0 is another call's number,
 * one too short, one that is no table object (another class, or no start bit), one past the top; a field offset in the
 * header, misaligned, or past the receiver's instance (a field in the instance's last word, or in a subclass's larger
 * instance, is finished). No access of any run is made at or past the top. The block is
 * left as it was.
 */
__attribute__((noinline)) static void check_param_c_calls(uint32_t first) {
  const uint32_t RECT_ID = 3, SUB_ID = 4, BYTES_ID = 5, OTHER_ID = 6, TABLE_ID = 7, CALLER_ID = 8, DEAD_ID = 9;
  const uint32_t W = BDJ_C_PARAMS_RECTANGLE_INIT_WORDS;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t displays = (code + 4 * 16 + 7) & ~7u, rec = displays + 32, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  /* displays: Rectangle [RECT], its subclass [RECT, SUB], another class [OTHER] */
  set_word(displays, RECT_ID);
  set_word(displays + 4, RECT_ID);
  set_word(displays + 8, SUB_ID);
  set_word(displays + 12, OTHER_ID);
  uint32_t rect_c = bdj_class_record(RECT_ID), sub_c = bdj_class_record(SUB_ID), other_c = bdj_class_record(OTHER_ID);
  set_word(rect_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(rect_c + BDJ_CLASS_DISPLAY, displays);
  set_word(rect_c + BDJ_CLASS_INSTANCE_BYTES, 48);
  set_word(sub_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(sub_c + BDJ_CLASS_SUPER, RECT_ID);
  set_word(sub_c + BDJ_CLASS_DEPTH, 1);
  set_word(sub_c + BDJ_CLASS_DISPLAY, displays + 4);
  set_word(sub_c + BDJ_CLASS_INSTANCE_BYTES, 56);
  set_word(other_c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(other_c + BDJ_CLASS_DISPLAY, displays + 12);
  set_word(other_c + BDJ_CLASS_INSTANCE_BYTES, 48);
  set_word(bdj_class_record(BYTES_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(BYTES_ID) + BDJ_CLASS_ELEMENT_BYTES, 1);
  set_word(bdj_class_record(TABLE_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(TABLE_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(bdj_class_record(CALLER_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  /* caller(r, x, y, w, h): iload 0 to 4, invokespecial the constructor (quick), return */
  const uint32_t caller_words[] = {0x15, 0, 0x15, 1, 0x15, 2, 0x15, 3, 0x15, 4, BDJ_QUICK_INVOKESPECIAL, 2, 0, 0xb1};
  const uint32_t nc = sizeof caller_words / 4;
  for (uint32_t i = 0; i < nc; i++) set_word(code + 4 * i, caller_words[i]);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | BDJ_METHOD_RETURNS_VOID);
  set_word(mc + BDJ_METHOD_CLASS, CALLER_ID);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 5);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(mc + BDJ_METHOD_SHAPE, 5);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 10);
  set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC | BDJ_METHOD_RETURNS_VOID);
  set_word(callee + BDJ_METHOD_CLASS, RECT_ID);
  set_word(callee + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(callee + BDJ_METHOD_SHAPE, 5);
  set_word(callee + BDJ_METHOD_C_CALL, BDJ_C_CALL_RECTANGLE_INIT);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* the tables (good, another call's, short, of another class, and one of good offsets but past the instance), then the objects */
  uint32_t t_good = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_other = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_short = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W);
  uint32_t t_class = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_off = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W);
  uint32_t r = bdj_alloc(48), sub = bdj_alloc(56), bytes = bdj_alloc(24), other = bdj_alloc(48), dead = bdj_alloc(48), tail = bdj_alloc(16);
  const uint32_t good_words[BDJ_C_PARAMS_RECTANGLE_INIT_WORDS] = {BDJ_C_CALL_RECTANGLE_INIT, 16, 24, 32, 40, RECT_ID};
  const uint32_t tables[5] = {t_good, t_other, t_short, t_class, t_off};
  for (uint32_t k = 0; k < 5; k++) {
    set_word(tables[k] + BDJ_OBJECT_CLASS, k == 3 ? RECT_ID : TABLE_ID);
    set_word(tables[k] + BDJ_OBJECT_LENGTH, k == 2 ? W - 1 : W);
    for (uint32_t i = 0; i < W; i++) set_word(tables[k] + BDJ_TABLE_PAYLOAD + 4 * i, good_words[i]);
  }
  set_word(t_other + BDJ_TABLE_PAYLOAD, BDJ_C_CALL_PNG_UPDATE_CRC);
  set_word(r + BDJ_OBJECT_CLASS, RECT_ID);
  set_word(sub + BDJ_OBJECT_CLASS, SUB_ID);
  set_word(bytes + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(bytes + BDJ_OBJECT_LENGTH, 8);
  set_word(other + BDJ_OBJECT_CLASS, OTHER_ID);
  set_word(dead + BDJ_OBJECT_CLASS, DEAD_ID);
  /* a Rectangle at the top whose fields would lie past it */
  set_word(tail + BDJ_OBJECT_CLASS, RECT_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the objects are not where the allocator puts them", top);
  /* each run: the receiver, the table (or a forged address), a word of the table forged for the run, whether it finishes */
  typedef struct { uint32_t recv, table, forge_at, forge_value, finish; } p_run;
  const uint32_t G = t_good + BDJ_TABLE_PAYLOAD;
  const p_run runs[] = {
    {r, G, 0, 0, 1},
    {sub, G, 0, 0, 1},
    {bytes, G, 0, 0, 0},
    {other, G, 0, 0, 0},
    {dead, G, 0, 0, 0},
    {tail, G, 0, 0, 0},
    {top, G, 0, 0, 0},
    {r + 4, G, 0, 0, 0},
    {r, 0, 0, 0, 0},
    {r, t_other + BDJ_TABLE_PAYLOAD, 0, 0, 0},
    {r, t_short + BDJ_TABLE_PAYLOAD, 0, 0, 0},
    {r, t_class + BDJ_TABLE_PAYLOAD, 0, 0, 0},
    /* the payload of no object: the good table's second word taken for a payload (no start bit there) */
    {r, G + 8, 0, 0, 0},
    {r, top - 8, 0, 0, 0},
    {r, top + 64, 0, 0, 0},
    {r, 8, 0, 0, 0},
    {r, t_off + BDJ_TABLE_PAYLOAD, t_off + BDJ_TABLE_PAYLOAD + 4 * BDJ_C_PARAMS_RECTANGLE_INIT_HEIGHT, 44, 1},
    {r, t_off + BDJ_TABLE_PAYLOAD, t_off + BDJ_TABLE_PAYLOAD + 4 * BDJ_C_PARAMS_RECTANGLE_INIT_X, 8, 0},
    {r, t_off + BDJ_TABLE_PAYLOAD, t_off + BDJ_TABLE_PAYLOAD + 4 * BDJ_C_PARAMS_RECTANGLE_INIT_Y, 26, 0},
    {r, t_off + BDJ_TABLE_PAYLOAD, t_off + BDJ_TABLE_PAYLOAD + 4 * BDJ_C_PARAMS_RECTANGLE_INIT_CLASS, OTHER_ID, 0},
    {sub, t_off + BDJ_TABLE_PAYLOAD, t_off + BDJ_TABLE_PAYLOAD + 4 * BDJ_C_PARAMS_RECTANGLE_INIT_HEIGHT, 48, 1},
    {r, t_off + BDJ_TABLE_PAYLOAD, t_off + BDJ_TABLE_PAYLOAD + 4 * BDJ_C_PARAMS_RECTANGLE_INIT_HEIGHT, 48, 0},
  };
  static uint8_t before[512];
  uint32_t span = top - t_good;
  if (span > sizeof before) fail("the objects take more than the check keeps", span);
  const uint32_t ints[4] = {0x80000000u, 0x7fffffffu, 0xfffffffeu, 5};
  unsigned passed = 0;
  const unsigned nruns = sizeof runs / sizeof runs[0];
  uint32_t done_was = bdj_c_call_count(BDJ_C_CALL_RECTANGLE_INIT, BDJ_C_DONE), left_was = bdj_c_call_count(BDJ_C_CALL_RECTANGLE_INIT, BDJ_C_LEAVE);
  unsigned want_done = 0;
  for (unsigned k = 0; k < nruns; k++) {
    const p_run *run = &runs[k];
    uint32_t forged_was = run->forge_at == 0 ? 0 : word(run->forge_at);
    if (run->forge_at != 0) set_word(run->forge_at, run->forge_value);
    set_word(callee + BDJ_METHOD_C_PARAMS, run->table);
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 5);
    set_word(frames + BDJ_FRAME_END, 10);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    set_word(values, run->recv);
    set_word(values + 4, 0);
    for (uint32_t i = 0; i < 4; i++) {
      set_word(values + (i + 1) * BDJ_SLOT_BYTES, ints[i]);
      set_word(values + (i + 1) * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + t_good, span);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    if (bdj_trace_max >= top) fail("the Rectangle call read or wrote at or past the top", k);
    int same = memcmp(before, block + t_good, span) == 0 && word(BDJ_HEAP_TOP) == top;
    if (run->finish) {
      want_done++;
      uint32_t hi = run->forge_at != 0 ? run->forge_value : 40;
      int ok = exit == BDJ_EXIT_RETURNED && word(run->recv + 16) == ints[0] && word(run->recv + 24) == ints[1] &&
               word(run->recv + 32) == ints[2] && word(run->recv + hi) == ints[3];
      if (!ok) fail("new Rectangle(x, y, width, height) was not finished in C", k);
      passed++;
    } else if (exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same) {
      passed++;
    } else {
      fail("a Rectangle call it must leave was not left to TypeScript as it was", k);
    }
    /* put back what the run changed: the fields, the forgery */
    for (uint32_t o = 16; o < 48; o += 4) set_word(r + o, 0);
    for (uint32_t o = 16; o < 56; o += 4) set_word(sub + o, 0);
    if (run->forge_at != 0) set_word(run->forge_at, forged_was);
  }
  if (bdj_c_call_count(BDJ_C_CALL_RECTANGLE_INIT, BDJ_C_DONE) - done_was != want_done ||
      bdj_c_call_count(BDJ_C_CALL_RECTANGLE_INIT, BDJ_C_LEAVE) - left_was != nruns - want_done) {
    fail("the Rectangle call's answers were not counted", 0);
  }
  if (passed == nruns) {
    printf("native-check: new Rectangle(x, y, width, height) finished in C through its parameter table, for the class and a subclass; forged receivers, tables (none, another call's, short, of another class, no object, past the top) and field offsets left to TypeScript, the block untouched, no access at or past the top\n");
  } else {
    fail("not every run of the parameter table call passed", passed);
  }
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * The drawSpanN(IIII) C call (C_CALL_DRAW_SPAN) through a caller laid out by hand, span(g, x, y, length, rgb), over a
 * graphics object of 3 rows of 6 pixels (or of a subclass), its clip, dirty area, composite and XOR colour of their
 * exact classes. Finished in C: the plain span (SRC), through a subclass, with the dirty area's monitor held by the
 * calling thread itself, with an XOR colour, into a back buffer shorter than the rows but holding the span, and spans
 * clipped to nothing (nothing changed, even over a float[] back buffer, which is not read). Left to TypeScript with the
 * block untouched: a receiver that is an int[], of another class, dead, misaligned or at the top; a back buffer that is
 * null, a float[], dead, past the top, the middle of an object, too short for the span or with a forged length; a clip
 * or dirty area null, of another class, dead or past the top; no
 * composite, another rule, an XOR colour of another class; the dirty area's monitor held by another thread, queued,
 * or an index whose entry is another object's; a width that makes the start negative; no table, another call's, a
 * short one, and field offsets in the header, misaligned or past the instance. No access of any run is made at or
 * past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_span_c_call(uint32_t first) {
  enum { G_ID = 3, SUBG_ID, AREA_ID, COMP_ID, COLOR_ID, RECT_ID, INTS_ID, FLOATS_ID, TABLE_ID, CALLER_ID, DEAD_ID };
  const uint32_t TOKEN = 7, OTHER = 9, W = BDJ_C_PARAMS_DRAW_SPAN_WORDS, GW = 6, GH = 3;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t displays = (code + 4 * 16 + 7) & ~7u, monitors = displays + 32, rec = monitors + 4 * BDJ_MONITOR_ENTRY_BYTES;
  uint32_t values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(BDJ_HEAP_MONITORS, monitors);
  set_word(BDJ_HEAP_MONITORS_CAPACITY, 4);
  /* displays: the graphics class [G], its subclass [G, SUBG] */
  set_word(displays, G_ID);
  set_word(displays + 4, G_ID);
  set_word(displays + 8, SUBG_ID);
  /* instances: graphics (width, backBuffer, dirty, composite, xorColor, actualClip at 16 to 56), Area (x0 to y1),
     AlphaComposite (rule, extraAlpha), Color (value), Rectangle (x to height) */
  const struct { uint32_t id, flags, bytes, display, super_id, depth; } kinds[] = {
    {G_ID, BDJ_CLASS_IS_LIVE, 64, displays, 0, 0},
    {SUBG_ID, BDJ_CLASS_IS_LIVE, 72, displays + 4, G_ID, 1},
    {AREA_ID, BDJ_CLASS_IS_LIVE, 48, 0, 0, 0},
    {COMP_ID, BDJ_CLASS_IS_LIVE, 32, 0, 0, 0},
    {COLOR_ID, BDJ_CLASS_IS_LIVE, 24, 0, 0, 0},
    {RECT_ID, BDJ_CLASS_IS_LIVE, 48, 0, 0, 0},
    {CALLER_ID, BDJ_CLASS_IS_LIVE, 16, 0, 0, 0},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t c = bdj_class_record(kinds[k].id);
    set_word(c + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(c + BDJ_CLASS_INSTANCE_BYTES, kinds[k].bytes);
    set_word(c + BDJ_CLASS_DISPLAY, kinds[k].display);
    set_word(c + BDJ_CLASS_SUPER, kinds[k].super_id);
    set_word(c + BDJ_CLASS_DEPTH, kinds[k].depth);
  }
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY);
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(bdj_class_record(FLOATS_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(FLOATS_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(bdj_class_record(TABLE_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(TABLE_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  /* span(g, x, y, length, rgb): iload 0 to 4, invokespecial drawSpanN (quick), return */
  const uint32_t caller_words[] = {0x15, 0, 0x15, 1, 0x15, 2, 0x15, 3, 0x15, 4, BDJ_QUICK_INVOKESPECIAL, 2, 0, 0xb1};
  const uint32_t nc = sizeof caller_words / 4;
  for (uint32_t i = 0; i < nc; i++) set_word(code + 4 * i, caller_words[i]);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | BDJ_METHOD_RETURNS_VOID);
  set_word(mc + BDJ_METHOD_CLASS, CALLER_ID);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 5);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(mc + BDJ_METHOD_SHAPE, 5);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 10);
  set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC | BDJ_METHOD_RETURNS_VOID);
  set_word(callee + BDJ_METHOD_CLASS, G_ID);
  set_word(callee + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(callee + BDJ_METHOD_SHAPE, 5);
  set_word(callee + BDJ_METHOD_C_CALL, BDJ_C_CALL_DRAW_SPAN);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_TOKEN, TOKEN);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* the tables (good, another call's, short), then the objects */
  uint32_t t_good = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_other = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_short = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W);
  uint32_t g = bdj_alloc(64), sub = bdj_alloc(72), area = bdj_alloc(48), comp = bdj_alloc(32), color = bdj_alloc(24), clip = bdj_alloc(48);
  uint32_t buf = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 4 * GW * GH), shortbuf = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 4 * (GW * GH - 2));
  uint32_t floats = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 4 * GW * GH), dead = bdj_alloc(64), tail = bdj_alloc(16);
  const uint32_t P = t_good + BDJ_TABLE_PAYLOAD;
  const uint32_t good_words[BDJ_C_PARAMS_DRAW_SPAN_WORDS] = {
    BDJ_C_CALL_DRAW_SPAN, G_ID, 16, 24, 32, 40, 48, 56, AREA_ID, 16, 24, 32, 40, COMP_ID, 16, 24, COLOR_ID, 16, RECT_ID, 16, 24, 32, 40,
  };
  const uint32_t tables[3] = {t_good, t_other, t_short};
  for (uint32_t k = 0; k < 3; k++) {
    set_word(tables[k] + BDJ_OBJECT_CLASS, TABLE_ID);
    set_word(tables[k] + BDJ_OBJECT_LENGTH, k == 2 ? W - 1 : W);
    for (uint32_t i = 0; i < W; i++) set_word(tables[k] + BDJ_TABLE_PAYLOAD + 4 * i, good_words[i]);
  }
  set_word(t_other + BDJ_TABLE_PAYLOAD, BDJ_C_CALL_RECTANGLE_INIT);
  /* the graphics object and its subclass's: SRC at extra alpha 1, clipped to 6 x 3, an empty dirty area */
  const uint32_t gs[2] = {g, sub};
  for (unsigned k = 0; k < 2; k++) {
    set_word(gs[k] + BDJ_OBJECT_CLASS, k == 0 ? G_ID : SUBG_ID);
    set_word(gs[k] + 16, GW);
    set_word(gs[k] + 24, buf);
    set_word(gs[k] + 32, area);
    set_word(gs[k] + 40, comp);
    set_word(gs[k] + 48, 0);
    set_word(gs[k] + 56, clip);
  }
  set_word(area + BDJ_OBJECT_CLASS, AREA_ID);
  set_word(area + 16, 0x7fffffff);
  set_word(area + 24, 0x7fffffff);
  set_word(area + 32, 0xffffffffu);
  set_word(area + 40, 0xffffffffu);
  set_word(comp + BDJ_OBJECT_CLASS, COMP_ID);
  set_word(comp + 16, 2);
  set_word(comp + 24, 0x3f800000u);
  set_word(color + BDJ_OBJECT_CLASS, COLOR_ID);
  set_word(color + 16, 0x00ff00ffu);
  set_word(clip + BDJ_OBJECT_CLASS, RECT_ID);
  set_word(clip + 32, GW);
  set_word(clip + 40, GH);
  set_word(buf + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(buf + BDJ_OBJECT_LENGTH, GW * GH);
  set_word(shortbuf + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(shortbuf + BDJ_OBJECT_LENGTH, GW * GH - 2);
  set_word(floats + BDJ_OBJECT_CLASS, FLOATS_ID);
  set_word(floats + BDJ_OBJECT_LENGTH, GW * GH);
  set_word(dead + BDJ_OBJECT_CLASS, DEAD_ID);
  /* a graphics object at the top whose fields would lie past it */
  set_word(tail + BDJ_OBJECT_CLASS, G_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the span objects are not where the allocator puts them", top);
  /* the monitor table: entry 1 is the dirty area's (filled per run), entry 2 another object's */
  set_word(monitors + 2 * BDJ_MONITOR_ENTRY_BYTES + BDJ_MONITOR_OBJECT, color);
  /* each run: the receiver, the table, up to three words forged for it (address, value), the x and the length, and
     whether it finishes (1), finishes with nothing drawn (2) or is left (0) */
  typedef struct { uint32_t recv, table, at[3], value[3]; int32_t x, len; int finish; } s_run;
  const uint32_t ME = monitors + BDJ_MONITOR_ENTRY_BYTES;
  /* in static storage: the frame stays under the module's limit */
  static s_run runs[64];
  unsigned nruns = 0;
  runs[nruns++] = (s_run){g, P, {0}, {0}, 1, 3, 1};
  runs[nruns++] = (s_run){sub, P, {0}, {0}, 1, 3, 1};
  /* the dirty area's monitor: this thread's, not queued */
  runs[nruns++] = (s_run){g, P, {area + BDJ_OBJECT_MONITOR, ME + BDJ_MONITOR_OWNER, ME + BDJ_MONITOR_OBJECT}, {1, TOKEN, area}, 1, 3, 1};
  /* clipped to nothing, and nothing past the clip read: the back buffer forged to a float[] */
  runs[nruns++] = (s_run){g, P, {g + 24}, {floats}, 7, 3, 2};
  runs[nruns++] = (s_run){g, P, {0}, {0}, 1, -2, 2};
  /* receivers */
  runs[nruns++] = (s_run){buf, P, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){color, P, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){dead, P, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g + 4, P, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){tail, P, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){top, P, {0}, {0}, 1, 3, 0};
  /* the back buffer */
  runs[nruns++] = (s_run){g, P, {g + 24}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 24}, {floats}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 24}, {dead}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 24}, {top}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 24}, {buf + 4}, 1, 3, 0};
  /* a short back buffer: the span inside it finished, one past its end (a width of 12 rows it further) left */
  runs[nruns++] = (s_run){g, P, {g + 24}, {shortbuf}, 1, 3, 1};
  runs[nruns++] = (s_run){g, P, {g + 24, g + 16}, {shortbuf, 12}, 1, 4, 0};
  runs[nruns++] = (s_run){g, P, {buf + BDJ_OBJECT_LENGTH}, {0xffffffffu}, 1, 3, 0};
  /* the clip and the dirty area */
  runs[nruns++] = (s_run){g, P, {g + 56}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 56}, {area}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 56}, {top}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 32}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 32}, {clip}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 32}, {dead}, 1, 3, 0};
  /* the colour */
  runs[nruns++] = (s_run){g, P, {g + 40}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 40}, {color}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {comp + 16}, {9}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 48}, {clip}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {g + 48}, {color}, 1, 3, 1};
  /* the monitor: another thread's, queued, an entry of another object, an index past the table */
  runs[nruns++] = (s_run){g, P, {area + BDJ_OBJECT_MONITOR, ME + BDJ_MONITOR_OWNER, ME + BDJ_MONITOR_OBJECT}, {1, OTHER, area}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {area + BDJ_OBJECT_MONITOR, ME + BDJ_MONITOR_FLAGS, ME + BDJ_MONITOR_OBJECT}, {1, BDJ_MONITOR_QUEUED, area}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {area + BDJ_OBJECT_MONITOR}, {2}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {area + BDJ_OBJECT_MONITOR}, {9}, 1, 3, 0};
  /* a width making the start negative */
  runs[nruns++] = (s_run){g, P, {g + 16}, {0x80000000u}, 1, 3, 0};
  /* the tables */
  runs[nruns++] = (s_run){g, 0, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, t_other + BDJ_TABLE_PAYLOAD, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, t_short + BDJ_TABLE_PAYLOAD, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P + 8, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, top + 64, {0}, {0}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_WIDTH}, {8}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_BACK_BUFFER}, {26}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_ACTUAL_CLIP}, {64}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_AREA_Y1}, {48}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_EXTRA_ALPHA}, {32}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_RECT_HEIGHT}, {48}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_GRAPHICS}, {AREA_ID}, 1, 3, 0};
  runs[nruns++] = (s_run){g, P, {P + 4 * BDJ_C_PARAMS_DRAW_SPAN_RECTANGLE}, {AREA_ID}, 1, 3, 0};
  static uint8_t pristine[2048], before[2048];
  uint32_t span = top - t_good;
  if (span > sizeof pristine) fail("the span objects take more than the check keeps", span);
  memcpy(pristine, block + t_good, span);
  uint8_t monitors_was[4 * BDJ_MONITOR_ENTRY_BYTES];
  memcpy(monitors_was, block + monitors, sizeof monitors_was);
  const uint32_t rgb = 0x11223344u;
  unsigned passed = 0, want_done = 0;
  if (nruns > sizeof runs / sizeof runs[0]) fail("the span runs overflow their array", nruns);
  uint32_t done_was = bdj_c_call_count(BDJ_C_CALL_DRAW_SPAN, BDJ_C_DONE), left_was = bdj_c_call_count(BDJ_C_CALL_DRAW_SPAN, BDJ_C_LEAVE);
  for (unsigned k = 0; k < nruns; k++) {
    const s_run *run = &runs[k];
    memcpy(block + t_good, pristine, span);
    memcpy(block + monitors, monitors_was, sizeof monitors_was);
    for (unsigned i = 0; i < 3; i++) if (run->at[i] != 0) set_word(run->at[i], run->value[i]);
    set_word(callee + BDJ_METHOD_C_PARAMS, run->table);
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 5);
    set_word(frames + BDJ_FRAME_END, 10);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    const uint32_t a[5] = {run->recv, (uint32_t)run->x, 1, (uint32_t)run->len, rgb};
    for (uint32_t i = 0; i < 5; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, a[i]);
      set_word(values + i * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + t_good, span);
    uint8_t mon_before[sizeof monitors_was];
    memcpy(mon_before, block + monitors, sizeof mon_before);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    if (bdj_trace_max >= top) fail("the span call read or wrote at or past the top", k);
    int same = memcmp(before, block + t_good, span) == 0 && memcmp(mon_before, block + monitors, sizeof mon_before) == 0 && word(BDJ_HEAP_TOP) == top;
    if (run->finish == 1) {
      want_done++;
      /* row 1, columns 1 to 3 set to the colour (SRC at alpha 1, or xored with the XOR colour); the dirty area (1, 1)-(3, 1) */
      uint32_t b = word(run->recv + 24), v = word(run->recv + 48) != 0 ? 0x00ff00ffu ^ rgb : rgb;
      int ok = exit == BDJ_EXIT_RETURNED && word(area + 16) == 1 && word(area + 24) == 1 && word(area + 32) == 3 && word(area + 40) == 1;
      for (uint32_t i = 0; i < word(b + BDJ_OBJECT_LENGTH); i++) {
        uint32_t want = i >= GW + 1 && i < GW + 4 ? v : 0;
        if (word(b + BDJ_OBJECT_HEADER_BYTES + 4 * i) != want) ok = 0;
      }
      if (!ok) fail("drawSpanN was not finished in C", k);
      passed++;
    } else if (run->finish == 2) {
      want_done++;
      if (exit != BDJ_EXIT_RETURNED || !same) fail("drawSpanN clipped to nothing changed the block or was not finished", k);
      passed++;
    } else if (exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same) {
      passed++;
    } else {
      fail("a drawSpanN call it must leave was not left to TypeScript as it was", k);
    }
  }
  if (bdj_c_call_count(BDJ_C_CALL_DRAW_SPAN, BDJ_C_DONE) - done_was != want_done ||
      bdj_c_call_count(BDJ_C_CALL_DRAW_SPAN, BDJ_C_LEAVE) - left_was != nruns - want_done) {
    fail("the span call's answers were not counted", 0);
  }
  if (passed == nruns) {
    printf("native-check: drawSpanN(x, y, length, rgb) finished in C through its parameter table (a graphics object and a subclass's, the dirty area's monitor the caller's own, an XOR colour, spans clipped to nothing); %u forged receivers, fields, monitors and tables left to TypeScript, the block untouched, no access at or past the top\n", nruns - want_done);
  } else {
    fail("not every run of the span call passed", passed);
  }
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * The drawImageN C call (C_CALL_DRAW_IMAGE) through a caller laid out by hand, image(g, img, dx, 1, dw, -1, 0, 0, -1,
 * -1, 0, 0, bg, 0), over a graphics object of 3 rows of 6 pixels (or of a subclass) at origin (0, 0), its clip, dirty
 * area, composite and XOR colour of their exact classes, and a complete BDImageConsumer (or a BDImage) of 2 × 2 pixels
 * 1 to 4. Finished in C: the image drawn at (1, 1) through either graphics class, from either image class, with the
 * dirty area's monitor the caller's own, with an XOR colour; true with nothing drawn for an image the clip does not
 * meet (the back buffer and the dirty area forged to a float[] and null, which are not read); false for a zero width
 * (the image forged dead, which is not read). Left to TypeScript with the block untouched: a receiver that is an int[],
 * of another class, dead, misaligned or at the top; an image null, an int[], of another class, dead, misaligned, past
 * the top or still loading; a background colour; a scaled size; image pixels null, a float[], dead, past the top or
 * too few, or an image width that cuts its rows; a back buffer null, a float[], dead, past the top or too short; a
 * clip or dirty area null, of another class, dead or past the top; no composite, CLEAR, another rule, an XOR colour of
 * another class; the dirty area's monitor held by another thread, queued, or an index whose entry is another object's;
 * the clipped image starting at a negative column; a width that makes a row's start negative; no table, another
 * call's, a short one, field offsets in the header, misaligned or past the instance, and forged class ids. No access
 * of any run is made at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_image_c_call(uint32_t first) {
  enum { G_ID = 3, SUBG_ID, AREA_ID, COMP_ID, COLOR_ID, RECT_ID, IMAGE_ID, CONSUMER_ID, INTS_ID, FLOATS_ID, TABLE_ID, CALLER_ID, DEAD_ID };
  const uint32_t TOKEN = 7, OTHER = 9, W = BDJ_C_PARAMS_DRAW_IMAGE_WORDS, GW = 6, GH = 3, NA = 14;
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t displays = (code + 4 * 40 + 7) & ~7u, monitors = displays + 32, rec = monitors + 4 * BDJ_MONITOR_ENTRY_BYTES;
  uint32_t values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(BDJ_HEAP_MONITORS, monitors);
  set_word(BDJ_HEAP_MONITORS_CAPACITY, 4);
  /* displays: the graphics class [G], its subclass [G, SUBG] */
  set_word(displays, G_ID);
  set_word(displays + 4, G_ID);
  set_word(displays + 8, SUBG_ID);
  /* instances: graphics (width, backBuffer, dirty, composite, xorColor, actualClip, originX, originY at 16 to 72), Area
     (x0 to y1), AlphaComposite (rule, extraAlpha), Color (value), Rectangle (x to height), BDImage (width, height,
     backBuffer at 16 to 32), BDImageConsumer (those, and status at 40) */
  const struct { uint32_t id, bytes, display, super_id, depth; } kinds[] = {
    {G_ID, 80, displays, 0, 0},
    {SUBG_ID, 88, displays + 4, G_ID, 1},
    {AREA_ID, 48, 0, 0, 0},
    {COMP_ID, 32, 0, 0, 0},
    {COLOR_ID, 24, 0, 0, 0},
    {RECT_ID, 48, 0, 0, 0},
    {IMAGE_ID, 40, 0, 0, 0},
    {CONSUMER_ID, 48, 0, 0, 0},
    {CALLER_ID, 16, 0, 0, 0},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t c = bdj_class_record(kinds[k].id);
    set_word(c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
    set_word(c + BDJ_CLASS_INSTANCE_BYTES, kinds[k].bytes);
    set_word(c + BDJ_CLASS_DISPLAY, kinds[k].display);
    set_word(c + BDJ_CLASS_SUPER, kinds[k].super_id);
    set_word(c + BDJ_CLASS_DEPTH, kinds[k].depth);
  }
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY);
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(bdj_class_record(FLOATS_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(FLOATS_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(bdj_class_record(TABLE_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(TABLE_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  /* image(the 14 arguments): iload 0 to 13, invokespecial drawImageN (quick), ireturn */
  uint32_t nc = 0;
  for (uint32_t i = 0; i < NA; i++) {
    set_word(code + 4 * nc++, 0x15);
    set_word(code + 4 * nc++, i);
  }
  set_word(code + 4 * nc++, BDJ_QUICK_INVOKESPECIAL);
  set_word(code + 4 * nc++, 2);
  set_word(code + 4 * nc++, 0);
  set_word(code + 4 * nc++, 0xac);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(mc + BDJ_METHOD_CLASS, CALLER_ID);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, NA);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, NA);
  set_word(mc + BDJ_METHOD_SHAPE, (1u << 16) | NA);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 2 * NA);
  set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC);
  set_word(callee + BDJ_METHOD_CLASS, G_ID);
  set_word(callee + BDJ_METHOD_ARG_SLOTS, NA);
  set_word(callee + BDJ_METHOD_SHAPE, (1u << 16) | NA);
  set_word(callee + BDJ_METHOD_C_CALL, BDJ_C_CALL_DRAW_IMAGE);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_TOKEN, TOKEN);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* the tables (good, another call's, short), then the objects */
  uint32_t t_good = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_other = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), t_short = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W);
  uint32_t g = bdj_alloc(80), sub = bdj_alloc(88), area = bdj_alloc(48), comp = bdj_alloc(32), color = bdj_alloc(24), clip = bdj_alloc(48);
  uint32_t img = bdj_alloc(48), plain = bdj_alloc(40), src = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 16), shortsrc = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 12);
  uint32_t buf = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 4 * GW * GH), shortbuf = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 4 * (GW * GH - 2));
  uint32_t floats = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 4 * GW * GH), dead = bdj_alloc(64), tail = bdj_alloc(16);
  const uint32_t P = t_good + BDJ_TABLE_PAYLOAD;
  const uint32_t good_words[BDJ_C_PARAMS_DRAW_IMAGE_WORDS] = {
    BDJ_C_CALL_DRAW_IMAGE, G_ID, 16, 24, 32, 40, 48, 56, 64, 72, AREA_ID, 16, 24, 32, 40, COMP_ID, 16, 24, COLOR_ID, 16, RECT_ID, 16, 24, 32, 40,
    IMAGE_ID, 16, 24, 32, CONSUMER_ID, 40,
  };
  const uint32_t tables[3] = {t_good, t_other, t_short};
  for (uint32_t k = 0; k < 3; k++) {
    set_word(tables[k] + BDJ_OBJECT_CLASS, TABLE_ID);
    set_word(tables[k] + BDJ_OBJECT_LENGTH, k == 2 ? W - 1 : W);
    for (uint32_t i = 0; i < W; i++) set_word(tables[k] + BDJ_TABLE_PAYLOAD + 4 * i, good_words[i]);
  }
  set_word(t_other + BDJ_TABLE_PAYLOAD, BDJ_C_CALL_DRAW_SPAN);
  /* the graphics object and its subclass's: SRC at extra alpha 1, clipped to 6 x 3, an empty dirty area, origin (0, 0) */
  const uint32_t gs[2] = {g, sub};
  for (unsigned k = 0; k < 2; k++) {
    set_word(gs[k] + BDJ_OBJECT_CLASS, k == 0 ? G_ID : SUBG_ID);
    set_word(gs[k] + 16, GW);
    set_word(gs[k] + 24, buf);
    set_word(gs[k] + 32, area);
    set_word(gs[k] + 40, comp);
    set_word(gs[k] + 56, clip);
  }
  set_word(area + BDJ_OBJECT_CLASS, AREA_ID);
  set_word(area + 16, 0x7fffffff);
  set_word(area + 24, 0x7fffffff);
  set_word(area + 32, 0xffffffffu);
  set_word(area + 40, 0xffffffffu);
  set_word(comp + BDJ_OBJECT_CLASS, COMP_ID);
  set_word(comp + 16, 2);
  set_word(comp + 24, 0x3f800000u);
  set_word(color + BDJ_OBJECT_CLASS, COLOR_ID);
  set_word(color + 16, 0x00ff00ffu);
  set_word(clip + BDJ_OBJECT_CLASS, RECT_ID);
  set_word(clip + 32, GW);
  set_word(clip + 40, GH);
  /* the images: 2 x 2 over the pixels 1 to 4, the consumer complete (ALLBITS) */
  const uint32_t images[2] = {img, plain};
  for (unsigned k = 0; k < 2; k++) {
    set_word(images[k] + BDJ_OBJECT_CLASS, k == 0 ? CONSUMER_ID : IMAGE_ID);
    set_word(images[k] + 16, 2);
    set_word(images[k] + 24, 2);
    set_word(images[k] + 32, src);
  }
  set_word(img + 40, 32 | 3);
  set_word(src + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(src + BDJ_OBJECT_LENGTH, 4);
  set_word(shortsrc + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(shortsrc + BDJ_OBJECT_LENGTH, 3);
  for (uint32_t i = 0; i < 4; i++) set_word(src + BDJ_OBJECT_HEADER_BYTES + 4 * i, i + 1);
  for (uint32_t i = 0; i < 3; i++) set_word(shortsrc + BDJ_OBJECT_HEADER_BYTES + 4 * i, i + 1);
  set_word(buf + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(buf + BDJ_OBJECT_LENGTH, GW * GH);
  set_word(shortbuf + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(shortbuf + BDJ_OBJECT_LENGTH, GW * GH - 2);
  set_word(floats + BDJ_OBJECT_CLASS, FLOATS_ID);
  set_word(floats + BDJ_OBJECT_LENGTH, GW * GH);
  set_word(dead + BDJ_OBJECT_CLASS, DEAD_ID);
  /* a graphics object at the top whose fields would lie past it */
  set_word(tail + BDJ_OBJECT_CLASS, G_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the image objects are not where the allocator puts them", top);
  /* the monitor table: entry 1 is the dirty area's (filled per run), entry 2 another object's */
  set_word(monitors + 2 * BDJ_MONITOR_ENTRY_BYTES + BDJ_MONITOR_OBJECT, color);
  /* each run: the receiver, the image, the table, up to three words forged for it (address, value), dx, dw and bg,
     and whether it draws (1), answers true with nothing drawn (2), answers false (3) or is left (0) */
  typedef struct { uint32_t recv, image, table, at[3], value[3]; int32_t dx, dw; uint32_t bg; int finish; } i_run;
  const uint32_t ME = monitors + BDJ_MONITOR_ENTRY_BYTES;
  /* in static storage: the frame stays under the module's limit */
  static i_run runs[80];
  unsigned nruns = 0;
  runs[nruns++] = (i_run){g, img, P, {0}, {0}, 1, -1, 0, 1};
  runs[nruns++] = (i_run){sub, img, P, {0}, {0}, 1, -1, 0, 1};
  runs[nruns++] = (i_run){g, plain, P, {0}, {0}, 1, -1, 0, 1};
  runs[nruns++] = (i_run){g, img, P, {0}, {0}, 1, 2, 0, 1};
  /* the dirty area's monitor: this thread's, not queued */
  runs[nruns++] = (i_run){g, img, P, {area + BDJ_OBJECT_MONITOR, ME + BDJ_MONITOR_OWNER, ME + BDJ_MONITOR_OBJECT}, {1, TOKEN, area}, 1, -1, 0, 1};
  runs[nruns++] = (i_run){g, img, P, {g + 48}, {color}, 1, -1, 0, 1};
  /* the clip not met: nothing past the clip read (the back buffer a float[], no dirty area) */
  runs[nruns++] = (i_run){g, img, P, {g + 24, g + 32}, {floats, 0}, 7, -1, 0, 2};
  /* a zero width: the image not read (dead), a background colour ignored */
  runs[nruns++] = (i_run){g, dead, P, {0}, {0}, 1, 0, color, 3};
  /* receivers */
  runs[nruns++] = (i_run){buf, img, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){color, img, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){dead, img, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g + 4, img, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){tail, img, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){top, img, P, {0}, {0}, 1, -1, 0, 0};
  /* the image, the background and the size */
  runs[nruns++] = (i_run){g, 0, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, src, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, color, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, dead, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img + 4, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, top, P, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {img + 40}, {2}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {0}, {0}, 1, -1, color, 0};
  runs[nruns++] = (i_run){g, img, P, {0}, {0}, 1, 3, 0, 0};
  /* the image's pixels, and a width that cuts its rows */
  runs[nruns++] = (i_run){g, img, P, {img + 32}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {img + 32}, {floats}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {img + 32}, {dead}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {img + 32}, {top}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {img + 32}, {shortsrc}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {img + 16}, {3}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {src + BDJ_OBJECT_LENGTH}, {0xffffffffu}, 1, -1, 0, 0};
  /* the back buffer */
  runs[nruns++] = (i_run){g, img, P, {g + 24}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 24}, {floats}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 24}, {dead}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 24}, {top}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 24}, {shortbuf}, 4, -1, 0, 0};
  /* the clip and the dirty area */
  runs[nruns++] = (i_run){g, img, P, {g + 56}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 56}, {area}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 56}, {top}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 32}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 32}, {clip}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 32}, {dead}, 1, -1, 0, 0};
  /* the operation */
  runs[nruns++] = (i_run){g, img, P, {g + 40}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 40}, {color}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {comp + 16}, {1}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {comp + 16}, {9}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 48}, {clip}, 1, -1, 0, 0};
  /* the monitor: another thread's, queued, an entry of another object, an index past the table */
  runs[nruns++] = (i_run){g, img, P, {area + BDJ_OBJECT_MONITOR, ME + BDJ_MONITOR_OWNER, ME + BDJ_MONITOR_OBJECT}, {1, OTHER, area}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {area + BDJ_OBJECT_MONITOR, ME + BDJ_MONITOR_FLAGS, ME + BDJ_MONITOR_OBJECT}, {1, BDJ_MONITOR_QUEUED, area}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {area + BDJ_OBJECT_MONITOR}, {2}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {area + BDJ_OBJECT_MONITOR}, {9}, 1, -1, 0, 0};
  /* the clipped image starting at a negative column; a width making a row's start negative */
  runs[nruns++] = (i_run){g, img, P, {clip + 16}, {0xfffffffbu}, -1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {g + 16}, {0x80000000u}, 1, -1, 0, 0};
  /* the tables */
  runs[nruns++] = (i_run){g, img, 0, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, t_other + BDJ_TABLE_PAYLOAD, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, t_short + BDJ_TABLE_PAYLOAD, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P + 8, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, top + 64, {0}, {0}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_WIDTH}, {8}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_BACK_BUFFER}, {26}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_ORIGIN_Y}, {80}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_AREA_Y1}, {48}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_EXTRA_ALPHA}, {32}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_RECT_HEIGHT}, {48}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_IMAGE_BACK_BUFFER}, {48}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_CONSUMER_STATUS}, {12}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_GRAPHICS}, {AREA_ID}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_CONSUMER}, {AREA_ID}, 1, -1, 0, 0};
  runs[nruns++] = (i_run){g, img, P, {P + 4 * BDJ_C_PARAMS_DRAW_IMAGE_RECTANGLE}, {AREA_ID}, 1, -1, 0, 0};
  static uint8_t pristine[4096], before[4096];
  uint32_t span = top - t_good;
  if (span > sizeof pristine) fail("the image objects take more than the check keeps", span);
  memcpy(pristine, block + t_good, span);
  uint8_t monitors_was[4 * BDJ_MONITOR_ENTRY_BYTES];
  memcpy(monitors_was, block + monitors, sizeof monitors_was);
  unsigned passed = 0, want_done = 0;
  if (nruns > sizeof runs / sizeof runs[0]) fail("the image runs overflow their array", nruns);
  uint32_t done_was = bdj_c_call_count(BDJ_C_CALL_DRAW_IMAGE, BDJ_C_DONE), left_was = bdj_c_call_count(BDJ_C_CALL_DRAW_IMAGE, BDJ_C_LEAVE);
  for (unsigned k = 0; k < nruns; k++) {
    const i_run *run = &runs[k];
    memcpy(block + t_good, pristine, span);
    memcpy(block + monitors, monitors_was, sizeof monitors_was);
    for (unsigned i = 0; i < 3; i++) if (run->at[i] != 0) set_word(run->at[i], run->value[i]);
    set_word(callee + BDJ_METHOD_C_PARAMS, run->table);
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, NA);
    set_word(frames + BDJ_FRAME_END, 2 * NA);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    const uint32_t a[14] = {run->recv, run->image, (uint32_t)run->dx, 1, (uint32_t)run->dw, 0xffffffffu, 0, 0, 0xffffffffu, 0xffffffffu, 0, 0, run->bg, 0};
    for (uint32_t i = 0; i < NA; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, a[i]);
      set_word(values + i * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + t_good, span);
    uint8_t mon_before[sizeof monitors_was];
    memcpy(mon_before, block + monitors, sizeof mon_before);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    if (bdj_trace_max >= top) fail("the image call read or wrote at or past the top", k);
    int same = memcmp(before, block + t_good, span) == 0 && memcmp(mon_before, block + monitors, sizeof mon_before) == 0 && word(BDJ_HEAP_TOP) == top;
    uint32_t result = word(values);
    if (run->finish == 1) {
      want_done++;
      /* rows 1 and 2, columns 1 and 2 set to the pixels 1 to 4 (SRC at alpha 1, or xored with the XOR colour); the
         dirty area (1, 1)-(2, 2) */
      uint32_t b = word(run->recv + 24), v = word(run->recv + 48) != 0 ? 0x00ff00ffu : 0;
      int ok = exit == BDJ_EXIT_RETURNED && result == 1 && word(area + 16) == 1 && word(area + 24) == 1 && word(area + 32) == 2 && word(area + 40) == 2;
      for (uint32_t i = 0; i < GW * GH; i++) {
        uint32_t want = i == GW + 1 ? 1 : i == GW + 2 ? 2 : i == 2 * GW + 1 ? 3 : i == 2 * GW + 2 ? 4 : 0;
        if (word(b + BDJ_OBJECT_HEADER_BYTES + 4 * i) != (want == 0 ? 0 : want ^ v)) ok = 0;
      }
      if (!ok) fail("drawImageN was not finished in C", k);
      passed++;
    } else if (run->finish == 2 || run->finish == 3) {
      want_done++;
      /* the result goes where the arguments began, in the caller's values: everything else as it was */
      if (exit != BDJ_EXIT_RETURNED || !same || result != (run->finish == 2 ? 1u : 0u)) fail("drawImageN drawing nothing changed the block or was not finished", k);
      passed++;
    } else if (exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same) {
      passed++;
    } else {
      fail("a drawImageN call it must leave was not left to TypeScript as it was", k);
    }
  }
  if (bdj_c_call_count(BDJ_C_CALL_DRAW_IMAGE, BDJ_C_DONE) - done_was != want_done ||
      bdj_c_call_count(BDJ_C_CALL_DRAW_IMAGE, BDJ_C_LEAVE) - left_was != nruns - want_done) {
    fail("the image call's answers were not counted", 0);
  }
  if (passed == nruns) {
    printf("native-check: drawImageN finished in C through its parameter table (both graphics and both image classes, the dirty area's monitor the caller's own, an XOR colour, an image the clip does not meet, a zero size); %u forged receivers, images, fields, monitors and tables left to TypeScript, the block untouched, no access at or past the top\n", nruns - want_done);
  } else {
    fail("not every run of the image call passed", passed);
  }
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * A native's marker frame pushed by the loop and popped by bdj_native_done, over a caller laid out by hand: caller(a,
 * b) calls native n(a, b) (static, (II)I), its arguments in slots 2 and 3 above its locals, and returns what it
 * answers. The loop pushes the marker (the words threads-native.ts pushNativeMarker writes) and exits EXIT_CALL;
 * bdj_native_done writes the value and the caller returns it. No marker is pushed for a synchronized native, one with an intrinsic, or when the frames area is full;
 * and bdj_native_done changes nothing for a depth below 2 or past the frames area or the limit, slots over 2, a top
 * frame that is no marker, or a caller whose frame has no room for the value or passes the values area. No access of
 * any run is made at or past the top. Where no marker is pushed, the caller's record holds the instruction after the
 * call as its next pc. The block is left as it was.
 */
static void check_native_marker(uint32_t first) {
  const uint32_t caller_words[] = {
    0x1a, 0x1b, BDJ_QUICK_INVOKESTATIC, 2, 0, /* 0 iload_0 iload_1 invokestatic n */
    0xac,                                      /* 5 ireturn */
  };
  const uint32_t nc = sizeof caller_words / 4;
  uint32_t methods = first, method_chunk = first + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t rec = (code + 4 * nc + 7) & ~7u, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < nc; i++) set_word(code + 4 * i, caller_words[i]);
  uint32_t mc = bdj_method_record(1), mn = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 2);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(mc + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 4);
  set_word(mn + BDJ_METHOD_ARG_SLOTS, 2);
  set_word(mn + BDJ_METHOD_SHAPE, 2 | (1u << 16));
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  const uint32_t native = BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | BDJ_METHOD_IS_NATIVE;
  /* the thread at the caller's first instruction with arguments 40 and 2, and the native's flags and the frames area */
  #define ENTER(flags, capacity)                                   \
    do {                                                           \
      set_word(mn + BDJ_METHOD_FLAGS, (flags));                    \
      set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, (capacity));      \
      set_word(rec + BDJ_THREAD_DEPTH, 1);                         \
      memset(block + frames, 0xee, 2 * BDJ_FRAME_RECORD_BYTES);    \
      set_word(frames + BDJ_FRAME_METHOD, 1);                      \
      set_word(frames + BDJ_FRAME_BASE, 0);                        \
      set_word(frames + BDJ_FRAME_PC, 0);                          \
      set_word(frames + BDJ_FRAME_SP, 2);                          \
      set_word(frames + BDJ_FRAME_END, 4);                         \
      set_word(frames + BDJ_FRAME_FLAGS, 0);                       \
      bdj_slot_set_int(rec, 0, 40);                                \
      bdj_slot_set_int(rec, 1, 2);                                 \
    } while (0)
  bdj_trace_max = 0;
  ENTER(native, 4);
  int32_t exit = bdj_run(rec, 1000);
  uint32_t marker = frames + BDJ_FRAME_RECORD_BYTES;
  const uint32_t want_marker[9] = {2, 4, 4, 0, 0, 4, BDJ_FRAME_MARKER, 1, 0};
  const uint32_t offsets[9] = {BDJ_FRAME_METHOD, BDJ_FRAME_BASE, BDJ_FRAME_SP, BDJ_FRAME_PC, BDJ_FRAME_NEXT_PC, BDJ_FRAME_END, BDJ_FRAME_FLAGS, BDJ_FRAME_RESULT_SLOTS, BDJ_FRAME_LOCK};
  int marked = exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_A) == 2 && word(rec + BDJ_THREAD_EXIT_B) == 2 && bdj_thread_depth(rec) == 2 &&
               word(frames + BDJ_FRAME_PC) == 2 && word(frames + BDJ_FRAME_NEXT_PC) == 5 && word(frames + BDJ_FRAME_SP) == 2 &&
               bdj_thread_pc(rec) == 0 && bdj_thread_sp(rec) == 4 && bdj_thread_base(rec) == 4 && (int32_t)word(rec + BDJ_THREAD_BUDGET) == 997;
  for (int i = 0; i < 9; i++) marked = marked && word(marker + offsets[i]) == want_marker[i];
  if (!marked) fail("the loop did not push the native's marker as pushNativeMarker does", (unsigned)exit);
  /* forged states first: each changes nothing */
  static uint8_t before[64 * BDJ_SLOT_BYTES + 4 * BDJ_FRAME_RECORD_BYTES + 128];
  #define SAME() (memcmp(before, block + rec, sizeof before) == 0)
  struct { uint32_t at, value, slots, want; } forged[] = {
    {rec + BDJ_THREAD_DEPTH, 1, 1, 1},
    {rec + BDJ_THREAD_DEPTH, BDJ_THREAD_MAX_FRAMES + 1, 1, 1},
    {rec + BDJ_THREAD_FRAMES_CAPACITY, 1, 1, 1},
    {rec + BDJ_THREAD_DEPTH, 2, 3, 1},
    {marker + BDJ_FRAME_FLAGS, 0, 1, 2},
    {frames + BDJ_FRAME_SP, 4, 1, 3},
    {frames + BDJ_FRAME_SP, 0xffffffffu, 2, 3},
    {frames + BDJ_FRAME_END, 65, 1, 3},
  };
  unsigned refused = 0;
  for (unsigned k = 0; k < sizeof forged / sizeof forged[0]; k++) {
    uint32_t was = word(forged[k].at);
    set_word(forged[k].at, forged[k].value);
    memcpy(before, block + rec, sizeof before);
    uint32_t r = bdj_native_done(rec, forged[k].slots, 7, 7);
    if (r != forged[k].want || !SAME()) fail("bdj_native_done took a forged thread", k);
    else refused++;
    set_word(forged[k].at, was);
  }
  /* then the value: the caller returns it */
  if (bdj_native_done(rec, 1, 42, 0) != 0 || bdj_thread_depth(rec) != 1 || bdj_slot_int(rec, 2) != 42 || word(values + 2 * BDJ_SLOT_BYTES + 4) != 0 ||
      word(frames + BDJ_FRAME_SP) != 3 || word(frames + BDJ_FRAME_PC) != 5 || bdj_thread_pc(rec) != 5 || bdj_thread_sp(rec) != 3 || bdj_thread_base(rec) != 0) {
    fail("bdj_native_done did not pop the marker and write the value", 0);
  }
  exit = bdj_run(rec, 1000);
  if (exit != BDJ_EXIT_RETURNED || bdj_slot_int(rec, 0) != 42) fail("the caller did not return the native's value", (unsigned)exit);
  /*
   * The value left in the thread's record instead (THREAD_RESULT, its slots plus one): bdj_run applies it on entry as
   * bdj_native_done does, clearing it; a value bdj_native_done refuses ends the run with EXIT_BAD_RESULT, its reason in
   * THREAD_EXIT_A, the records unchanged but for THREAD_RESULT cleared and the exit's own words.
   */
  ENTER(native, 4);
  if (bdj_run(rec, 1000) != BDJ_EXIT_CALL) fail("the loop did not stop at the native again", 0);
  set_word(rec + BDJ_THREAD_RESULT, 2);
  set_word(rec + BDJ_THREAD_RESULT_LO, 42);
  set_word(rec + BDJ_THREAD_RESULT_HI, 0);
  exit = bdj_run(rec, 1000);
  if (exit != BDJ_EXIT_RETURNED || bdj_slot_int(rec, 0) != 42 || word(rec + BDJ_THREAD_RESULT) != 0) fail("bdj_run did not apply the pending value", (unsigned)exit);
  for (uint32_t slots = 0; slots <= 2; slots += 2) {
    ENTER(native, 4);
    if (bdj_run(rec, 1000) != BDJ_EXIT_CALL) fail("the loop did not stop at the native again", slots);
    set_word(rec + BDJ_THREAD_RESULT, slots + 1);
    set_word(rec + BDJ_THREAD_RESULT_LO, 0x11);
    set_word(rec + BDJ_THREAD_RESULT_HI, 0x22);
    exit = bdj_run(rec, 0);
    int applied = exit == BDJ_EXIT_BUDGET && bdj_thread_depth(rec) == 1 && word(frames + BDJ_FRAME_PC) == 5 && word(frames + BDJ_FRAME_SP) == 2 + slots &&
                  word(rec + BDJ_THREAD_RESULT) == 0;
    if (slots == 2) applied = applied && word(values + 2 * BDJ_SLOT_BYTES) == 0x11 && word(values + 2 * BDJ_SLOT_BYTES + 4) == 0x22;
    if (!applied) fail("bdj_run did not apply a pending value of these slots", slots);
  }
  for (unsigned k = 0; k < sizeof forged / sizeof forged[0]; k++) {
    ENTER(native, 4);
    if (bdj_run(rec, 1000) != BDJ_EXIT_CALL) fail("the loop did not stop at the native again", k);
    uint32_t was = word(forged[k].at);
    set_word(forged[k].at, forged[k].value);
    set_word(rec + BDJ_THREAD_RESULT, forged[k].slots + 1);
    set_word(rec + BDJ_THREAD_RESULT_LO, 7);
    set_word(rec + BDJ_THREAD_RESULT_HI, 7);
    memcpy(before, block + rec, sizeof before);
    exit = bdj_run(rec, 1000);
    int ok = exit == BDJ_EXIT_BAD_RESULT && word(rec + BDJ_THREAD_EXIT_KIND) == BDJ_EXIT_BAD_RESULT && word(rec + BDJ_THREAD_EXIT_A) == forged[k].want &&
             word(rec + BDJ_THREAD_RESULT) == 0 && (int32_t)word(rec + BDJ_THREAD_BUDGET) == 1000;
    /* all else as it was */
    const uint32_t own[] = {BDJ_THREAD_RESULT, BDJ_THREAD_BUDGET, BDJ_THREAD_EXIT_KIND, BDJ_THREAD_EXIT_A, BDJ_THREAD_EXIT_B};
    for (unsigned i = 0; i < sizeof own / sizeof own[0]; i++) memcpy(block + rec + own[i], before + own[i], 4);
    if (!ok || !SAME()) fail("bdj_run took a pending value bdj_native_done refuses", k);
    set_word(rec + BDJ_THREAD_RESULT, 0);
    set_word(forged[k].at, was);
  }
  set_word(rec + BDJ_THREAD_RESULT, 0);
  /* no marker: a synchronized native, one with an intrinsic, a full frames area; the caller's next pc for TypeScript */
  const uint32_t flags[3] = {native | BDJ_METHOD_IS_SYNCHRONIZED, native | BDJ_METHOD_HAS_INTRINSIC, native};
  const uint32_t capacities[3] = {4, 4, 1};
  for (int k = 0; k < 3; k++) {
    ENTER(flags[k], capacities[k]);
    exit = bdj_run(rec, 1000);
    if (exit != BDJ_EXIT_CALL || bdj_thread_depth(rec) != 1 || word(frames + BDJ_FRAME_SP) != 4 || word(frames + BDJ_FRAME_PC) != 2 ||
        word(frames + BDJ_FRAME_NEXT_PC) != 5 || word(marker) != 0xeeeeeeeeu) {
      fail("the loop pushed a marker it must leave to TypeScript", (unsigned)k);
    }
  }
  if (bdj_trace_max >= end) fail("a native's marker read or wrote at or past the top", bdj_trace_max);
  if (refused == sizeof forged / sizeof forged[0]) {
    printf("native-check: a native's marker pushed by the loop and popped with its value; forged threads refused, no marker where TypeScript takes the call, the instruction after it in the caller's record\n");
  }
  #undef ENTER
  #undef SAME
  set_word(BDJ_HEAP_METHOD_DIRECTORY, 0);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 0);
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, end - first);
}

/*
 * The collector (collect.c) over objects laid out by hand, with the collection record, the shape entries and the roots
 * written past the top as collector.ts writes them. Shapes: 1 a node of two slots whose slot 1 is a reference, 2 a
 * reference array, 3 an int array, 4 a table (an untraced int array). Every collection is checked to read and write
 * nothing at or past the block's size, and to leave the marks clear.
 */
enum { SHAPE_NODE = 1, SHAPE_REFS = 2, SHAPE_INTS = 3, SHAPE_TABLE = 4, SHAPE_IDS = 5 };

/* What a collection answered: its result and the record's answers. */
typedef struct {
  uint32_t result, freed, freed_bytes, rescans, detail[4];
} collected;

/* A new object of shape `id` (`length` elements for an array) from the allocator, its header written. */
static uint32_t gc_object(uint32_t id, uint32_t length) {
  uint32_t bytes = id == SHAPE_NODE ? 32 : 16 + 4 * length;
  uint32_t at = bdj_alloc(bytes);
  if (at == 0) fail("no room for a collector check's object", id);
  set_word(at + BDJ_OBJECT_CLASS, id);
  if (id != SHAPE_NODE) set_word(at + BDJ_OBJECT_LENGTH, length);
  return at;
}

/* Whether the object at `at` is live (its start bit set). */
static int gc_live(uint32_t at) {
  return (block[BDJ_HEAP_HEADER_BYTES + (at >> 6)] & (1u << ((at >> 3) & 7))) != 0;
}

/* The shape table's object (collector.ts keeps one): its payload holds the entries of SHAPE_IDS ids and one ref slot. */
static uint32_t gc_table;

/*
 * Collects with the exact roots `exact` (and the shape table), the numbers `maybe` and the thread records `threads`,
 * a mark stack of `capacity` words and the collection flags `flags`, in calls of `per_call` roots at most (all but
 * the last with COLLECT_MORE), from scratch memory written at the top as collector.ts writes it (zeroed again
 * afterwards); fails the check when any access reaches the block's size or the marks are left set.
 */
static collected gc_run_calls(const uint32_t *exact, uint32_t ne, const uint32_t *maybe, uint32_t nm, const uint32_t *threads, uint32_t nt, uint32_t capacity, uint32_t flags, uint32_t per_call) {
  if (gc_table == 0 || !gc_live(gc_table)) {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
  }
  uint32_t top = word(BDJ_HEAP_TOP);
  uint32_t shapes = gc_table + 16, refs = shapes + SHAPE_IDS * BDJ_SHAPE_ENTRY_BYTES;
  uint32_t record = top, thread_list = record + BDJ_COLLECT_RECORD_BYTES, roots = thread_list + 4 * nt, stack = roots + 4 * (ne + 1 + nm);
  uint32_t end = stack + 4 * capacity;
  set_word(shapes + SHAPE_NODE * 16 + BDJ_SHAPE_FLAGS, BDJ_SHAPE_KNOWN);
  set_word(shapes + SHAPE_NODE * 16 + BDJ_SHAPE_SLOTS, 2);
  set_word(shapes + SHAPE_NODE * 16 + BDJ_SHAPE_REFS, 0);
  set_word(shapes + SHAPE_NODE * 16 + BDJ_SHAPE_REF_COUNT, 1);
  set_word(refs, 1);
  set_word(shapes + SHAPE_REFS * 16 + BDJ_SHAPE_FLAGS, BDJ_SHAPE_KNOWN | BDJ_SHAPE_REF_ELEMENTS | (4u << BDJ_SHAPE_ELEMENT_SHIFT));
  set_word(shapes + SHAPE_INTS * 16 + BDJ_SHAPE_FLAGS, BDJ_SHAPE_KNOWN | (4u << BDJ_SHAPE_ELEMENT_SHIFT));
  set_word(shapes + SHAPE_TABLE * 16 + BDJ_SHAPE_FLAGS, BDJ_SHAPE_KNOWN | (4u << BDJ_SHAPE_ELEMENT_SHIFT));
  set_word(record + BDJ_COLLECT_FLAGS, flags);
  set_word(record + BDJ_COLLECT_SHAPES, shapes);
  set_word(record + BDJ_COLLECT_SHAPE_COUNT, SHAPE_IDS);
  set_word(record + BDJ_COLLECT_REFS, refs);
  set_word(record + BDJ_COLLECT_REF_COUNT, 1);
  set_word(record + BDJ_COLLECT_THREADS, thread_list);
  set_word(record + BDJ_COLLECT_THREAD_COUNT, nt);
  set_word(record + BDJ_COLLECT_STACK, stack);
  set_word(record + BDJ_COLLECT_STACK_CAPACITY, capacity);
  for (uint32_t i = 0; i < nt; i++) set_word(thread_list + 4 * i, threads[i]);
  set_word(roots, gc_table);
  for (uint32_t i = 0; i < ne; i++) set_word(roots + 4 * (1 + i), exact[i]);
  for (uint32_t i = 0; i < nm; i++) set_word(roots + 4 * (1 + ne + i), maybe[i]);
  set_word(BDJ_HEAP_COLLECTION, record);
  bdj_trace_max = 0;
  collected c = {0};
  /* the exact roots (the table first), then the maybe roots, `per_call` at a time; the threads with the first call */
  uint32_t total = 1 + ne + nm, from = 0;
  do {
    uint32_t n = total - from < per_call ? total - from : per_call;
    uint32_t e = from < 1 + ne ? (1 + ne - from < n ? 1 + ne - from : n) : 0;
    uint32_t more = from + n < total ? BDJ_COLLECT_MORE : 0;
    set_word(record + BDJ_COLLECT_FLAGS, flags | more);
    set_word(record + BDJ_COLLECT_THREAD_COUNT, from == 0 ? nt : 0);
    c.result = bdj_collect(roots + 4 * from, e, n - e);
    from += n;
  } while (c.result == BDJ_COLLECT_DONE && from < total);
  if (bdj_trace_max >= MAX_BYTES - 3) fail("a collection read or wrote at or past the block's size", c.result);
  c.freed = word(record + BDJ_COLLECT_FREED);
  c.freed_bytes = word(record + BDJ_COLLECT_FREED_BYTES);
  c.rescans = word(record + BDJ_COLLECT_RESCANS);
  for (int k = 0; k < 4; k++) c.detail[k] = word(record + BDJ_COLLECT_DETAIL_A + 4 * k);
  set_word(BDJ_HEAP_COLLECTION, 0);
  memset(block + record, 0, (end < MAX_BYTES ? end : MAX_BYTES) - record);
  if (c.result == BDJ_COLLECT_DONE && !gc_live(gc_table)) fail("a collection freed the shape table, an exact root", 0);
  uint32_t bitmap = word(BDJ_HEAP_MARKS_BYTES);
  if ((flags & BDJ_COLLECT_MARK_ONLY) == 0) {
    for (uint32_t i = 0; i < bitmap; i++) {
      if (block[word(BDJ_HEAP_MARKS) + i] != 0) {
        fail("a collection left a mark set", c.result);
        break;
      }
    }
  }
  return c;
}

static collected gc_run(const uint32_t *exact, uint32_t ne, const uint32_t *maybe, uint32_t nm, const uint32_t *threads, uint32_t nt, uint32_t capacity, uint32_t flags) {
  return gc_run_calls(exact, ne, maybe, nm, threads, nt, capacity, flags, 0xffffffffu);
}

static void check_collect(uint32_t first) {
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  uint32_t bitmap = word(BDJ_HEAP_MARKS_BYTES);
  unsigned passed = 0;
  /* a chain kept by an exact root, a cycle and a large array lost, under stress and not, with a large and a tiny stack */
  for (int round = 0; round < 4; round++) {
    uint32_t stress = round & 1 ? BDJ_COLLECT_STRESS : 0, capacity = round < 2 ? 1024 : 1;
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t a = gc_object(SHAPE_NODE, 0), b = gc_object(SHAPE_NODE, 0), c = gc_object(SHAPE_REFS, 3);
    uint32_t x = gc_object(SHAPE_NODE, 0), y = gc_object(SHAPE_NODE, 0), big = gc_object(SHAPE_INTS, 100);
    uint32_t d = gc_object(SHAPE_NODE, 0), e = gc_object(SHAPE_NODE, 0);
    set_word(a + 24, b);
    set_word(b + 24, c);
    set_word(c + 16, d);
    set_word(c + 20, e);
    set_word(c + 24, a);
    set_word(x + 24, y);
    set_word(y + 24, x);
    uint32_t used = word(BDJ_HEAP_USED);
    const uint32_t roots[1] = {a};
    collected r = gc_run(roots, 1, NULL, 0, NULL, 0, capacity, stress);
    int ok = r.result == BDJ_COLLECT_DONE && r.freed == 3 && r.freed_bytes == 64 + 416 && word(BDJ_HEAP_USED) == used - 480;
    ok = ok && gc_live(a) && gc_live(b) && gc_live(c) && gc_live(d) && gc_live(e) && !gc_live(x) && !gc_live(y) && !gc_live(big);
    /* address order: x then y onto the 32-byte list, big onto the large list */
    ok = ok && word(BDJ_HEAP_HEADS + 16) == y && word(y) == x && word(BDJ_HEAP_LARGE_HEAD) == big && word(big + 4) == 416;
    if (stress != 0) ok = ok && word(big + 8) == 0xddddddddu && block[y + 31] == 0xdd;
    if (capacity == 1) ok = ok && r.rescans > 0;
    if (!ok) fail("a collection did not keep exactly the reachable objects", (unsigned)round);
    else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, word(BDJ_HEAP_TOP) + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
    set_word(BDJ_HEAP_TOP, first);
  }
  /* forged headers: each collection stops with its error, frees nothing it should not, and reads nothing past the size */
  struct { uint32_t expect; } forged[6] = {{BDJ_COLLECT_PAST_TOP}, {BDJ_COLLECT_NO_SHAPE}, {BDJ_COLLECT_CORRUPT}, {BDJ_COLLECT_PAST_TOP}, {BDJ_COLLECT_COVERS}, {BDJ_COLLECT_BAD_ROOT}};
  for (int k = 0; k < 6; k++) {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t a = gc_object(SHAPE_NODE, 0), arr = gc_object(SHAPE_REFS, 2), lost = gc_object(SHAPE_INTS, 2), after = gc_object(SHAPE_NODE, 0);
    set_word(a + 24, arr);
    uint32_t roots[2] = {a, after};
    uint32_t flags = 0;
    if (k == 0) set_word(arr + BDJ_OBJECT_LENGTH, 0x7fffffffu);   /* a reachable array past the top */
    if (k == 1) set_word(arr + BDJ_OBJECT_CLASS, 999);           /* a class id with no shape */
    if (k == 2) set_word(arr + 16, 12344);                       /* a reference that is no object */
    if (k == 3) set_word(lost + BDJ_OBJECT_LENGTH, 0x40000000u); /* an unreachable array past the top */
    if (k == 4) {                                                /* an unreachable array over the next object (stress) */
      set_word(lost + BDJ_OBJECT_LENGTH, 6);
      flags = BDJ_COLLECT_STRESS;
    }
    if (k == 5) roots[1] = a + 8;                                /* an exact root inside an object */
    collected r = gc_run(roots, 2, NULL, 0, NULL, 0, 64, flags);
    uint32_t want_a = k == 0 || k == 1 || k == 2 || k == 5 ? (k == 1 ? arr : k == 5 ? a + 8 : arr) : lost;
    if (r.result != forged[k].expect || r.detail[0] != want_a || !gc_live(a) || !gc_live(arr) || !gc_live(after) ||
        (k == 2 && r.detail[2] != 12344) || (k == 4 && r.detail[3] != after)) {
      fail("a forged header did not stop the collection with its error", (unsigned)k);
    } else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, word(BDJ_HEAP_TOP) + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
  }
  /* a forged free list cycle on a size class and on the large list: the sweep pushes onto them and never follows one */
  {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t s1 = gc_object(SHAPE_NODE, 0), l1 = gc_object(SHAPE_INTS, 100), keep = gc_object(SHAPE_NODE, 0), lost = gc_object(SHAPE_NODE, 0);
    block[BDJ_HEAP_HEADER_BYTES + (s1 >> 6)] &= (uint8_t)~(1u << ((s1 >> 3) & 7));
    block[BDJ_HEAP_HEADER_BYTES + (l1 >> 6)] &= (uint8_t)~(1u << ((l1 >> 3) & 7));
    set_word(s1, s1);
    set_word(BDJ_HEAP_HEADS + 16, s1);
    set_word(l1, l1);
    set_word(l1 + 4, 416);
    set_word(BDJ_HEAP_LARGE_HEAD, l1);
    const uint32_t roots[1] = {keep};
    collected r = gc_run(roots, 1, NULL, 0, NULL, 0, 64, 0);
    if (r.result != BDJ_COLLECT_DONE || r.freed != 1 || word(BDJ_HEAP_HEADS + 16) != lost || word(lost) != s1 || !gc_live(keep)) {
      fail("a collection over a forged free list cycle did not finish", r.result);
    } else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, word(BDJ_HEAP_TOP) + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
  }
  /* forged thread areas: a depth past the maximum; areas whose frames and values lie near the size or wrap */
  for (int k = 0; k < 4; k++) {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t rec = gc_object(SHAPE_TABLE, BDJ_THREAD_RECORD_BYTES / 4) + 16;
    uint32_t values = gc_object(SHAPE_TABLE, 8) + 16, frames = gc_object(SHAPE_TABLE, 20) + 16;
    uint32_t held = gc_object(SHAPE_NODE, 0), locked = gc_object(SHAPE_NODE, 0), thrown = gc_object(SHAPE_NODE, 0), lost = gc_object(SHAPE_NODE, 0);
    set_word(rec + BDJ_THREAD_VALUES, values);
    set_word(rec + BDJ_THREAD_FRAMES, frames);
    set_word(rec + BDJ_THREAD_DEPTH, k == 0 ? BDJ_THREAD_MAX_FRAMES + 1 : 1);
    set_word(rec + BDJ_THREAD_EXCEPTION, thrown);
    set_word(frames + BDJ_FRAME_FLAGS, BDJ_FRAME_HOLDS_LOCK);
    set_word(frames + BDJ_FRAME_LOCK, locked);
    set_word(frames + BDJ_FRAME_END, k == 2 ? 0xffffffffu : 4);
    set_word(values + 8, held);
    set_word(values + 16, held + 8); /* inside an object: keeps nothing */
    if (k == 3) set_word(rec + BDJ_THREAD_FRAMES, 0xfffffff0u); /* frames that wrap past 4 GiB: no lock, no slots */
    const uint32_t roots[4] = {rec - 16, values - 16, frames - 16, k == 3 ? 0 : 0};
    collected r = gc_run(roots, 3, NULL, 0, &rec, 1, 64, 0);
    int ok;
    if (k == 0) ok = r.result == BDJ_COLLECT_DEEP_THREAD && r.detail[0] == rec && r.detail[1] == BDJ_THREAD_MAX_FRAMES + 1;
    else if (k == 3) ok = r.result == BDJ_COLLECT_DONE && gc_live(thrown) && !gc_live(locked) && !gc_live(held) && !gc_live(lost);
    else ok = r.result == BDJ_COLLECT_DONE && gc_live(held) && gc_live(locked) && gc_live(thrown) && !gc_live(lost);
    if (!ok) fail("a thread's area was not scanned as its record says, within the block", (unsigned)k);
    else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, word(BDJ_HEAP_TOP) + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
  }
  /* a header that is not a block's, and a record whose stack lies past the size: refused, nothing changed */
  {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t a = gc_object(SHAPE_NODE, 0);
    const uint32_t roots[1] = {a};
    uint32_t top = word(BDJ_HEAP_TOP);
    set_word(BDJ_HEAP_SIZE, MAX_BYTES + 8);
    collected r = gc_run(roots, 1, NULL, 0, NULL, 0, 1, 0);
    set_word(BDJ_HEAP_SIZE, MAX_BYTES);
    if (r.result != BDJ_COLLECT_BAD_HEAP || !gc_live(a)) fail("a header with a size past the maximum was not refused", r.result);
    else passed++;
    r = gc_run(roots, 1, NULL, 0, NULL, 0, MAX_BYTES / 4, 0);
    if (r.result != BDJ_COLLECT_BAD_RECORD || !gc_live(a)) fail("a record whose regions pass the size was not refused", r.result);
    else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, top + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
  }
  /*
   * The shapes outside one live object below the top: in the never-used memory, or in an object whose length word
   * says it is shorter than the shapes: refused, nothing changed.
   */
  {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t a = gc_object(SHAPE_NODE, 0);
    const uint32_t roots[1] = {a};
    set_word(gc_table + BDJ_OBJECT_LENGTH, 3);
    collected r = gc_run(roots, 1, NULL, 0, NULL, 0, 64, 0);
    set_word(gc_table + BDJ_OBJECT_LENGTH, SHAPE_IDS * 4 + 1);
    if (r.result != BDJ_COLLECT_BAD_RECORD || !gc_live(a)) fail("shapes past their object's length were not refused", r.result);
    else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, word(BDJ_HEAP_TOP) + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
  }
  /*
   * An empty block (the top at the first object): its header is a block's (no COLLECT_BAD_HEAP); with no object, no
   * shape table can be there, so the record is refused for its shapes, as any record naming shapes outside an object.
   */
  {
    uint32_t record = first, stack = record + BDJ_COLLECT_RECORD_BYTES;
    set_word(record + BDJ_COLLECT_STACK, stack);
    set_word(record + BDJ_COLLECT_STACK_CAPACITY, 1);
    set_word(BDJ_HEAP_COLLECTION, record);
    /* no shape table can be in an empty block: shapes at the record itself are refused, never read as an object */
    set_word(record + BDJ_COLLECT_SHAPES, record + 16);
    uint32_t r = bdj_collect(stack, 0, 0);
    set_word(BDJ_HEAP_COLLECTION, 0);
    memset(block + record, 0, BDJ_COLLECT_RECORD_BYTES + 4);
    if (r != BDJ_COLLECT_BAD_RECORD || word(BDJ_HEAP_TOP) != first) fail("an empty block's record was not checked as any other", r);
    else passed++;
  }
  /* roots in several calls (COLLECT_MORE): the same objects kept and freed as in one, an overflow carried between calls */
  {
    gc_table = gc_object(SHAPE_TABLE, SHAPE_IDS * 4 + 1);
    uint32_t nodes[40];
    for (int i = 0; i < 40; i++) nodes[i] = gc_object(SHAPE_NODE, 0);
    for (int i = 0; i + 1 < 40; i++) set_word(nodes[i] + 24, i % 4 == 3 ? 0 : nodes[i + 1]);
    uint32_t roots[10];
    for (int i = 0; i < 10; i++) roots[i] = nodes[4 * i];
    /* every other root as a maybe root, a stack of one word, two roots per call */
    collected r = gc_run_calls(roots, 5, roots + 5, 5, NULL, 0, 1, 0, 2);
    int ok = r.result == BDJ_COLLECT_DONE && r.freed == 0 && r.rescans > 0;
    for (int i = 0; i < 40; i++) ok = ok && gc_live(nodes[i]);
    collected q = gc_run_calls(roots, 2, NULL, 0, NULL, 0, 1, 0, 1);
    ok = ok && q.result == BDJ_COLLECT_DONE && q.freed == 32;
    for (int i = 0; i < 40; i++) ok = ok && gc_live(nodes[i]) == (i < 8);
    if (!ok) fail("a collection in several calls did not keep exactly the reachable objects", r.result);
    else passed++;
    memcpy(block, header, sizeof header);
    memset(block + first, 0, word(BDJ_HEAP_TOP) + 4096 - first);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
  }
  /* the allocator keeps HEAP_RESERVE free past the top: a span that would reach into it is refused, one short of it taken */
  {
    uint32_t size = word(BDJ_HEAP_SIZE);
    set_word(BDJ_HEAP_RESERVE, 4096);
    set_word(BDJ_HEAP_TOP, size - 4096 - 64);
    uint32_t refused = bdj_alloc(72), taken = bdj_alloc(64);
    if (refused != 0 || taken != size - 4096 - 64 || word(BDJ_HEAP_TOP) != size - 4096) fail("the allocator took the collector's reserve", refused);
    else passed++;
    memcpy(block, header, sizeof header);
    memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * bitmap);
    memset(block + size - 4096 - 64, 0, 64);
  }
  if (passed == 4 + 6 + 1 + 4 + 2 + 4) {
    printf("native-check: the collector kept exactly the reachable objects (stress, a one-word stack, roots in several calls); an empty block's header accepted; forged headers, a free list cycle, forged thread areas and misplaced shapes each ended in their error or a bounded scan, nothing read past the block's size; the allocator kept the collector's reserve\n");
  }
}

static uint32_t lay_out(void) {
  uint32_t bitmap = ((MAX_BYTES + 63) / 64 + 7) / 8 * 8;
  uint32_t first = BDJ_HEAP_HEADER_BYTES + 2 * bitmap;
  set_word(BDJ_HEAP_TOP, first);
  set_word(BDJ_HEAP_SIZE, MAX_BYTES);
  set_word(BDJ_HEAP_MAX, MAX_BYTES);
  set_word(BDJ_HEAP_STARTS, BDJ_HEAP_HEADER_BYTES);
  set_word(BDJ_HEAP_STARTS_BYTES, bitmap);
  set_word(BDJ_HEAP_MARKS, BDJ_HEAP_HEADER_BYTES + bitmap);
  set_word(BDJ_HEAP_MARKS_BYTES, bitmap);
  set_word(BDJ_HEAP_LIMIT, LIMIT);
  set_word(BDJ_HEAP_ROOM, LIMIT);
  return first;
}

/*
 * The allocator's test of a free span it takes from a size class's list (alloc.c): a head below the first object,
 * misaligned, or whose span runs past HEAP_TOP is refused (bdj_alloc answers 0 and the header is as it was); a real
 * span on the same list is then taken. The block is left as it was.
 */
static void check_free_spans(uint32_t first) {
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  uint32_t head = BDJ_HEAP_HEADS + (32 >> 3) * 4;
  uint32_t top = word(BDJ_HEAP_TOP);
  const uint32_t forged[3] = {first - 32, first + 4, top - 16};
  for (int k = 0; k < 3; k++) {
    set_word(head, forged[k]);
    uint8_t before[256];
    memcpy(before, block, sizeof before);
    if (bdj_alloc(32) != 0) fail("a forged free span was taken", (unsigned)k);
    if (memcmp(before, block, sizeof before) != 0) fail("a refused free span changed the header", (unsigned)k);
  }
  /* a real span: 32 bytes taken from the top, released onto the list, and taken again */
  set_word(head, 0);
  uint32_t at = bdj_alloc(32);
  if (at == 0) fail("no room for a span", 0);
  release(at, 32);
  if (word(head) != at || bdj_alloc(32) != at) fail("a real free span was not taken", at);
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top + 32 - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
  printf("native-check: free spans below the first object, misaligned or past the top refused; a real one taken\n");
}

/*
 * One run of the loop on a block placed at the start of a mapping whose rest, at least 4 GiB + 64 KiB from the block's
 * start, cannot be touched: the method record's code address, or the thread's values area address, overwritten with
 * an offset near 4 GiB (`which` 0 or 1), where the run must fault (SIGSEGV or SIGBUS) in the child process it runs
 * in, rather than reach anything beyond the mapping; or the frame's pc set to 2^30 with a code length that allows it
 * (`which` 2), whose code word's offset wraps to the code's start: the run returns 0 (exit status 0). With `which` 3
 * and 4 the run is a monitorenter of an object whose monitor table address (HEAP_MONITORS) is forged: near 4 GiB, its
 * entry past the block, where the run must fault; or 16 bytes short of 4 GiB, its entry 1 wrapping to the block's
 * header, which names no object: the enter is refused (EXIT_MONITOR, exit status 0).
 */
static void reach_child(int which) {
  size_t page = (size_t)getpagesize();
  size_t block_bytes = (MAX_BYTES + page - 1) / page * page;
  size_t reserve = block_bytes + ((size_t)4 << 30) + 65536;
  uint8_t *map = mmap(NULL, reserve, PROT_NONE, MAP_PRIVATE | MAP_ANON, -1, 0);
  if (map == MAP_FAILED) _exit(3);
  if (mprotect(map, block_bytes, PROT_READ | PROT_WRITE) != 0) _exit(4);
  block = map;
  uint32_t first = lay_out();
  if (bdj_attach(block) != 0) _exit(5);
  static const uint32_t CODE[] = {0x03, 0xac};             /* iconst_0 ireturn */
  static const uint32_t ENTER[] = {0x2a, 0xc2, 0x03, 0xac}; /* aload_0 monitorenter iconst_0 ireturn */
  uint32_t directory = first, chunk = first + 16, code = chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t rec = code + 16, values = rec + 96, frames = values + 64 * BDJ_SLOT_BYTES;
  set_word(directory, chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, directory);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  for (uint32_t i = 0; i < 4; i++) set_word(code + 4 * i, which >= 3 ? ENTER[i] : i < 2 ? CODE[i] : 0);
  uint32_t m = bdj_method_record(1);
  set_word(m + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(m + BDJ_METHOD_CODE, which == 0 ? 0xfffffff0u : code);
  set_word(m + BDJ_METHOD_CODE_LENGTH, which != 1 ? 0xffffffffu : 2);
  set_word(m + BDJ_METHOD_MAX_LOCALS, 1);
  set_word(m + BDJ_METHOD_FRAME_SLOTS, 2);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, which == 1 ? 0xffffff00u : values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  /* a run needs the values as a table (a collection, which == 5, scans no such hand-made object) */
  if (which != 5) values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_DEPTH, 1);
  set_word(frames + BDJ_FRAME_METHOD, 1);
  set_word(frames + BDJ_FRAME_SP, 1);
  set_word(frames + BDJ_FRAME_END, 2);
  if (which == 2) set_word(frames + BDJ_FRAME_PC, 0x40000000u);
  /* the thread's values among the block's objects, as the loop requires at entry */
  set_word(BDJ_HEAP_TOP, frames + 4 * BDJ_FRAME_RECORD_BYTES);
  if (which >= 3) {
    /* an object whose monitor is entry 1 of a table whose address is forged: near 4 GiB, or wrapping to the header */
    uint32_t obj = frames + 4 * BDJ_FRAME_RECORD_BYTES;
    set_word(BDJ_HEAP_TOP, obj + 16);
    set_word(obj + BDJ_OBJECT_MONITOR, 1);
    set_word(BDJ_HEAP_MONITORS, which == 3 ? 0xffffff00u : 0xfffffff0u);
    set_word(BDJ_HEAP_MONITORS_CAPACITY, 4);
    set_word(m + BDJ_METHOD_CODE_LENGTH, 4);
    set_word(rec + BDJ_THREAD_TOKEN, 7);
    set_word(frames + BDJ_FRAME_SP, 1);
    set_word(values, obj);
  }
  if (which == 5) {
    /* a collection whose thread record names values and frames near 4 GiB: the scan reads nothing past the size */
    set_word(BDJ_HEAP_TOP, frames + 4 * BDJ_FRAME_RECORD_BYTES);
    set_word(rec + BDJ_THREAD_VALUES, 0xffffff00u);
    set_word(frames + BDJ_FRAME_END, 0x7fffffffu);
    set_word(frames + BDJ_FRAME_FLAGS, BDJ_FRAME_HOLDS_LOCK);
    set_word(frames + BDJ_FRAME_LOCK, 0xfffffff8u);
    collected r = gc_run(NULL, 0, NULL, 0, &rec, 1, 16, 0);
    set_word(rec + BDJ_THREAD_FRAMES, 0xffffff00u);
    collected q = gc_run(NULL, 0, NULL, 0, &rec, 1, 16, 0);
    _exit(r.result == BDJ_COLLECT_DONE && q.result == BDJ_COLLECT_DONE ? 0 : 8);
  }
  int32_t exit = bdj_run(rec, 1000);
  /* for 0 and 3, not faulting is the failure: the run read or wrote where it should have trapped */
  /* for 1, values near 4 GiB are refused at entry, before any slot is read: the exit an empty thread has */
  if (which == 1) _exit(exit == BDJ_EXIT_UNSUPPORTED && word(rec + BDJ_THREAD_EXIT_A) == BDJ_NO_OPCODE ? 0 : 9);
  if (which == 4) _exit(exit == BDJ_EXIT_MONITOR && word(rec + BDJ_THREAD_EXIT_A) == BDJ_MONITOR_ENTER ? 0 : 7);
  _exit(which == 2 && exit == BDJ_EXIT_RETURNED ? 0 : 6);
}

/*
 * The invariant of bdj.h, as far as a check can show it: every offset bdj_addr was given fits 32 bits (by its type;
 * the tracing build records the largest), and a run on a block whose records point near 4 GiB faults in the
 * reservation behind the block instead of reaching past it.
 */
static void check_reach(void) {
  int ran = 0;
  for (int which = 0; which < 6; which++) {
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) reach_child(which);
    int status = 0;
    if (child < 0 || waitpid(child, &status, 0) != child) {
      fail("the reach check could not run its child", (unsigned)which);
      continue;
    }
    if (WIFEXITED(status) && WEXITSTATUS(status) == 3) {
      printf("native-check: no 4 GiB reservation could be made: the reach check is the traced offsets only\n");
      break;
    }
    if (which == 1 || which == 2 || which == 4 || which == 5) {
      if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        fail(which == 1 ? "a values address near 4 GiB was not refused at entry"
             : which == 2 ? "a pc of 2^30 did not wrap to the code's start"
             : which == 4 ? "a monitor table address that wraps to the header was not refused"
             : "a collection over a thread whose areas lie near 4 GiB faulted or failed", (unsigned)status);
      } else ran++;
    } else if (!WIFSIGNALED(status) || (WTERMSIG(status) != SIGSEGV && WTERMSIG(status) != SIGBUS)) {
      fail("a run on a forged record did not fault in the reservation", (unsigned)which);
    } else ran++;
  }
  if (ran == 6) {
    printf("native-check: a forged code address and monitor table address each fault in the reservation behind the block, a forged values address is refused at entry; a pc of 2^30 wraps to the code's start, a monitor table address that wraps to the header is refused, and a collection over a thread whose areas lie near 4 GiB reads none of the reservation\n");
  }
  printf("native-check: the largest offset any access was made at: %u (of 4294967295)\n", bdj_trace_max);
}

/* FNV-1a (32 bits) of the block's bytes from `from` to `to`. */
static uint32_t block_hash(uint32_t from, uint32_t to) {
  uint32_t h = 0x811c9dc5u;
  for (uint32_t i = from; i < to; i++) h = (h ^ block[i]) * 0x01000193u;
  return h;
}

/* The CRC-32 of `n` bytes at `p` continuing from `crc`, bit by bit (the reflected polynomial 0xedb88320). */
static uint32_t bitwise_crc32(uint32_t crc, const uint8_t *p, uint32_t n) {
  crc = ~crc;
  for (uint32_t i = 0; i < n; i++) {
    crc ^= p[i];
    for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1u)));
  }
  return ~crc;
}

/*
 * The kernel exports (bdj_crc32, bdj_adler32 and bdj_fnv64) over arrays laid out by hand at `first` with a class directory of
 * their own: on a byte[] and a range inside it they answer the sums; handed a forged reference or range they answer
 * its KERNEL_ code with the block from the end of its header to HEAP_TOP and the result area as they were, and no
 * access of any call is made at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_kernels(uint32_t first) {
  enum { BYTES_ID = 3, BOOLEANS_ID, INTS_ID, REFS_ID, PLAIN_ID, TABLE_ID, DEAD_ID };
  uint32_t classes = first, class_chunk = first + 16;
  uint32_t end = (class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  const struct { uint32_t id, flags, element_bytes; } kinds[] = {
    {BYTES_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 1},
    {BOOLEANS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_BOOLEAN_ARRAY, 1},
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4},
    {REFS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_REF_ARRAY, 4},
    {PLAIN_ID, BDJ_CLASS_IS_LIVE, 0},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4},
    {DEAD_ID, BDJ_CLASS_IS_ARRAY, 1},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t rec = bdj_class_record(kinds[k].id);
    set_word(rec + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(rec + BDJ_CLASS_ELEMENT_BYTES, kinds[k].element_bytes);
  }
  set_word(BDJ_HEAP_TOP, end);
  /* a byte[] of 256, one holding forged headers in its elements, and one object of each other kind */
  uint32_t arr = bdj_alloc(16 + 256), holder = bdj_alloc(16 + 512), booleans = bdj_alloc(16 + 64), ints = bdj_alloc(16 + 64);
  uint32_t refs = bdj_alloc(16 + 64), plain = bdj_alloc(16), table = bdj_alloc(16 + 64), dead = bdj_alloc(16 + 64);
  const uint32_t made[][3] = {{arr, BYTES_ID, 256}, {holder, BYTES_ID, 512}, {booleans, BOOLEANS_ID, 64}, {ints, INTS_ID, 16},
                              {refs, REFS_ID, 16}, {plain, PLAIN_ID, 0}, {table, TABLE_ID, 16}, {dead, DEAD_ID, 64}};
  for (unsigned k = 0; k < sizeof made / sizeof made[0]; k++) {
    set_word(made[k][0] + BDJ_OBJECT_CLASS, made[k][1]);
    set_word(made[k][0] + BDJ_OBJECT_LENGTH, made[k][2]);
  }
  for (uint32_t i = 0; i < 256; i++) block[arr + 16 + i] = (uint8_t)(i * 37 + 11);
  uint32_t forged = holder + 16 + 64, forged_long = holder + 16 + 256;
  set_word(forged + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(forged + BDJ_OBJECT_LENGTH, 32);
  set_word(forged_long + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(forged_long + BDJ_OBJECT_LENGTH, 0x7fffffffu);
  /* a byte[] at the top whose length word reaches past it */
  uint32_t tail = bdj_alloc(16 + 8);
  set_word(tail + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(tail + BDJ_OBJECT_LENGTH, 9);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 24) fail("the kernels' objects are not where the allocator puts them", top);

  /* the sums */
  unsigned bad = 0;
  if (bdj_crc32(0, arr, 0, 256) != BDJ_KERNEL_OK || word(BDJ_HEAP_RESULT + BDJ_RESULT_SUM) != bitwise_crc32(0, block + arr + 16, 256)) bad++;
  if (bdj_crc32(0x12345678u, arr, 10, 100) != BDJ_KERNEL_OK ||
      word(BDJ_HEAP_RESULT + BDJ_RESULT_SUM) != bitwise_crc32(0x12345678u, block + arr + 16 + 10, 100)) bad++;
  if (bdj_crc32(0xcafef00du, arr, 256, 0) != BDJ_KERNEL_OK || word(BDJ_HEAP_RESULT + BDJ_RESULT_SUM) != 0xcafef00du) bad++;
  uint32_t a = 1, b = 0;
  for (uint32_t i = 0; i < 256; i++) {
    a = (a + block[arr + 16 + i]) % 65521u;
    b = (b + a) % 65521u;
  }
  if (bdj_adler32(1, arr, 0, 256) != BDJ_KERNEL_OK || word(BDJ_HEAP_RESULT + BDJ_RESULT_SUM) != (b << 16 | a)) bad++;
  /* FNV-1a 64, its low word in RESULT_SUM and its high in RESULT_COUNT; over nothing, the offset basis */
  const struct { int32_t off, len; } spans[] = {{0, 256}, {10, 100}, {255, 1}, {256, 0}};
  for (unsigned k = 0; k < sizeof spans / sizeof spans[0]; k++) {
    uint64_t h = 0xcbf29ce484222325ull;
    for (int32_t i = 0; i < spans[k].len; i++) h = (h ^ block[arr + 16 + spans[k].off + i]) * 0x100000001b3ull;
    if (bdj_fnv64(arr, spans[k].off, spans[k].len) != BDJ_KERNEL_OK || word(BDJ_HEAP_RESULT + BDJ_RESULT_SUM) != (uint32_t)h ||
        word(BDJ_HEAP_RESULT + BDJ_RESULT_COUNT) != (uint32_t)(h >> 32)) {
      bad++;
    }
  }
  if (bad != 0) fail("a kernel's sum is wrong", bad);

  /* the forged arguments */
  struct { uint32_t arr; int32_t off, len; int32_t code; } cases[] = {
    {0, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {forged, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {forged_long, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {top, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {top + 8, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {0xfffffff8u, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {arr + 1, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {arr + 8, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {64, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {first - 8, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {table, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {ints, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {booleans, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {refs, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {plain, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {dead, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {tail, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {arr, 0x7fffffff, 2, BDJ_KERNEL_BAD_RANGE},
    {arr, 2, 0x7fffffff, BDJ_KERNEL_BAD_RANGE},
    {arr, 0, -1, BDJ_KERNEL_BAD_RANGE},
    {arr, 0, INT32_MIN, BDJ_KERNEL_BAD_RANGE},
    {arr, -1, 1, BDJ_KERNEL_BAD_RANGE},
    {arr, 200, 57, BDJ_KERNEL_BAD_RANGE},
    {arr, 257, 0, BDJ_KERNEL_BAD_RANGE},
  };
  enum { CASES = sizeof cases / sizeof cases[0] };
  for (uint32_t i = 0; i < BDJ_RESULT_BYTES; i += 4) set_word(BDJ_HEAP_RESULT + i, 0xa5a5a5a5u ^ i);
  uint8_t area[BDJ_RESULT_BYTES];
  memcpy(area, block + BDJ_HEAP_RESULT, sizeof area);
  uint32_t before = block_hash(BDJ_HEAP_HEADER_BYTES, top);
  unsigned refused = 0;
  for (unsigned k = 0; k < CASES; k++) {
    bdj_trace_max = 0;
    int32_t c = bdj_crc32(0x12345678u, cases[k].arr, cases[k].off, cases[k].len);
    int32_t d = bdj_adler32(1, cases[k].arr, cases[k].off, cases[k].len);
    int32_t e = bdj_fnv64(cases[k].arr, cases[k].off, cases[k].len);
    if (bdj_trace_max >= top) fail("a kernel read or wrote at or past the top", k);
    if (c != cases[k].code || d != cases[k].code || e != cases[k].code) fail("a kernel handed a forged argument answered the wrong code", k);
    else if (memcmp(area, block + BDJ_HEAP_RESULT, sizeof area) != 0) fail("a refused kernel wrote the result area", k);
    else refused++;
  }
  if (block_hash(BDJ_HEAP_HEADER_BYTES, top) != before) fail("a refused kernel changed the block", 0);
  if (bad == 0 && refused == CASES) {
    printf("native-check: CRC-32, Adler-32 and FNV-1a 64 over a byte[] right; %u forged arrays and ranges refused with their codes, the block unchanged, no access at or past the top\n", (unsigned)CASES);
  }
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* What the stream checks' allocator handed out: each piece with 16 guard bytes on either side, checked when given back. */
#define STREAM_GUARD 16
static unsigned stream_live, stream_guards_broken;

static void *stream_take(uint32_t bytes) {
  uint8_t *p = malloc(bytes + 2 * STREAM_GUARD + 8);
  if (p == NULL) return NULL;
  /* the length first, then guards of 0xa5 round the piece */
  memcpy(p, &bytes, 4);
  memset(p + 8, 0xa5, STREAM_GUARD);
  memset(p + 8 + STREAM_GUARD + bytes, 0xa5, STREAM_GUARD);
  stream_live++;
  return p + 8 + STREAM_GUARD;
}

static int stream_guards_whole(uint8_t *at) {
  uint8_t *p = at - STREAM_GUARD - 8;
  uint32_t bytes;
  memcpy(&bytes, p, 4);
  for (unsigned k = 0; k < STREAM_GUARD; k++) {
    if (p[8 + k] != 0xa5 || at[bytes + k] != 0xa5) return 0;
  }
  return 1;
}

static void stream_give(void *at) {
  if (!stream_guards_whole(at)) stream_guards_broken++;
  stream_live--;
  free((uint8_t *)at - STREAM_GUARD - 8);
}

/* A zlib stream (level 9) of the 3,000 bytes stream_text makes. */
static const uint8_t STREAM_Z[] = {
  0x78, 0xda, 0x85, 0x56, 0x5b, 0x6e, 0xc4, 0x20, 0x0c, 0xfc, 0xef, 0x29, 0x72, 0xb5, 0xa8, 0x0b,
  0x4a, 0xa5, 0x34, 0x54, 0x59, 0xaa, 0x5e, 0xbf, 0xda, 0x80, 0xcd, 0x8c, 0x6d, 0x36, 0x1f, 0xdd,
  0x86, 0x04, 0x3f, 0xc6, 0x9e, 0x31, 0xd4, 0x2d, 0x2d, 0xfb, 0x7a, 0xd4, 0x74, 0x1e, 0xfa, 0xff,
  0x3b, 0x1d, 0xbf, 0xcb, 0x59, 0xd6, 0x87, 0xbe, 0x79, 0xd6, 0xf5, 0xcc, 0xeb, 0xbe, 0x2f, 0xf5,
  0xab, 0xee, 0xa9, 0xff, 0xd2, 0x8e, 0x6b, 0x71, 0x19, 0x8e, 0x9f, 0xba, 0xc9, 0x56, 0xda, 0xf5,
  0xb7, 0x1e, 0x8f, 0x74, 0xa6, 0x73, 0x78, 0x7d, 0xf3, 0x20, 0x96, 0x25, 0x37, 0x9f, 0x25, 0x2f,
  0x9f, 0xdb, 0xfa, 0x53, 0xd3, 0xf9, 0xa1, 0x31, 0x74, 0x73, 0x7b, 0xd3, 0x52, 0xdc, 0xda, 0x9f,
  0x06, 0xd3, 0x87, 0x92, 0x5b, 0x1a, 0x6a, 0x05, 0x2e, 0x4b, 0x7e, 0xad, 0x5e, 0x76, 0xf2, 0x26,
  0xf6, 0x71, 0x05, 0xe2, 0x95, 0x1a, 0x8c, 0xf0, 0x50, 0xab, 0x92, 0x03, 0x2f, 0xae, 0xba, 0xb6,
  0x11, 0x84, 0x74, 0x12, 0xfc, 0xc2, 0x12, 0x54, 0x99, 0x6c, 0x65, 0xa1, 0x91, 0xd4, 0x3c, 0x0e,
  0x71, 0x79, 0x80, 0xba, 0x8c, 0xfe, 0x63, 0xb9, 0x4b, 0x66, 0xca, 0x90, 0x2f, 0x6e, 0x8a, 0xae,
  0x64, 0x8f, 0x86, 0x6a, 0xa9, 0xbb, 0xd7, 0xaf, 0x36, 0x68, 0x25, 0x7b, 0x4f, 0x4a, 0xb6, 0xad,
  0xde, 0x12, 0xe2, 0xf7, 0xb8, 0x83, 0xce, 0x60, 0x63, 0xb1, 0x2b, 0xc0, 0x1d, 0xf2, 0x43, 0x0b,
  0x49, 0x46, 0x33, 0x93, 0x0f, 0x8e, 0x93, 0xc4, 0x9b, 0x6e, 0xe6, 0xc2, 0xe9, 0x6e, 0xe1, 0xa4,
  0x94, 0xb3, 0x05, 0xf0, 0xdd, 0x32, 0x80, 0xcd, 0xb6, 0xee, 0x09, 0x93, 0x1d, 0x52, 0x66, 0xce,
  0xc7, 0xb4, 0x06, 0xb1, 0x09, 0x03, 0x46, 0x9e, 0x21, 0x29, 0x4d, 0x06, 0x01, 0x51, 0x2b, 0x0c,
  0x18, 0x8a, 0x6a, 0x66, 0x0a, 0x66, 0xdd, 0x81, 0x50, 0x58, 0x57, 0x54, 0x64, 0x03, 0xbe, 0xe4,
  0x1c, 0x1c, 0x36, 0x0b, 0xe3, 0xa6, 0x24, 0xef, 0x24, 0x4f, 0x7a, 0xa3, 0x05, 0xf1, 0x84, 0x2b,
  0xef, 0x94, 0x60, 0x3a, 0x76, 0xdb, 0x74, 0x64, 0x11, 0xf3, 0xc5, 0xcf, 0xed, 0x29, 0x58, 0x23,
  0x3f, 0xac, 0xa5, 0x9b, 0x4a, 0x42, 0x05, 0x97, 0xf9, 0x6d, 0x14, 0x9c, 0x14, 0xec, 0x0e, 0xba,
  0x8c, 0x04, 0x89, 0xe7, 0x8c, 0xcf, 0x3a, 0x68, 0xc6, 0xbc, 0xc0, 0xf6, 0xf0, 0x8a, 0xe2, 0x0d,
  0x51, 0xd3, 0x24, 0x0d, 0x49, 0x12, 0xcf, 0x93, 0xd9, 0x21, 0xf0, 0x1e, 0x48, 0xc7, 0x6f, 0xc4,
  0x79, 0x59, 0x53, 0xff, 0xbd, 0x0c, 0xdd, 0x04, 0x57, 0x3f, 0x94, 0x91, 0x56, 0x1b, 0xe4, 0x6a,
  0xd1, 0xd1, 0xa0, 0x8d, 0xdb, 0x2f, 0x50, 0x48, 0xa5, 0xac, 0xfd, 0x39, 0x2f, 0x49, 0x59, 0xfc,
  0x89, 0x2f, 0x04, 0x06, 0x38, 0xa7, 0x80, 0xc3, 0x52, 0xb1, 0x72, 0xeb, 0xe9, 0x34, 0xc2, 0x7c,
  0x00, 0x17, 0xc7, 0xf7, 0x22, 0x43, 0x3c, 0xc2, 0xfc, 0xf0, 0xf4, 0x1e, 0xf1, 0xf1, 0xb3, 0xfa,
  0x41, 0x59, 0x9b, 0x31, 0xcd, 0xf3, 0x2e, 0xa0, 0x9d, 0x84, 0x26, 0x4e, 0xcd, 0xb4, 0x0e, 0x81,
  0xf8, 0x0c, 0xb1, 0x03, 0xd3, 0x09, 0xc3, 0x6d, 0xb7, 0x40, 0x68, 0x23, 0x69, 0x00, 0x45, 0x24,
  0x33, 0x97, 0x4f, 0x81, 0xde, 0xa5, 0x41, 0x3d, 0x79, 0xb0, 0xec, 0x8b, 0xb3, 0x19, 0x20, 0xfb,
  0x9d, 0x0c, 0xca, 0x34, 0xbf, 0x2c, 0x40, 0x4a, 0x34, 0x8f, 0xa3, 0xc3, 0x77, 0x42, 0xf4, 0x11,
  0x78, 0x7e, 0x67, 0x09, 0x46, 0xb7, 0xe1, 0x30, 0x15, 0xde, 0x8b, 0x06, 0x59, 0x32, 0xb9, 0x13,
  0x8f, 0xa9, 0xcf, 0xba, 0xec, 0x16, 0xff, 0x3d, 0x29, 0x58, 0x36,
};

/* The text STREAM_Z holds: words chosen by a linear congruential generator, cut at 3,000 bytes. */
static void stream_text(uint8_t *out) {
  static const char *const words[] = {"lantern ", "road ", "starfall ", "wanderer ", "menu ", "title ", "the ", "of ", "chapter\n"};
  uint32_t rng = 20261215u, n = 0;
  while (n < 3000) {
    rng = rng * 1664525u + 1013904223u;
    const char *w = words[(rng >> 8) % 9];
    for (uint32_t i = 0; w[i] != 0 && n < 3000; i++) out[n++] = (uint8_t)w[i];
  }
}

/*
 * Forged handles, arrays and ranges handed to bdj_inflate on open stream 1, with `in` (`zn` bytes), `out` (3,064),
 * `ints` an int[] and `forged` a header inside a byte[]: each refused with its code, the block and the result area as
 * they were, no access at or past `top`. Answers how many were.
 */
__attribute__((noinline)) static unsigned check_stream_refusals(uint32_t in, uint32_t out, uint32_t ints, uint32_t forged, uint32_t zn, uint32_t top) {
  /* forged arguments, refused with the block and the result area as they were */
  struct { uint32_t handle, in; int32_t in_off, in_len; uint32_t out; int32_t out_off, out_len; int32_t code; } cases[] = {
    {0, in, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_STREAM},
    {2, in, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_STREAM},
    {BDJ_STREAMS_MAX, in, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_STREAM},
    {0xffffffffu, in, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_STREAM},
    {1, 0, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, forged, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, in, 0, 1, forged, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, top, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, in, 0, 1, top + 8, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, in + 8, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, ints, 0, 1, out, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, in, 0, 1, ints, 0, 1, BDJ_KERNEL_BAD_ARRAY},
    {1, in, 0x7fffffff, 2, out, 0, 1, BDJ_KERNEL_BAD_RANGE},
    {1, in, -1, 1, out, 0, 1, BDJ_KERNEL_BAD_RANGE},
    {1, in, 0, (int32_t)zn + 1, out, 0, 1, BDJ_KERNEL_BAD_RANGE},
    {1, in, 0, 1, out, 3000 + 64, 1, BDJ_KERNEL_BAD_RANGE},
    {1, in, 0, 1, out, 0, INT32_MIN, BDJ_KERNEL_BAD_RANGE},
  };
  enum { CASES = sizeof cases / sizeof cases[0] };
  for (uint32_t i = 0; i < BDJ_RESULT_BYTES; i += 4) set_word(BDJ_HEAP_RESULT + i, 0xa5a5a5a5u ^ i);
  uint8_t area[BDJ_RESULT_BYTES];
  memcpy(area, block + BDJ_HEAP_RESULT, sizeof area);
  uint32_t before = block_hash(BDJ_HEAP_HEADER_BYTES, top);
  for (unsigned k = 0; k < CASES; k++) {
    bdj_trace_max = 0;
    int32_t c = bdj_inflate(cases[k].handle, cases[k].in, cases[k].in_off, cases[k].in_len, cases[k].out, cases[k].out_off, cases[k].out_len);
    if (bdj_trace_max >= top) fail("a refused inflate read or wrote at or past the top", k);
    if (c != cases[k].code) fail("an inflate handed a forged argument answered the wrong code", k);
    else if (memcmp(area, block + BDJ_HEAP_RESULT, sizeof area) != 0) fail("a refused inflate wrote the result area", k);
  }
  if (block_hash(BDJ_HEAP_HEADER_BYTES, top) != before) fail("a refused inflate changed the block", 0);
  return CASES;
}

/*
 * The inflate streams over the host's memory (bdj_stream_memory), with arrays laid out by hand at `first` as
 * check_kernels lays them out: refused before memory is registered; opened, refused for forged handles, states and
 * arguments; a wrapped and a raw stream inflating STREAM_Z in small pieces to stream_text's bytes with zlib's Adler-32,
 * nothing in the block changed outside the output range and no access at or past the top; resets; a closed handle
 * refused and opened again; no address in WebAssembly's stream arena passing the array check; every piece given
 * back with its guards whole.
 */
__attribute__((noinline)) static void check_streams(uint32_t first) {
  enum { BYTES_ID = 3, INTS_ID };
  uint32_t classes = first, class_chunk = first + 16;
  uint32_t end = (class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  uint32_t rec = bdj_class_record(BYTES_ID);
  set_word(rec + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(rec + BDJ_CLASS_ELEMENT_BYTES, 1);
  rec = bdj_class_record(INTS_ID);
  set_word(rec + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(rec + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(BDJ_HEAP_TOP, end);
  uint32_t zn = (uint32_t)sizeof STREAM_Z;
  uint32_t in = bdj_alloc(16 + zn), raw = bdj_alloc(16 + zn - 6), out = bdj_alloc(16 + 3000 + 64), ints = bdj_alloc(16 + 64);
  uint32_t holder = bdj_alloc(16 + 256);
  set_word(in + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(in + BDJ_OBJECT_LENGTH, zn);
  set_word(raw + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(raw + BDJ_OBJECT_LENGTH, zn - 6);
  set_word(out + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(out + BDJ_OBJECT_LENGTH, 3000 + 64);
  set_word(ints + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(ints + BDJ_OBJECT_LENGTH, 16);
  set_word(holder + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(holder + BDJ_OBJECT_LENGTH, 256);
  memcpy(block + in + 16, STREAM_Z, zn);
  memcpy(block + raw + 16, STREAM_Z + 2, zn - 6);
  uint32_t forged = holder + 16 + 64;
  set_word(forged + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(forged + BDJ_OBJECT_LENGTH, 32);
  uint32_t top = word(BDJ_HEAP_TOP);
  static uint8_t text[3000];
  stream_text(text);
  uint32_t a = 1, b = 0;
  for (uint32_t i = 0; i < 3000; i++) {
    a = (a + text[i]) % 65521u;
    b = (b + a) % 65521u;
  }
  uint32_t adler = b << 16 | a;
  unsigned bad = 0;

  /* no memory registered: refused */
  bdj_stream_memory(0, 0);
  if (bdj_inflate_open(1, 0, 0) != BDJ_KERNEL_BAD_STREAM) bad++;
  bdj_stream_memory(stream_take, stream_give);
  if (stream_live != 0) bad++;
  if (bdj_inflate_open(0, 0, 0) != BDJ_KERNEL_BAD_STREAM || bdj_inflate_open(BDJ_STREAMS_MAX, 0, 0) != BDJ_KERNEL_BAD_STREAM) bad++;
  if (bdj_inflate_open(1, 0, 2) != BDJ_KERNEL_BAD_ARGUMENT || bdj_inflate_open(1, out, 0) != BDJ_KERNEL_BAD_ARGUMENT) bad++;
  if (bdj_inflate_open(1, 0, 0) != BDJ_KERNEL_OK || bdj_inflate_open(BDJ_STREAMS_MAX - 1, 0, 1) != BDJ_KERNEL_OK) bad++;
  if (bdj_inflate_open(1, 0, 0) != BDJ_KERNEL_BAD_STREAM || stream_live != 2) bad++;
  if (bad != 0) fail("opening streams went wrong", bad);

  /* the two streams, in pieces of 7 in and 100 out */
  for (unsigned pass = 0; pass < 4; pass++) {
    uint32_t handle = pass % 2 == 0 ? 1 : BDJ_STREAMS_MAX - 1, src = pass % 2 == 0 ? in : raw, n = pass % 2 == 0 ? zn : zn - 6;
    memset(block + out + 16, 0, 3000 + 64);
    uint32_t got = 0, used = 0;
    int32_t z = 0;
    for (unsigned calls = 0; calls < 100000 && z != 1; calls++) {
      uint32_t give = n - used < 7 ? n - used : 7, room = 3000 + 64 - got < 100 ? 3000 + 64 - got : 100;
      uint32_t lo = out + 16 + got, before_lo = block_hash(BDJ_HEAP_HEADER_BYTES, lo), before_hi = block_hash(lo + room, top);
      bdj_trace_max = 0;
      int32_t code = bdj_inflate(handle, src, (int32_t)used, (int32_t)give, out, (int32_t)got, (int32_t)room);
      if (bdj_trace_max >= top) fail("an inflate read or wrote at or past the top", calls);
      if (code != BDJ_KERNEL_OK) {
        fail("an inflate was refused", calls);
        break;
      }
      if (block_hash(BDJ_HEAP_HEADER_BYTES, lo) != before_lo || block_hash(lo + room, top) != before_hi) fail("an inflate changed the block outside its output", calls);
      used += word(BDJ_HEAP_RESULT + BDJ_RESULT_IN);
      got += word(BDJ_HEAP_RESULT + BDJ_RESULT_OUT);
      z = (int32_t)word(BDJ_HEAP_RESULT + BDJ_RESULT_ZLIB);
      if (z != 0 && z != 1 && z != -5) {
        fail("an inflate answered a zlib code other than Z_OK, Z_STREAM_END and Z_BUF_ERROR", (unsigned)z);
        break;
      }
    }
    if (z != 1 || got != 3000 || used != n || memcmp(block + out + 16, text, 3000) != 0) fail("a stream did not inflate to its text", pass);
    if (word(BDJ_HEAP_RESULT + BDJ_RESULT_SUM) != (pass % 2 == 0 ? adler : 1)) fail("a stream's Adler-32 is wrong", pass);
    if (bdj_inflate_reset(handle) != BDJ_KERNEL_OK) fail("a reset was refused", pass);
  }

  unsigned refused = check_stream_refusals(in, out, ints, forged, zn, top);
  if (bdj_inflate_reset(2) != BDJ_KERNEL_BAD_STREAM || bdj_inflate_close(2) != BDJ_KERNEL_BAD_STREAM) fail("a reset or close of a handle not open was not refused", 0);

  /* a stream closed is not open, and its handle opens again */
  if (bdj_inflate_close(1) != BDJ_KERNEL_OK || bdj_inflate(1, in, 0, 1, out, 0, 1) != BDJ_KERNEL_BAD_STREAM ||
      bdj_inflate_close(1) != BDJ_KERNEL_BAD_STREAM || bdj_inflate_open(1, 0, 0) != BDJ_KERNEL_OK) {
    fail("a closed stream was not closed, or its handle did not open again", 0);
  }

  /* the arena (WebAssembly's streams) lies below the first object: no address in it passes the array check */
  unsigned arena_refused = 0, arena_tried = 0;
  for (uint32_t at = BDJ_STREAM_ARENA; at < BDJ_STREAM_ARENA + BDJ_STREAM_ARENA_BYTES; at += 8 * 61) {
    set_word(at + BDJ_OBJECT_CLASS, BYTES_ID);
    set_word(at + BDJ_OBJECT_LENGTH, 8);
    arena_tried++;
    if (bdj_crc32(0, at, 0, 1) == BDJ_KERNEL_BAD_ARRAY && bdj_inflate(1, at, 0, 1, out, 0, 1) == BDJ_KERNEL_BAD_ARRAY &&
        bdj_inflate(1, in, 0, 1, at, 0, 1) == BDJ_KERNEL_BAD_ARRAY) {
      arena_refused++;
    }
    set_word(at + BDJ_OBJECT_CLASS, 0);
    set_word(at + BDJ_OBJECT_LENGTH, 0);
  }
  if (BDJ_STREAM_ARENA + BDJ_STREAM_ARENA_BYTES > first || arena_refused != arena_tried) fail("an address in the stream arena passed the array check", arena_tried - arena_refused);
  if (bdj_inflate_close(1) != BDJ_KERNEL_OK || bdj_inflate_close(BDJ_STREAMS_MAX - 1) != BDJ_KERNEL_OK) fail("a stream did not close", 0);
  if (stream_live != 0) fail("a stream's memory was not given back", stream_live);
  if (stream_guards_broken != 0) fail("a stream wrote outside its memory", stream_guards_broken);
  if (failures == 0) {
    printf("native-check: streams on the host's memory: refused before it is registered; a wrapped and a raw stream inflated in pieces, the block unchanged outside the output, no access at or past the top; %u forged arguments refused; a closed handle refused and opened again; %u addresses in the stream arena, each made to look like a byte[], refused as arrays; every piece given back, guards whole\n", refused, arena_tried);
  }
  bdj_stream_memory(0, 0);
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/*
 * The inflateBytes C call (C_CALL_INFLATE_BYTES) called as the loop calls it, over Inflaters laid out by hand (buf,
 * off, len, finished and needDict at 16 to 48, or a subclass's) whose streams are open on the host's memory and
 * entered in the inflaters' table. Finished in C: a raw stream read in pieces to stream_text's bytes, the fields
 * advanced, finished set at its end, the work the bytes read and written; a wrapped stream once its header is through.
 * Left with the block untouched and the stream reading on after: a receiver null, an int[], dead, misaligned or at the
 * top; the table's class id another's or dead; field offsets in the header, misaligned or past the instance; a handle
 * of 0, never given out, of another high word, another JVM's (owner), another receiver's, an empty entry or a stream
 * not open; an output null, an int[], dead or a range outside it; an input an int[] or a range outside it; a wrapped
 * stream in its header; a stream in zlib's BAD mode. A corrupt stream left with zlib in BAD mode, which bdj_inflate
 * then answers Z_DATA_ERROR reading nothing. No access at or past the top.
 */
__attribute__((noinline)) static void check_inflate_c_call(uint32_t first) {
  enum { INF_ID = 3, SUB_ID, BYTES_ID, INTS_ID, DEAD_ID, OTHER_ID };
  const uint32_t W = BDJ_C_PARAMS_INFLATE_BYTES_WORDS;
  uint32_t classes = first, class_chunk = first + 16;
  uint32_t displays = (class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES + 7) & ~7u;
  uint32_t end = displays + 16;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(displays, INF_ID);
  set_word(displays + 4, INF_ID);
  set_word(displays + 8, SUB_ID);
  const struct { uint32_t id, bytes, display, super_id, depth; } kinds[] = {
    {INF_ID, 56, displays, 0, 0}, {SUB_ID, 64, displays + 4, INF_ID, 1}, {OTHER_ID, 56, 0, 0, 0},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t c = bdj_class_record(kinds[k].id);
    set_word(c + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE);
    set_word(c + BDJ_CLASS_INSTANCE_BYTES, kinds[k].bytes);
    set_word(c + BDJ_CLASS_DISPLAY, kinds[k].display);
    set_word(c + BDJ_CLASS_SUPER, kinds[k].super_id);
    set_word(c + BDJ_CLASS_DEPTH, kinds[k].depth);
  }
  set_word(bdj_class_record(BYTES_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY);
  set_word(bdj_class_record(BYTES_ID) + BDJ_CLASS_ELEMENT_BYTES, 1);
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_FLAGS, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY);
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_ELEMENT_BYTES, 4);
  set_word(BDJ_HEAP_TOP, end);
  uint32_t zn = (uint32_t)sizeof STREAM_Z, rn = zn - 6;
  uint32_t params = bdj_alloc(8 + 4 * W), args = bdj_alloc(8 * 6);
  uint32_t inf = bdj_alloc(56), sub = bdj_alloc(64), wrapped = bdj_alloc(56), broken = bdj_alloc(56);
  uint32_t raw = bdj_alloc(16 + rn), in = bdj_alloc(16 + zn), bad_in = bdj_alloc(16 + 64), out = bdj_alloc(16 + 3000 + 64);
  uint32_t ints = bdj_alloc(16 + 64), dead = bdj_alloc(64), tail = bdj_alloc(16);
  const uint32_t P = params + 8;
  const uint32_t good[BDJ_C_PARAMS_INFLATE_BYTES_WORDS] = {BDJ_C_CALL_INFLATE_BYTES, INF_ID, 16, 24, 32, 40, 48};
  for (uint32_t i = 0; i < W; i++) set_word(P + 4 * i, good[i]);
  const uint32_t receivers[4] = {inf, sub, wrapped, broken};
  for (unsigned k = 0; k < 4; k++) set_word(receivers[k] + BDJ_OBJECT_CLASS, k == 1 ? SUB_ID : INF_ID);
  set_word(raw + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(raw + BDJ_OBJECT_LENGTH, rn);
  memcpy(block + raw + 16, STREAM_Z + 2, rn);
  set_word(in + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(in + BDJ_OBJECT_LENGTH, zn);
  memcpy(block + in + 16, STREAM_Z, zn);
  set_word(bad_in + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(bad_in + BDJ_OBJECT_LENGTH, 64);
  for (uint32_t i = 0; i < 64; i++) block[bad_in + 16 + i] = (uint8_t)(0xff - i);
  set_word(out + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(out + BDJ_OBJECT_LENGTH, 3000 + 64);
  set_word(ints + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(ints + BDJ_OBJECT_LENGTH, 16);
  set_word(dead + BDJ_OBJECT_CLASS, DEAD_ID);
  set_word(tail + BDJ_OBJECT_CLASS, INF_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the inflater objects are not where the allocator puts them", top);
  /* the streams: 1 raw (inf's), 2 wrapped (wrapped's), 3 raw (broken's); 4 is never opened */
  bdj_stream_memory(stream_take, stream_give);
  if (bdj_inflate_open(1, 0, 1) != BDJ_KERNEL_OK || bdj_inflate_open(2, 0, 0) != BDJ_KERNEL_OK || bdj_inflate_open(3, 0, 1) != BDJ_KERNEL_OK) fail("the inflater streams did not open", 0);
  /* the inflaters' table: each handle (low, high 7) under INF_ID, made by its receiver */
  const uint32_t lows[4] = {0x1001, 0x1003, 0x1005, 0x1007};
  const uint32_t ats[4] = {inf, wrapped, broken, inf};
  const uint32_t streams[4] = {1, 2, 3, 4};
  for (unsigned k = 0; k < 4; k++) {
    uint32_t i = ((lows[k] ^ 7u * BDJ_INFLATER_HASH) * BDJ_INFLATER_HASH) >> BDJ_INFLATER_HASH_SHIFT;
    while (word(BDJ_INFLATERS + i * BDJ_INFLATER_ENTRY_BYTES + BDJ_INFLATER_STREAM) != 0) i = (i + 1) & (BDJ_INFLATER_ENTRIES - 1);
    uint32_t e = BDJ_INFLATERS + i * BDJ_INFLATER_ENTRY_BYTES;
    set_word(e + BDJ_INFLATER_KEY_LOW, lows[k]);
    set_word(e + BDJ_INFLATER_KEY_HIGH, 7);
    set_word(e + BDJ_INFLATER_OWNER, INF_ID);
    set_word(e + BDJ_INFLATER_AT, ats[k]);
    set_word(e + BDJ_INFLATER_STREAM, streams[k]);
  }
  static uint8_t text[3000];
  stream_text(text);
  unsigned bad = 0, left = 0;
  uint32_t got = 0;
  uint32_t done_was = bdj_c_call_count(BDJ_C_CALL_INFLATE_BYTES, BDJ_C_DONE);
  /* one call: (receiver, low, high, b, off, len) with the receiver's buf, off and len; its answer, result and work */
  #define INFLATE_CALL(R, LO, HI, B, BOFF, BLEN, PARAMS, ANSWER, WORK) do { \
      set_word(args, (R)); set_word(args + 4, 0); set_word(args + 8, (LO)); set_word(args + 12, (HI)); \
      set_word(args + 24, (B)); set_word(args + 32, (uint32_t)(BOFF)); set_word(args + 40, (uint32_t)(BLEN)); \
      bdj_trace_max = 0; (WORK) = 0; \
      (ANSWER) = bdj_call_inflate_bytes(args, (PARAMS), first, top, &(WORK)); \
      if (bdj_trace_max >= top) fail("the inflate call read or wrote at or past the top", 0); \
    } while (0)
  uint32_t answer, work;
  /* inf: the raw stream, 50 bytes of input at a time, 100 of output */
  set_word(inf + 16, raw);
  set_word(inf + 24, 0);
  set_word(inf + 32, 50);
  /* left runs, each with the block (and so the stream, which no left run reaches with zlib) as it was */
  typedef struct { uint32_t recv, low, high, b; int32_t boff, blen; uint32_t forge_at, forge_value, params; } f_run;
  static f_run runs[48];
  unsigned nruns = 0;
  #define LEAVE(...) runs[nruns++] = (f_run){__VA_ARGS__}
  LEAVE(0, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(ints, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(dead, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(inf + 4, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(tail, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(top, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, P + 4 * BDJ_C_PARAMS_INFLATE_BYTES_CLASS, OTHER_ID, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, P + 4 * BDJ_C_PARAMS_INFLATE_BYTES_CLASS, DEAD_ID, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, P + 4 * BDJ_C_PARAMS_INFLATE_BYTES_BUF, 8, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, P + 4 * BDJ_C_PARAMS_INFLATE_BYTES_OFF, 26, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, P + 4 * BDJ_C_PARAMS_INFLATE_BYTES_LEN, 56, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, P + 4 * BDJ_C_PARAMS_INFLATE_BYTES_NEED_DICT, 54, P);
  LEAVE(inf, 0, 0, out, 0, 100, 0, 0, P);
  LEAVE(inf, 0x100b, 7, out, 0, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 8, out, 0, 100, 0, 0, P);
  LEAVE(sub, 0x1001, 7, out, 0, 100, 0, 0, P);
  LEAVE(inf, 0x1007, 7, out, 0, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 7, 0, 0, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 7, ints, 0, 8, 0, 0, P);
  LEAVE(inf, 0x1001, 7, dead, 0, 8, 0, 0, P);
  LEAVE(inf, 0x1001, 7, out, -1, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 7, out, 3000, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 7, out, 0, -1, 0, 0, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, inf + 16, ints, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, inf + 24, 0xffffffffu, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, inf + 32, 0x7fffffffu, P);
  LEAVE(wrapped, 0x1003, 7, out, 0, 100, 0, 0, P);
  LEAVE(inf, 0x1001, 7, out, 0, 100, 0, 0, 0);
  set_word(wrapped + 16, in);
  set_word(wrapped + 24, 0);
  set_word(wrapped + 32, 1);
  static uint8_t before[8192];
  uint32_t span = top - params;
  if (span > sizeof before) fail("the inflater objects take more than the check keeps", span);
  for (unsigned k = 0; k < nruns; k++) {
    const f_run *r = &runs[k];
    memcpy(before, block + params, span);
    uint32_t table_hash = block_hash(BDJ_INFLATERS, BDJ_INFLATERS + BDJ_INFLATER_ENTRIES * BDJ_INFLATER_ENTRY_BYTES);
    uint32_t forged_was = r->forge_at != 0 ? word(r->forge_at) : 0;
    if (r->forge_at != 0) set_word(r->forge_at, r->forge_value);
    INFLATE_CALL(r->recv, r->low, r->high, r->b, r->boff, r->blen, r->params, answer, work);
    if (r->forge_at != 0) set_word(r->forge_at, forged_was);
    /* the arguments are the check's own writes: everything else as it was */
    if (answer != BDJ_C_LEAVE || memcmp(before, block + params, args - params) != 0 ||
        memcmp(before + (args + 48 - params), block + args + 48, top - (args + 48)) != 0 ||
        block_hash(BDJ_INFLATERS, BDJ_INFLATERS + BDJ_INFLATER_ENTRIES * BDJ_INFLATER_ENTRY_BYTES) != table_hash) {
      fail("an inflate call it must leave was not left with the block as it was", k);
      bad++;
    } else {
      left++;
    }
  }
  /* the same call from another JVM: the entry's owner another class id */
  uint32_t owned = 0;
  for (unsigned k = 0; k < BDJ_INFLATER_ENTRIES; k++) {
    uint32_t e = BDJ_INFLATERS + k * BDJ_INFLATER_ENTRY_BYTES;
    if (word(e + BDJ_INFLATER_STREAM) != 0 && word(e + BDJ_INFLATER_KEY_LOW) == 0x1001) {
      owned = e;
      set_word(e + BDJ_INFLATER_OWNER, OTHER_ID);
    }
  }
  INFLATE_CALL(inf, 0x1001, 7, out, 0, 100, P, answer, work);
  if (owned == 0 || answer != BDJ_C_LEAVE || word(inf + 24) != 0) fail("another JVM's Inflater was not left", 0);
  else left++;
  set_word(owned + BDJ_INFLATER_OWNER, INF_ID);
  /* the raw stream read whole in pieces, every call finished, fields advanced, finished set at its end */
  unsigned calls = 0;
  while (word(inf + 40) == 0 && calls++ < 10000) {
    if (word(inf + 32) == 0) {
      uint32_t at = word(inf + 24), n = rn - at < 50 ? rn - at : 50;
      set_word(inf + 32, n);
    }
    uint32_t off_was = word(inf + 24), len_was = word(inf + 32);
    uint32_t room = 3000 + 64 - got < 100 ? 3000 + 64 - got : 100;
    uint32_t lo = out + 16 + got, before_lo = block_hash(raw, lo), before_hi = block_hash(lo + room, top);
    INFLATE_CALL(inf, 0x1001, 7, out, got, room, P, answer, work);
    uint32_t n = word(args), read = word(inf + 24) - off_was;
    if (answer != BDJ_C_DONE || word(inf + 32) != len_was - read || work != read + n || block_hash(raw, lo) != before_lo || block_hash(lo + room, top) != before_hi) {
      fail("a raw stream's inflate was not finished in C as it should be", calls);
      bad++;
      break;
    }
    got += n;
  }
  if (word(inf + 40) != 1 || got != 3000 || memcmp(block + out + 16, text, 3000) != 0 || word(inf + 48) != 0) fail("the raw stream did not inflate to its text through the C call", got);
  /* the wrapped stream: left while its header is not through, finished once it is */
  INFLATE_CALL(wrapped, 0x1003, 7, out, 0, 100, P, answer, work);
  if (answer != BDJ_C_LEAVE) fail("a wrapped stream in its header was not left", 0);
  if (bdj_inflate(2, in, 0, 2, out, 0, 100) != BDJ_KERNEL_OK) fail("the wrapped stream's header was refused", 0);
  set_word(wrapped + 24, 2);
  set_word(wrapped + 32, zn - 2);
  INFLATE_CALL(wrapped, 0x1003, 7, out, 0, 3064, P, answer, work);
  if (answer != BDJ_C_DONE || word(args) != 3000 || word(wrapped + 40) != 1 || word(wrapped + 32) != 0 || memcmp(block + out + 16, text, 3000) != 0) fail("a wrapped stream past its header was not finished in C", word(args));
  /* a corrupt stream: left, zlib in BAD mode, the fields as they were; bdj_inflate then reads nothing */
  set_word(broken + 16, bad_in);
  set_word(broken + 24, 0);
  set_word(broken + 32, 64);
  INFLATE_CALL(broken, 0x1005, 7, out, 0, 100, P, answer, work);
  if (answer != BDJ_C_LEAVE || word(broken + 24) != 0 || word(broken + 32) != 64 || work != 0) fail("a corrupt stream's inflate was not left", answer);
  if (bdj_inflate(3, bad_in, 0, 64, out, 0, 100) != BDJ_KERNEL_OK || (int32_t)word(BDJ_HEAP_RESULT + BDJ_RESULT_ZLIB) != -3 ||
      word(BDJ_HEAP_RESULT + BDJ_RESULT_IN) != 0 || word(BDJ_HEAP_RESULT + BDJ_RESULT_OUT) != 0) {
    fail("a corrupt stream left by the C call was not found in zlib's BAD mode", 0);
  }
  memcpy(before, block + params, span);
  INFLATE_CALL(broken, 0x1005, 7, out, 0, 100, P, answer, work);
  if (answer != BDJ_C_LEAVE || memcmp(before, block + params, args - params) != 0 || memcmp(before + (args + 48 - params), block + args + 48, top - (args + 48)) != 0) fail("a stream in zlib's BAD mode was not left", 0);
  else left++;
  if (bdj_c_call_count(BDJ_C_CALL_INFLATE_BYTES, BDJ_C_DONE) != done_was) fail("a direct call of the inflate C call was counted", 0);
  if (bad == 0 && failures == 0) {
    printf("native-check: inflateBytes finished in C (a raw stream read whole in pieces, a wrapped one past its header); %u forged receivers, tables, handles, entries, arrays, ranges and states left with the block untouched; a corrupt stream left in zlib's BAD mode; no access at or past the top\n", left);
  }
  #undef LEAVE
  #undef INFLATE_CALL
  for (uint32_t h = 1; h <= 3; h++) bdj_inflate_close(h);
  if (stream_live != 0) fail("an inflater stream's memory was not given back", stream_live);
  bdj_stream_memory(0, 0);
  memset(block + BDJ_INFLATERS, 0, BDJ_INFLATER_ENTRIES * BDJ_INFLATER_ENTRY_BYTES);
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* One forged call of check_drawing: blend(dst, dst_at, dst_step, src, src_at, src_step, width, height, op), or bdj_fill
 * (dst, dst_at, width, op) when height is -9; and the code it must answer. */
struct draw_case { uint32_t dst; int32_t dst_at, dst_step; uint32_t src; int32_t src_at, src_step, width, height; uint32_t op; int32_t code; };

/*
 * The pixels the alpha table of check_drawing must leave, hashed (FNV-1a by words); tests/bdj/native-kernels.test.ts
 * computes the same table with graphics.ts's TypeScript and expects the same number, so the two agree.
 */
#define ALPHA_TABLE_HASH 0xaa0dc865u

/* applyComposite as a reference of this file's own: the float product rounded once from its exact double. */
static uint32_t ref_composite(uint32_t rgb, float extra) {
  float a = (float)((double)(rgb >> 24) * (double)extra);
  int32_t i = a != a ? 0 : a >= 2147483647.0f ? INT32_MAX : a <= -2147483648.0f ? INT32_MIN : (int32_t)a;
  return ((uint32_t)i << 24) | (rgb & 0x00ffffffu);
}

/* alphaBlend as a reference of this file's own, in 64-bit signed arithmetic. */
static uint32_t ref_alpha_blend(uint32_t dest, uint32_t src) {
  int64_t as = src >> 24, ad = dest >> 24;
  if (as == 0) return dest;
  if (as == 255) return src;
  if (ad == 0) return src;
  int64_t r = (int64_t)((src >> 16) & 255) * as * 255, g = (int64_t)((src >> 8) & 255) * as * 255, b = (int64_t)(src & 255) * as * 255;
  ad = ad * (255 - as);
  as = as * 255 + ad;
  r = (r + (int64_t)((dest >> 16) & 255) * ad) / as;
  g = (g + (int64_t)((dest >> 8) & 255) * ad) / as;
  b = (b + (int64_t)(dest & 255) * ad) / as;
  r = r < 255 ? r : 255;
  g = g < 255 ? g : 255;
  b = b < 255 ? b : 255;
  ad = as / 255 < 255 ? as / 255 : 255;
  return (uint32_t)(ad << 24 | r << 16 | g << 8 | b);
}

/* The rows bdj_blend draws, as graphics.ts draws them, over `dst` and `src` (which may be the same) in this process. */
static void ref_blend(uint32_t *dst, int64_t dst_at, int64_t dst_step, const uint32_t *src, int64_t src_at, int64_t src_step, int64_t width, int64_t height, uint32_t op, float extra, uint32_t xor_value) {
  int flip = (op & BDJ_BLEND_FLIP_X) != 0;
  uint32_t kind = op & ~(uint32_t)BDJ_BLEND_FLIP_X;
  for (int64_t k = 0; k < height; k++) {
    for (int64_t i = 0; i < width; i++) {
      int64_t d = dst_at + k * dst_step + (flip ? width - 1 - i : i);
      uint32_t v = src[src_at + k * src_step + i];
      dst[d] = kind == BDJ_BLEND_XOR ? dst[d] ^ (xor_value ^ v) : kind == BDJ_BLEND_SRC ? ref_composite(v, extra) : ref_alpha_blend(dst[d], ref_composite(v, extra));
    }
  }
}

/*
 * The drawing kernels (bdj_blend, bdj_fill; draw.c) over int[]s laid out by hand at `first` with a class directory of
 * their own: every source alpha against every destination alpha under SRC_OVER and SRC for seven extra alphas (NaN, a
 * negative and one over 1 among them), hashed against the TypeScript's table; a back buffer drawn onto itself, rows
 * one above, on or below and columns one either side, under every flip, against this file's own reference; fills; and
 * forged arrays, operations and ranges, each refused with its code, the block as it was, in no time for a height of
 * 2^30, and no access of any call at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_drawing(uint32_t first) {
  enum { INTS_ID = 3, FLOATS_ID, BYTES_ID, TABLE_ID };
  uint32_t classes = first, class_chunk = first + 16;
  uint32_t end = (class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  const struct { uint32_t id, flags, element_bytes; } kinds[] = {
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4},
    {FLOATS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4},
    {BYTES_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 1},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t rec = bdj_class_record(kinds[k].id);
    set_word(rec + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(rec + BDJ_CLASS_ELEMENT_BYTES, kinds[k].element_bytes);
  }
  set_word(BDJ_HEAP_TOP, end);
  enum { N = 65536, W = 24, H = 10 };
  uint32_t src = bdj_alloc(16 + 4 * N), dst = bdj_alloc(16 + 4 * N), buf = bdj_alloc(16 + 4 * W * H);
  uint32_t floats = bdj_alloc(16 + 64), bytes = bdj_alloc(16 + 64), table = bdj_alloc(16 + 64), holder = bdj_alloc(16 + 256);
  const uint32_t made[][3] = {{src, INTS_ID, N}, {dst, INTS_ID, N}, {buf, INTS_ID, W * H}, {floats, FLOATS_ID, 16},
                              {bytes, BYTES_ID, 64}, {table, TABLE_ID, 16}, {holder, INTS_ID, 64}};
  for (unsigned k = 0; k < sizeof made / sizeof made[0]; k++) {
    if (made[k][0] == 0) fail("the drawing check's arrays could not be allocated", k);
    set_word(made[k][0] + BDJ_OBJECT_CLASS, made[k][1]);
    set_word(made[k][0] + BDJ_OBJECT_LENGTH, made[k][2]);
  }
  /* an int[] header with a length that fits, inside the holder's elements: no start bit */
  uint32_t forged = holder + 16 + 64;
  set_word(forged + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(forged + BDJ_OBJECT_LENGTH, 8);
  uint32_t top = word(BDJ_HEAP_TOP);
  uint32_t *srcp = (uint32_t *)(block + src + 16), *dstp = (uint32_t *)(block + dst + 16), *bufp = (uint32_t *)(block + buf + 16);
  uint32_t *initial = malloc(4 * N), *want = malloc(4 * N);
  if (initial == NULL || want == NULL) {
    fail("no memory for the drawing check", 0);
    return;
  }

  /* the alpha table, its colours from the generator the TypeScript test uses */
  uint32_t x = 20261215;
  for (uint32_t i = 0; i < N; i++) {
    x = x * 1664525u + 1013904223u;
    srcp[i] = (i & 255u) << 24 | x >> 8;
    x = x * 1664525u + 1013904223u;
    initial[i] = (i >> 8) << 24 | x >> 8;
  }
  static const uint32_t extra_bits[] = {0x3f800000u, 0, 0x3f000000u, 0x3f7fffffu, 0x7fc00000u, 0xbf800000u, 0x40400000u};
  uint32_t h = 0x811c9dc5u;
  unsigned wrong = 0;
  for (unsigned e = 0; e < sizeof extra_bits / sizeof extra_bits[0]; e++) {
    for (unsigned o = 0; o < 2; o++) {
      uint32_t op = o == 0 ? BDJ_BLEND_SRC_OVER : BDJ_BLEND_SRC;
      memcpy(dstp, initial, 4 * N);
      memcpy(want, initial, 4 * N);
      if (bdj_blend(dst, 0, 256, src, 0, 256, 256, 256, op, extra_bits[e], 0) != BDJ_KERNEL_OK) fail("a blend of the alpha table was refused", e);
      ref_blend(want, 0, 256, srcp, 0, 256, 256, 256, op, bits_float(extra_bits[e]), 0);
      for (uint32_t i = 0; i < N; i++) {
        if (dstp[i] != want[i]) wrong++;
        h = (h ^ dstp[i]) * 0x01000193u;
      }
    }
  }
  if (wrong != 0) fail("the alpha table differs from this file's reference", wrong);
  if (h != ALPHA_TABLE_HASH) fail("the alpha table's hash is not the TypeScript's", h);

  /* a back buffer drawn onto itself */
  unsigned aliased = 0;
  for (int d_row = -1; d_row <= 1; d_row++) {
    for (int d_col = -1; d_col <= 1; d_col++) {
      for (unsigned flips = 0; flips < 4; flips++) {
        for (uint32_t op = BDJ_BLEND_SRC; op <= BDJ_BLEND_XOR; op++) {
          for (uint32_t i = 0; i < W * H; i++) {
            x = x * 1664525u + 1013904223u;
            uint32_t a = (x >> 30) == 0 ? 0 : (x >> 30) == 1 ? 255 : (x >> 22) & 255;
            bufp[i] = want[i] = a << 24 | (x & 0xffffffu);
          }
          int flip_y = (flips & 2) != 0;
          int32_t width = W - 8, height = H - 4, src_at = 2 * W + 3;
          int32_t dst_at = (flip_y ? 2 + d_row + height - 1 : 2 + d_row) * W + 3 + d_col, dst_step = flip_y ? -W : W;
          uint32_t full = op | ((flips & 1) ? BDJ_BLEND_FLIP_X : 0);
          if (bdj_blend(buf, dst_at, dst_step, buf, src_at, W, width, height, full, 0x3f000000u, (int32_t)0x5a5a5a5au) != BDJ_KERNEL_OK) fail("a blend onto itself was refused", aliased);
          ref_blend(want, dst_at, dst_step, want, src_at, W, width, height, full, 0.5f, 0x5a5a5a5au);
          if (memcmp(bufp, want, 4 * W * H) != 0) fail("a back buffer drawn onto itself differs from the reference", aliased);
          aliased++;
        }
      }
    }
  }

  /* fills */
  for (uint32_t op = BDJ_BLEND_SRC; op <= BDJ_BLEND_XOR; op++) {
    memcpy(want, bufp, 4 * W * H);
    uint32_t colour = 0x80402010u + op;
    if (bdj_fill(buf, 5, 100, op, (int32_t)colour) != BDJ_KERNEL_OK) fail("a fill was refused", op);
    for (uint32_t i = 5; i < 105; i++) want[i] = op == BDJ_BLEND_SRC ? colour : op == BDJ_BLEND_XOR ? want[i] ^ colour : ref_alpha_blend(want[i], colour);
    if (memcmp(bufp, want, 4 * W * H) != 0) fail("a fill differs from the reference", op);
  }

  /* forged arguments (struct draw_case) */
  /* (kept static: the table is larger than a frame may be) */
  static struct draw_case cases[48];
  unsigned n = 0;
  cases[n++] = (struct draw_case){0, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf, 0, 0, 0, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){forged, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf, 0, 0, forged, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){floats, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf, 0, 0, floats, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){bytes, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){table, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){top, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf, 0, 0, top + 8, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf + 8, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf + 4, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){BDJ_STREAM_ARENA, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){first - 8, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, 1, 1, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, 1, 1, 1, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_FLIP_X, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC | 0x80000000u, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, -1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, 1, -1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, -1, 0, buf, 0, 0, 1, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, W * H - 4, 0, buf, 0, 0, 5, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, INT32_MAX, 0, buf, 0, 0, 2, 1, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 0x40000000, buf, 0, 1, 1, 5, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 1, buf, 0, 0x40000000, 1, 5, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 8, INT32_MAX, buf, 0, 1, 1, 3, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 10, -4, buf, 0, 1, 1, 4, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 10, INT32_MIN, buf, 0, 1, 1, 2, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 1, buf, 0, 1, 1, 1 << 30, BDJ_BLEND_SRC_OVER, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 1, buf, 0, 1, 1, INT32_MAX, BDJ_BLEND_XOR, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 0, buf, 0, 0, 1, 1 << 30, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, 0, 3, buf, 0, 4, 4, 2, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, 0, 4, buf, 8, -3, 4, 2, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){floats, 0, 0, 0, 0, 0, 1, -9, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){forged, 0, 0, 0, 0, 0, 1, -9, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct draw_case){buf, 0, 0, 0, 0, 0, 1, -9, BDJ_BLEND_SRC | BDJ_BLEND_FLIP_X, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct draw_case){buf, -1, 0, 0, 0, 0, 1, -9, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, 0, 0, 0, 0, 0, -1, -9, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct draw_case){buf, INT32_MAX, 0, 0, 0, 0, 2, -9, BDJ_BLEND_SRC, BDJ_KERNEL_BAD_RANGE};
  const unsigned CASES = n;
  uint32_t before = block_hash(BDJ_HEAP_HEADER_BYTES, top);
  uint8_t area[BDJ_RESULT_BYTES];
  memcpy(area, block + BDJ_HEAP_RESULT, sizeof area);
  unsigned refused = 0;
  for (unsigned k = 0; k < CASES; k++) {
    bdj_trace_max = 0;
    int32_t c = cases[k].height == -9 ? bdj_fill(cases[k].dst, cases[k].dst_at, cases[k].width, cases[k].op, 0)
                                       : bdj_blend(cases[k].dst, cases[k].dst_at, cases[k].dst_step, cases[k].src, cases[k].src_at, cases[k].src_step, cases[k].width,
                                                   cases[k].height, cases[k].op, 0x3f800000u, 0);
    if (bdj_trace_max >= top) fail("a drawing kernel read or wrote at or past the top", k);
    if (c != cases[k].code) fail("a drawing kernel handed a forged argument answered the wrong code", k);
    else if (memcmp(area, block + BDJ_HEAP_RESULT, sizeof area) != 0) fail("a refused drawing kernel wrote the result area", k);
    else refused++;
  }
  if (block_hash(BDJ_HEAP_HEADER_BYTES, top) != before) fail("a refused drawing kernel changed the block", 0);
  if (failures == 0) {
    printf("native-check: drawing: the alpha table (every source alpha against every destination alpha, 7 extra alphas, SRC and SRC_OVER) hashes as the TypeScript's; %u back buffers drawn onto themselves and 3 fills as the reference; %u forged arrays, operations and ranges refused with their codes, the block unchanged, no access at or past the top\n", aliased, refused);
  }
  free(initial);
  free(want);
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* One forged call of check_plane: bdj_plane_copy(plane, pw, ph, src, 64, x0, y0, x1, y1) and the code it must answer. */
struct plane_case { uint32_t *plane; int32_t pw, ph; uint32_t src; int32_t x0, y0, x1, y1, code; };

/* check_plane's generator, and a pixel from it whose alpha is often 0 or 255. */
static uint32_t plane_seed;
static uint32_t plane_next(void) {
  plane_seed = plane_seed * 1664525u + 1013904223u;
  return plane_seed;
}
static uint32_t plane_pixel(void) {
  uint32_t a = plane_next();
  uint32_t alpha = (a >> 30) == 0 ? 0u : (a >> 30) == 1 ? 255u : (a >> 22) & 255u;
  return alpha << 24 | (plane_next() >> 8);
}

/* graphics-plane.ts GraphicsPlaneWriter.draw's copy restated (the rectangle clipped already): rows y0..y1 of `src`
 * (length `length`), `stride` apart, into `plane` (`width` wide) until a row leaves `src`; the opaque change. */
static int64_t ref_plane_copy(uint32_t *plane, int32_t width, const uint32_t *src, int64_t length, int32_t stride, int32_t x0, int32_t y0, int32_t x1, int32_t y1) {
  int64_t n = (int64_t)x1 - x0 + 1, opaque = 0;
  for (int64_t y = y0; y <= y1; y++) {
    int64_t s = y * stride + x0;
    if (s < 0 || s + n > length) break;
    for (int64_t i = 0; i < n; i++) {
      uint32_t v = src[s + i], was = plane[y * width + x0 + i];
      if (((v ^ was) >> 24) != 0) opaque += ((v >> 24) != 0) - ((was >> 24) != 0);
      plane[y * width + x0 + i] = v;
    }
  }
  return opaque;
}

/*
 * The plane copy (bdj_plane_copy; plane.c) into a 1920 x 1080 plane in this process's own memory, as a native host's
 * is, from int[]s laid out by hand at `first`: 300 seeded rectangles and strides (the whole of a back buffer, sources
 * too short for every row, negative strides, alphas gained and lost) against this file's restatement of
 * graphics-plane.ts's loop, pixels and opaque count alike, and strides at an int's limits of either sign; then
 * rectangles past the plane, coordinates and sizes at an int's limits, forged and wrong arrays, and a null, misaligned,
 * empty plane or one near the top of the address space whose pixels would pass its end, each refused with its code
 * (before any pixel of the plane is touched), the plane, the block and the result area as they were. No call reads at
 * or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_plane(uint32_t first) {
  enum { INTS_ID = 3, FLOATS_ID, TABLE_ID };
  enum { PW = 1920, PH = 1080, BW = 640, BH = 360 };
  uint32_t classes = first, class_chunk = first + 16;
  uint32_t end = (class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  const struct { uint32_t id, flags; } kinds[] = {
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY},
    {FLOATS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t rec = bdj_class_record(kinds[k].id);
    set_word(rec + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(rec + BDJ_CLASS_ELEMENT_BYTES, 4);
  }
  set_word(BDJ_HEAP_TOP, end);
  /* back buffers: a whole one of BW x BH, and shorter ones the rows run past */
  static const uint32_t lengths[] = {BW * BH, 100000, 20000, 3000, 500, 0};
  enum { BUFFERS = sizeof lengths / sizeof lengths[0] };
  uint32_t bufs[BUFFERS];
  for (unsigned k = 0; k < BUFFERS; k++) {
    bufs[k] = bdj_alloc(16 + 4 * lengths[k]);
    if (bufs[k] == 0) {
      fail("the plane check's arrays could not be allocated", k);
      return;
    }
    set_word(bufs[k] + BDJ_OBJECT_CLASS, INTS_ID);
    set_word(bufs[k] + BDJ_OBJECT_LENGTH, lengths[k]);
  }
  uint32_t floats = bdj_alloc(16 + 64), table = bdj_alloc(16 + 64), holder = bdj_alloc(16 + 256);
  set_word(floats + BDJ_OBJECT_CLASS, FLOATS_ID);
  set_word(floats + BDJ_OBJECT_LENGTH, 16);
  set_word(table + BDJ_OBJECT_CLASS, TABLE_ID);
  set_word(table + BDJ_OBJECT_LENGTH, 16);
  set_word(holder + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(holder + BDJ_OBJECT_LENGTH, 64);
  uint32_t forged = holder + 16 + 64;
  set_word(forged + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(forged + BDJ_OBJECT_LENGTH, 8);
  uint32_t top = word(BDJ_HEAP_TOP);
  uint32_t *plane = malloc(4u * PW * PH), *want = malloc(4u * PW * PH);
  if (plane == NULL || want == NULL) {
    fail("no memory for the plane check", 0);
    return;
  }
  plane_seed = 20261216;
  for (uint32_t i = 0; i < PW * PH; i++) plane[i] = want[i] = (i % 3 == 0) ? plane_pixel() : 0;
  unsigned calls = 0, cut = 0, negative = 0, gained = 0, lost = 0, whole = 0;
  for (unsigned k = 0; k < 300; k++) {
    unsigned b;
    int32_t stride, x0, y0, x1, y1;
    unsigned shape = (plane_next() >> 8) % 10;
    if (k < 3 || shape == 0) {
      b = 0;
      stride = BW;
      x0 = 0, y0 = 0, x1 = BW - 1, y1 = BH - 1;
      whole++;
    } else {
      /* half the time the whole back buffer, else a shorter one */
      b = (plane_next() >> 31) == 0 ? 0 : 1 + (plane_next() >> 8) % (BUFFERS - 1);
      x0 = (int32_t)((plane_next() >> 8) % PW);
      y0 = (int32_t)((plane_next() >> 8) % PH);
      x1 = x0 + (int32_t)((plane_next() >> 8) % 200);
      y1 = y0 + (int32_t)((plane_next() >> 8) % 60);
      if (x1 >= PW) x1 = PW - 1;
      if (y1 >= PH) y1 = PH - 1;
      uint32_t x = plane_next();
      stride = shape == 1 ? -(int32_t)(1 + (x >> 8) % PW) : shape == 2 ? (int32_t)((x >> 8) % 400) : x1 + 1 + (int32_t)((x >> 8) % 100);
      if (stride < 0) negative++;
    }
    uint32_t *srcp = (uint32_t *)(block + bufs[b] + 16);
    for (uint32_t i = 0; i < lengths[b]; i += 1 + (plane_next() >> 29)) srcp[i] = plane_pixel();
    int64_t opaque = ref_plane_copy(want, PW, srcp, lengths[b], stride, x0, y0, x1, y1);
    for (int64_t y = y0; y <= y1; y++) {
      int64_t s = y * stride + x0;
      if (s < 0 || s + (x1 - x0 + 1) > (int64_t)lengths[b]) {
        cut++;
        break;
      }
    }
    set_word(BDJ_HEAP_RESULT + BDJ_RESULT_COUNT, 0xdeadbeefu);
    bdj_trace_max = 0;
    if (bdj_plane_copy(plane, PW, PH, bufs[b], stride, x0, y0, x1, y1) != BDJ_KERNEL_OK) fail("a plane copy was refused", k);
    if (bdj_trace_max >= top) fail("a plane copy read at or past the top", k);
    if ((int32_t)word(BDJ_HEAP_RESULT + BDJ_RESULT_COUNT) != (int32_t)opaque) fail("a plane copy's opaque count differs from the reference", k);
    if (memcmp(plane, want, 4u * PW * PH) != 0) fail("a plane copy's pixels differ from the reference", k);
    if (opaque > 0) gained++;
    if (opaque < 0) lost++;
    calls++;
  }
  if (cut < 3 || negative < 3 || gained < 3 || lost < 3 || whole < 3) fail("too few plane copies of some kind to mean anything", cut);
  /* strides at the limits of an int, either sign: the 64-bit row offsets leave the source after a row or none, as the
   * TypeScript loop stops; rectangles at the plane's corners and its whole */
  static const int32_t huge_strides[] = {INT32_MAX, INT32_MIN, INT32_MAX - 1, -INT32_MAX, INT32_MIN + 1, 1 << 30, -(1 << 30)};
  static const int32_t huge_rects[][4] = {{0, 0, PW - 1, PH - 1}, {0, 0, 0, 1}, {PW - 1, PH - 1, PW - 1, PH - 1}, {0, 1, BW - 1, 2}, {PW - 1, 0, PW - 1, PH - 1}};
  unsigned huge = 0;
  for (unsigned i = 0; i < sizeof huge_strides / sizeof huge_strides[0]; i++) {
    for (unsigned j = 0; j < sizeof huge_rects / sizeof huge_rects[0]; j++) {
      const int32_t *r = huge_rects[j];
      uint32_t *srcp = (uint32_t *)(block + bufs[0] + 16);
      for (uint32_t e = 0; e < lengths[0]; e += 1 + (plane_next() >> 29)) srcp[e] = plane_pixel();
      int64_t opaque = ref_plane_copy(want, PW, srcp, lengths[0], huge_strides[i], r[0], r[1], r[2], r[3]);
      set_word(BDJ_HEAP_RESULT + BDJ_RESULT_COUNT, 0xdeadbeefu);
      bdj_trace_max = 0;
      if (bdj_plane_copy(plane, PW, PH, bufs[0], huge_strides[i], r[0], r[1], r[2], r[3]) != BDJ_KERNEL_OK) fail("a plane copy with a huge stride was refused", i * 8 + j);
      if (bdj_trace_max >= top) fail("a plane copy with a huge stride read at or past the top", i * 8 + j);
      if ((int32_t)word(BDJ_HEAP_RESULT + BDJ_RESULT_COUNT) != (int32_t)opaque) fail("a plane copy with a huge stride counted otherwise than the reference", i * 8 + j);
      if (memcmp(plane, want, 4u * PW * PH) != 0) fail("a plane copy with a huge stride left other pixels than the reference", i * 8 + j);
      huge++;
    }
  }
  /* refusals (the table static: it is larger than a frame may be) */
  static struct plane_case cases[48];
  unsigned n = 0;
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, 0, PW, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, 0, 0, PH, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], -1, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, -1, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 5, 0, 4, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, 5, 0, 4, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], INT32_MAX, 0, INT32_MAX, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){NULL, PW, PH, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){(uint32_t *)((uint8_t *)plane + 2), PW, PH, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, 0, PH, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, -1, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, 0, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, forged, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, floats, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, table, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0] + 4, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0] + 8, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, top, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, 0xfffffff8u, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct plane_case){plane, PW, PH, BDJ_STREAM_ARENA, 0, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  /* planes near the top of the address space, whose pixels would pass its end: refused before any is touched (a
   * dereference of these would fault, not merely differ) */
  uint32_t *near_top = (uint32_t *)(uintptr_t)(UINTPTR_MAX - 4095u), *last_word = (uint32_t *)(uintptr_t)(UINTPTR_MAX - 3u);
  cases[n++] = (struct plane_case){near_top, PW, PH, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){near_top, 1025, 1, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){near_top, 1, 1025, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){last_word, 1, 2, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){last_word, 2, 1, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){near_top, INT32_MAX, INT32_MAX, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){last_word, INT32_MAX, 1, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){(uint32_t *)(uintptr_t)(UINTPTR_MAX & ~(uintptr_t)3 & ~(uintptr_t)0xffff), PW, PH, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){(uint32_t *)(uintptr_t)(UINTPTR_MAX - 1u), 1, 1, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  /* sizes and coordinates at an int's limits */
  cases[n++] = (struct plane_case){plane, INT32_MIN, PH, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, INT32_MIN, bufs[0], 0, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], INT32_MIN, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, INT32_MIN, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, 0, INT32_MAX, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, 0, 0, INT32_MAX, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], INT32_MIN, INT32_MIN, INT32_MAX, INT32_MAX, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], INT32_MAX, INT32_MAX, INT32_MIN, INT32_MIN, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, PW, PH, bufs[0], 0, INT32_MAX, 0, INT32_MAX, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct plane_case){plane, INT32_MAX, INT32_MAX, bufs[0], INT32_MIN, 0, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  if (n > sizeof cases / sizeof cases[0]) {
    fail("the plane check's case table overflowed", n);
    return;
  }
  const unsigned CASES = n;
  uint32_t before = block_hash(BDJ_HEAP_HEADER_BYTES, top);
  uint8_t area[BDJ_RESULT_BYTES];
  memcpy(area, block + BDJ_HEAP_RESULT, sizeof area);
  unsigned refused = 0;
  for (unsigned k = 0; k < CASES; k++) {
    bdj_trace_max = 0;
    int32_t c = bdj_plane_copy(cases[k].plane, cases[k].pw, cases[k].ph, cases[k].src, 64, cases[k].x0, cases[k].y0, cases[k].x1, cases[k].y1);
    if (bdj_trace_max >= top) fail("a refused plane copy read at or past the top", k);
    if (c != cases[k].code) fail("a plane copy handed a forged argument answered the wrong code", k);
    else if (memcmp(area, block + BDJ_HEAP_RESULT, sizeof area) != 0) fail("a refused plane copy wrote the result area", k);
    else if (memcmp(plane, want, 4u * PW * PH) != 0) fail("a refused plane copy wrote the plane", k);
    else refused++;
  }
  if (block_hash(BDJ_HEAP_HEADER_BYTES, top) != before) fail("a refused plane copy changed the block", 0);
  if (failures == 0) {
    printf("native-check: plane copy: %u seeded rectangles into a %u x %u plane as graphics-plane.ts's loop (%u cut short, %u with a negative stride, %u gaining and %u losing opaque pixels) and %u with strides at an int's limits, pixels and counts alike; %u forged planes (near the top of the address space among them), rectangles, sizes and arrays refused with their codes, the plane, the block and the result area unchanged, no access at or past the top\n",
           calls, PW, PH, cut, negative, gained, lost, huge, refused);
  }
  free(plane);
  free(want);
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* One forged call of check_pixels: which export (0 direct, 1 indexed, 2 PNG row), its arguments in the order the
 * comments above each group of cases give, and the code it must answer. */
struct pixels_case { unsigned which; uint32_t a; int32_t b; uint32_t c; int32_t d, e; uint32_t f; int32_t g; uint32_t h; int32_t code; };

/* DirectColorModel.getRGB's sRGB, unpremultiplied, eight-bit case as this file's own reference: the component masks
 * 0xff << shift, each masked and shifted down (in 64 bits), alpha 255 without an alpha component. */
static uint32_t ref_direct(uint32_t p, const unsigned shift[4], int alpha) {
  uint64_t v = p, out = 0;
  for (unsigned k = 0; k < 3; k++) out |= ((v & ((uint64_t)0xff << shift[k])) >> shift[k]) << (16 - 8 * k);
  out |= (alpha ? (v & ((uint64_t)0xff << shift[3])) >> shift[3] : 255u) << 24;
  return (uint32_t)out;
}

/*
 * The pixel kernels (bdj_pixels_direct, bdj_pixels_indexed, bdj_png_row; pixels.c) over arrays laid out by hand at
 * `first` with a class directory of their own: every arrangement of four byte components (and of three, with no alpha)
 * over int[] and byte[] pixels against this file's reference; tables with masks 0, 1, 255 and the table's last index;
 * PNG rows of each kind for several column steps, of either sign, and transparent colours; an int[] converted in place
 * one element either way, and a byte row copied into itself; and forged arrays (a boolean[] for a byte[] among them),
 * kinds, shifts, flags and ranges, each refused with its code, the block and the result area as they were, and no
 * access of any call at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_pixels(uint32_t first) {
  enum { INTS_ID = 3, FLOATS_ID, BYTES_ID, BOOLEANS_ID, TABLE_ID };
  uint32_t classes = first, class_chunk = first + 16;
  uint32_t end = (class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES + 7) & ~7u;
  uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  const struct { uint32_t id, flags, element_bytes; } kinds[] = {
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4},
    {FLOATS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4},
    {BYTES_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 1},
    {BOOLEANS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_BOOLEAN_ARRAY, 1},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t rec = bdj_class_record(kinds[k].id);
    set_word(rec + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(rec + BDJ_CLASS_ELEMENT_BYTES, kinds[k].element_bytes);
  }
  set_word(BDJ_HEAP_TOP, end);
  enum { N = 4096, T = 300 };
  uint32_t ints = bdj_alloc(16 + 4 * N), out = bdj_alloc(16 + 4 * N), bytes = bdj_alloc(16 + 4 * N), table = bdj_alloc(16 + 4 * T);
  uint32_t floats = bdj_alloc(16 + 64), booleans = bdj_alloc(16 + 64), tobj = bdj_alloc(16 + 64), holder = bdj_alloc(16 + 256);
  const uint32_t made[][3] = {{ints, INTS_ID, N}, {out, INTS_ID, N}, {bytes, BYTES_ID, 4 * N}, {table, INTS_ID, T},
                              {floats, FLOATS_ID, 16}, {booleans, BOOLEANS_ID, 64}, {tobj, TABLE_ID, 16}, {holder, INTS_ID, 64}};
  for (unsigned k = 0; k < sizeof made / sizeof made[0]; k++) {
    if (made[k][0] == 0) fail("the pixel check's arrays could not be allocated", k);
    set_word(made[k][0] + BDJ_OBJECT_CLASS, made[k][1]);
    set_word(made[k][0] + BDJ_OBJECT_LENGTH, made[k][2]);
  }
  uint32_t forged = holder + 16 + 64;
  set_word(forged + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(forged + BDJ_OBJECT_LENGTH, 8);
  uint32_t top = word(BDJ_HEAP_TOP);
  uint32_t *intp = (uint32_t *)(block + ints + 16), *outp = (uint32_t *)(block + out + 16), *tablep = (uint32_t *)(block + table + 16);
  uint8_t *bytep = block + bytes + 16;
  uint32_t *want = malloc(4 * N);
  uint8_t *want8 = malloc(4 * N);
  if (want == NULL || want8 == NULL) {
    fail("no memory for the pixel check", 0);
    return;
  }
  uint32_t x = 20261216;
  for (uint32_t i = 0; i < N; i++) {
    x = x * 1664525u + 1013904223u;
    intp[i] = x;
  }
  for (uint32_t i = 0; i < 4 * N; i++) {
    x = x * 1664525u + 1013904223u;
    bytep[i] = (uint8_t)(x >> 24);
  }
  for (uint32_t i = 0; i < T; i++) {
    x = x * 1664525u + 1013904223u;
    tablep[i] = x;
  }

  /* every arrangement of the components at the four byte places: alpha at the place left, or no alpha */
  unsigned arrangements = 0;
  for (unsigned r = 0; r < 4; r++) {
    for (unsigned g = 0; g < 4; g++) {
      for (unsigned b = 0; b < 4; b++) {
        if (r == g || r == b || g == b) continue;
        unsigned shift[4] = {8 * r, 8 * g, 8 * b, 8 * (6 - r - g - b)};
        for (int alpha = 0; alpha <= 1; alpha++) {
          uint32_t shifts = shift[0] | shift[1] << 8 | shift[2] << 16 | (alpha ? shift[3] : (uint32_t)BDJ_PIXELS_NO_ALPHA) << 24;
          for (unsigned src_bytes = 0; src_bytes <= 1; src_bytes++) {
            memset(outp, 0x5a, 4 * N);
            int32_t c = bdj_pixels_direct(out, 7, src_bytes ? bytes : ints, 5, N - 7, shifts, src_bytes ? BDJ_PIXELS_BYTES : 0);
            if (c != BDJ_KERNEL_OK) fail("a direct conversion was refused", arrangements);
            for (uint32_t i = 0; i < N; i++) {
              uint32_t w = i < 7 ? 0x5a5a5a5au : ref_direct(src_bytes ? bytep[i - 2] : intp[i - 2], shift, alpha);
              if (outp[i] != w) {
                fail("a direct conversion differs from the reference", arrangements);
                break;
              }
            }
            arrangements++;
          }
        }
      }
    }
  }
  /* shifts that are not byte places: 1, 4, 13 and 24 */
  {
    unsigned shift[4] = {13, 4, 1, 24};
    if (bdj_pixels_direct(out, 0, ints, 0, N, 13 | 4 << 8 | 1 << 16 | 24u << 24, 0) != BDJ_KERNEL_OK) fail("a direct conversion at odd places was refused", 0);
    for (uint32_t i = 0; i < N; i++) {
      if (outp[i] != ref_direct(intp[i], shift, 1)) {
        fail("a direct conversion at odd places differs from the reference", i);
        break;
      }
    }
  }

  /* tables */
  static const int32_t masks[] = {0, 1, 255, T - 1};
  for (unsigned k = 0; k < 4; k++) {
    for (unsigned src_bytes = 0; src_bytes <= 1; src_bytes++) {
      if (bdj_pixels_indexed(out, 0, src_bytes ? bytes : ints, 3, N - 3, table, masks[k], src_bytes ? BDJ_PIXELS_BYTES : 0) != BDJ_KERNEL_OK) fail("a table conversion was refused", k);
      for (uint32_t i = 0; i < N - 3; i++) {
        uint32_t p = src_bytes ? bytep[i + 3] : intp[i + 3];
        if (outp[i] != tablep[p & (uint32_t)masks[k]]) {
          fail("a table conversion differs from the reference", k);
          break;
        }
      }
    }
  }

  /* an int[] converted in place, one element either way, and through a table that is the array itself */
  unsigned in_place = 0;
  for (int shift_by = -1; shift_by <= 1; shift_by++) {
    for (unsigned which = 0; which < 2; which++) {
      for (uint32_t i = 0; i < N; i++) {
        x = x * 1664525u + 1013904223u;
        intp[i] = want[i] = x;
      }
      int32_t dst_at = 2 + shift_by, src_at = 2, count = 200;
      int32_t c = which == 0 ? bdj_pixels_direct(ints, dst_at, ints, src_at, count, 16 | 8 << 8 | 0 << 16 | 24u << 24, 0)
                             : bdj_pixels_indexed(ints, dst_at, ints, src_at, count, ints, 255, 0);
      if (c != BDJ_KERNEL_OK) fail("a conversion in place was refused", in_place);
      static const unsigned argb[4] = {16, 8, 0, 24};
      for (int32_t k = 0; k < count; k++) want[dst_at + k] = which == 0 ? ref_direct(want[src_at + k], argb, 1) : want[want[src_at + k] & 255u];
      if (memcmp(intp, want, 4 * N) != 0) fail("a conversion in place differs from the reference", in_place);
      in_place++;
    }
  }

  /* PNG rows */
  unsigned rows = 0;
  static const int32_t incs[] = {1, 2, 4, 8, -1, -3, 0};
  for (unsigned kind = 0; kind < 3; kind++) {
    uint32_t k_id = kind == 0 ? BDJ_PNG_ROW_RGBA : kind == 1 ? BDJ_PNG_ROW_RGB : BDJ_PNG_ROW_BYTES;
    uint32_t step = kind == 0 ? 4 : kind == 1 ? 3 : 1;
    for (unsigned j = 0; j < sizeof incs / sizeof incs[0]; j++) {
      for (unsigned t = 0; t < 3; t++) {
        int32_t inc = incs[j], count = 300, spos = 5;
        int32_t at = inc < 0 ? 1000 : 3;
        /* the transparent colour: none, 0, or the colour of the row's third pixel */
        uint32_t s3 = (uint32_t)spos + 2 * step;
        int32_t transparent = t == 0 ? -1 : t == 1 ? 0 : (int32_t)((uint32_t)bytep[s3] << 16 | (uint32_t)bytep[s3 + 1] << 8 | bytep[s3 + 2]);
        if (kind == 2) {
          /* into itself: the row's bytes copied forward or back over themselves */
          memcpy(want8, bytep, 4 * N);
          for (int32_t k = 0; k < count; k++) want8[at + k * inc] = want8[spos + k];
          if (bdj_png_row(k_id, bytes, spos, bytes, at, inc, count, transparent) != BDJ_KERNEL_OK) fail("a byte row was refused", rows);
          if (memcmp(bytep, want8, 4 * N) != 0) fail("a byte row copied into itself differs from the reference", rows);
        } else {
          memcpy(want, outp, 4 * N);
          for (int32_t k = 0; k < count; k++) {
            const uint8_t *q = bytep + spos + (uint32_t)k * step;
            uint32_t v = kind == 0 ? (uint32_t)q[3] << 24 | (uint32_t)q[0] << 16 | (uint32_t)q[1] << 8 | q[2] : (uint32_t)q[0] << 16 | (uint32_t)q[1] << 8 | q[2];
            if (kind == 1 && v != (uint32_t)transparent) v |= 0xff000000u;
            want[at + k * inc] = v;
          }
          if (bdj_png_row(k_id, bytes, spos, out, at, inc, count, transparent) != BDJ_KERNEL_OK) fail("a PNG row was refused", rows);
          if (memcmp(outp, want, 4 * N) != 0) fail("a PNG row differs from the reference", rows);
        }
        rows++;
      }
    }
  }

  /* forged arguments (struct pixels_case) */
  static struct pixels_case cases[80];
  unsigned n = 0;
  const uint32_t ARGB = 16 | 8 << 8 | 0 << 16 | 24u << 24;
  /* bdj_pixels_direct(dst, dst_at, src, src_at, count, shifts, flags) as {0, a, b, c, d, e, f, -, h} */
  cases[n++] = (struct pixels_case){0, 0, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, 0, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, floats, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, floats, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, bytes, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, bytes, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, ARGB, 0, BDJ_PIXELS_BYTES, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, booleans, 0, 1, ARGB, 0, BDJ_PIXELS_BYTES, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, forged, 0, 1, ARGB, 0, BDJ_PIXELS_BYTES, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, tobj, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, top, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out + 8, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, BDJ_STREAM_ARENA, 0, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, ARGB, 0, 2, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, 25, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, 25u << 8, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, 25u << 16, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, 25u << 24, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, 254u << 24, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, 1, 255u, 0, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){0, out, -1, ints, 0, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, 0, ints, -1, 1, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, -1, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, 1, ints, 0, N, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 1, N, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, INT32_MAX, ints, 0, 2, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, 0, ints, 0, INT32_MAX, ARGB, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){0, out, 0, bytes, 0, N + 1, ARGB, 0, BDJ_PIXELS_BYTES, BDJ_KERNEL_BAD_RANGE};
  /* bdj_pixels_indexed(dst, dst_at, src, src_at, count, table, mask, flags) as {1, a, b, c, d, e, f, g, h} */
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, floats, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, bytes, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, 0, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, tobj, 0, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){1, out, 0, booleans, 0, 1, table, 0, BDJ_PIXELS_BYTES, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, table, -1, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, table, T, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, table, INT32_MAX, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, table, INT32_MIN, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, INT32_MAX, table, 0, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){1, out, 0, ints, 0, 1, table, 0, 0x100, BDJ_KERNEL_BAD_ARGUMENT};
  /* bdj_png_row(kind, row, spos, out, at, col_inc, count, 0) as {2, kind, spos, row, at, col_inc, out, count} */
  const uint32_t RGBA = BDJ_PNG_ROW_RGBA, RGB = BDJ_PNG_ROW_RGB, BYTES = BDJ_PNG_ROW_BYTES;
  cases[n++] = (struct pixels_case){2, 0, 0, bytes, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){2, 134, 0, bytes, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){2, RGBA | 0x100u, 0, bytes, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){2, 0, 0, 0, 0, 1, 0, 1, 0, BDJ_KERNEL_BAD_ARGUMENT};
  cases[n++] = (struct pixels_case){2, RGBA, 0, bytes, 0, 1, bytes, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, BYTES, 0, bytes, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, BYTES, 0, bytes, 0, 1, booleans, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, BYTES, 0, bytes, 0, 1, forged, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, floats, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, out, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, forged, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, booleans, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, 0, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 0, 1, floats, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 0, 1, top, 1, 0, BDJ_KERNEL_BAD_ARRAY};
  cases[n++] = (struct pixels_case){2, RGB, -1, bytes, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 0, 1, out, -1, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 0, 1, out, INT32_MIN, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGBA, 1, bytes, 0, 1, out, N, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGBA, 0, bytes, 0, 0, out, INT32_MAX, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, INT32_MAX, bytes, 0, 1, out, 1, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, -1, 1, out, 1, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, N, 1, out, 1, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 0, 2, out, 2049, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 10, -1, out, 12, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, 0, INT32_MAX, out, 2, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, RGB, 0, bytes, N - 1, INT32_MIN, out, 2, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, BYTES, 0, bytes, 0, 0x40000000, bytes, 5, 0, BDJ_KERNEL_BAD_RANGE};
  cases[n++] = (struct pixels_case){2, BYTES, 0, bytes, INT32_MAX, 1, bytes, 2, 0, BDJ_KERNEL_BAD_RANGE};
  const unsigned CASES = n;
  uint32_t before = block_hash(BDJ_HEAP_HEADER_BYTES, top);
  uint8_t area[BDJ_RESULT_BYTES];
  memcpy(area, block + BDJ_HEAP_RESULT, sizeof area);
  unsigned refused = 0;
  for (unsigned k = 0; k < CASES; k++) {
    const struct pixels_case *q = &cases[k];
    bdj_trace_max = 0;
    int32_t c = q->which == 0 ? bdj_pixels_direct(q->a, q->b, q->c, q->d, q->e, q->f, q->h)
              : q->which == 1 ? bdj_pixels_indexed(q->a, q->b, q->c, q->d, q->e, q->f, q->g, q->h)
                              : bdj_png_row(q->a, q->c, q->b, q->f, q->d, q->e, q->g, 0);
    if (bdj_trace_max >= top) fail("a pixel kernel read or wrote at or past the top", k);
    if (c != q->code) fail("a pixel kernel handed a forged argument answered the wrong code", k);
    else if (memcmp(area, block + BDJ_HEAP_RESULT, sizeof area) != 0) fail("a refused pixel kernel wrote the result area", k);
    else refused++;
  }
  if (block_hash(BDJ_HEAP_HEADER_BYTES, top) != before) fail("a refused pixel kernel changed the block", 0);
  if (failures == 0) {
    printf("native-check: pixels: %u direct conversions (every arrangement of byte components, int[] and byte[]) and the odd places, 8 table conversions, %u conversions in place and %u PNG rows (one into itself for each byte row) as the reference; %u forged arrays, kinds, shifts and ranges refused with their codes, the block unchanged, no access at or past the top\n", arrangements, in_place, rows, refused);
  }
  free(want);
  free(want8);
  memcpy(block, header, sizeof header);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* One run of check_small_c_calls: the call (an index of its calls), its five locals, a word forged for the run (a
 * stand-in and a byte offset, with the value), the callee's parameter table (a stand-in, or 0), how it must end and the
 * value it must answer. */
typedef struct {
  uint32_t k, local[5], forge_obj, forge_off, forge_value, table, end, want;
} s_small;

/* Stand-ins in check_small_c_calls' runs for what it allocates, resolved when a run starts. */
enum { U_S = 0xf2000001u, U_CHARS, U_INTS, U_BYTES, U_FLOATS, U_SHA, U_SUB, U_STATE, U_W, U_PLAIN, U_TAIL, U_TOP_8, U_LOW, U_TABLE, U_OTHER_TABLE, U_S_MID, U_NUM, U_DIGITS, U_LONG, U_LONG_DIGITS };

/*
 * The C calls of the class library's small routines (calls.c), each through a caller laid out by hand whose five
 * locals are the call's arguments: HashMap.tableSizeFor, lowerCaseHashCode, Attributes.Name.isValid,
 * UnixFileSystem.normalize, Integer.parseInt, BigInteger's mulAdd, addOne and destructiveMulAdd, b2iBig and
 * SHA.implCompress0 (through its parameter table). (A null receiver is the loop's own NullPointerException, before
 * any C call.) With good arguments each finishes with its answer; with forged ones
 * each is left to TypeScript (EXIT_CALL at the callee, the objects and the top as they were): a String that is null, a
 * char[], no live object, past the top, misaligned or below the objects, whose fields lie past the top, whose value is
 * no char[] or has a forged length; a path with a doubled or a trailing '/'; a radix outside 2 to 36, a char that is no
 * digit of the radix, a lone sign, a value past the int's (radixes 8, 10, 16 and 36 and both letter cases finish);
 * arrays of the wrong kind (a byte[] or a float[] for an int[], an int[] for a byte[]), with a forged length, past the
 * top; indexes and lengths outside the arrays; an empty array for destructiveMulAdd; a length not of whole words; a
 * SHA receiver of a subclass or another class, a state or W too short or of the wrong kind, a field offset in the
 * header, no parameter table or another call's. No access of any run is made at or past the top. The block is left as
 * it was.
 */
__attribute__((noinline)) static void check_small_c_calls(uint32_t first) {
  enum { STRING_ID = 3, CHARS_ID, INTS_ID, BYTES_ID, FLOATS_ID, SHA_ID, SUB_ID, PLAIN_ID, TABLE_ID, CALLER_ID, CHAR_ID, INT_ID };
  enum { I = 0x15 };
  static const struct { uint32_t call, nargs, instance, answers; } cases[] = {
    /* 0 */ {BDJ_C_CALL_TABLE_SIZE_FOR, 1, 0, 1},
    /* 1 */ {BDJ_C_CALL_LOWER_CASE_HASH, 1, 0, 1},
    /* 2 */ {BDJ_C_CALL_NAME_IS_VALID, 1, 0, 1},
    /* 3 */ {BDJ_C_CALL_NORMALIZE, 2, 1, 1},
    /* 4 */ {BDJ_C_CALL_PARSE_INT, 2, 0, 1},
    /* 5 */ {BDJ_C_CALL_BIG_MUL_ADD, 5, 0, 1},
    /* 6 */ {BDJ_C_CALL_BIG_ADD_ONE, 4, 0, 1},
    /* 7 */ {BDJ_C_CALL_BIG_DESTRUCTIVE_MUL_ADD, 3, 0, 0},
    /* 8 */ {BDJ_C_CALL_B2I_BIG, 5, 0, 0},
    /* 9 */ {BDJ_C_CALL_SHA_COMPRESS, 3, 1, 0},
  };
  /* "hello" as the chars' first two words, and the words that make it "12345", "-1234", "he//o", "hell/" */
  enum { D12 = 0x00320031, D34 = 0x00340033, NEG1 = 0x0031002d, SLASHES = 0x002f002f };
  static const s_small runs[] = {
    {0, {17}, 0, 0, 0, 0, FINISHED, 32},
    {0, {0x80000000u}, 0, 0, 0, 0, FINISHED, 0x40000000u},
    {0, {0}, 0, 0, 0, 0, FINISHED, 1},
    {1, {U_S}, 0, 0, 0, 0, FINISHED, 99162322u},
    {1, {0}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_CHARS}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_PLAIN}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_TAIL}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_TOP_8}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_LOW}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_S_MID}, 0, 0, 0, 0, LEFT, 0},
    {1, {U_S}, U_S, 16, U_INTS, 0, LEFT, 0},
    {1, {U_S}, U_S, 16, U_TOP_8, 0, LEFT, 0},
    {1, {U_S}, U_CHARS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    {2, {U_S}, 0, 0, 0, 0, FINISHED, 1},
    {2, {U_S}, U_CHARS, 16, SLASHES, 0, FINISHED, 0},
    {2, {U_S}, U_CHARS, BDJ_OBJECT_LENGTH, 0, 0, FINISHED, 0},
    {2, {U_S}, U_CHARS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    {2, {U_CHARS}, 0, 0, 0, 0, LEFT, 0},
    {2, {0}, 0, 0, 0, 0, LEFT, 0},
    {3, {U_PLAIN, U_S}, 0, 0, 0, 0, FINISHED, U_S},
    {3, {U_PLAIN, U_S}, U_CHARS, BDJ_OBJECT_LENGTH, 0, 0, FINISHED, U_S},
    {3, {U_PLAIN, U_S}, U_CHARS, 16, SLASHES, 0, LEFT, 0},
    {3, {U_PLAIN, U_S}, U_CHARS, 24, '/', 0, LEFT, 0},
    {3, {U_TOP_8, U_S}, 0, 0, 0, 0, LEFT, 0},
    {3, {U_PLAIN, 0}, 0, 0, 0, 0, LEFT, 0},
    {3, {U_PLAIN, U_CHARS}, 0, 0, 0, 0, LEFT, 0},
    {3, {U_PLAIN, U_TAIL}, 0, 0, 0, 0, LEFT, 0},
    /* num's value is "12345" */
    {4, {U_NUM, 10}, 0, 0, 0, 0, FINISHED, 12345},
    {4, {U_NUM, 10}, U_DIGITS, 16, NEG1, 0, FINISHED, 0xfffffabfu},
    {4, {U_NUM, 10}, U_DIGITS, BDJ_OBJECT_LENGTH, 1, 0, FINISHED, 1},
    {4, {U_NUM, 10}, U_DIGITS, BDJ_OBJECT_LENGTH, 0, 0, LEFT, 0},
    {4, {U_NUM, 10}, U_DIGITS, 20, 0x00330061u, 0, LEFT, 0},
    {4, {U_NUM, 10}, U_DIGITS, 16, 0x0031002bu, 0, FINISHED, 1345},
    {4, {U_NUM, 16}, 0, 0, 0, 0, FINISHED, 0x12345},
    {4, {U_NUM, 8}, 0, 0, 0, 0, FINISHED, 012345},
    {4, {U_NUM, 36}, 0, 0, 0, 0, FINISHED, 1776965},
    {4, {U_NUM, 2}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_NUM, 16}, U_DIGITS, 16, 0x00460066u, 0, FINISHED, 0xff345},
    {4, {U_NUM, 16}, U_DIGITS, 20, 0x00470033u, 0, LEFT, 0},
    {4, {U_NUM, 36}, U_DIGITS, 20, 0x00470033u, 0, FINISHED, 1777397},
    {4, {U_NUM, 16}, U_DIGITS, 16, 0x0031007bu, 0, LEFT, 0},
    {4, {U_NUM, 36}, U_DIGITS, 16, 0x00310040u, 0, LEFT, 0},
    {4, {U_NUM, 0}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_NUM, 1}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_NUM, 37}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_NUM, 0xfffffff6u}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_S, 36}, 0, 0, 0, 0, FINISHED, 29234652},
    /* long's value is "-080000000" */
    {4, {U_LONG, 16}, 0, 0, 0, 0, FINISHED, 0x80000000u},
    {4, {U_LONG, 10}, 0, 0, 0, 0, FINISHED, 0xfb3b4c00u},
    {4, {U_LONG, 36}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_LONG, 16}, U_LONG_DIGITS, 16, 0x00300030u, 0, LEFT, 0},
    {4, {U_LONG, 16}, U_LONG_DIGITS, 16, 0x0030002bu, 0, LEFT, 0},
    {4, {U_LONG, 10}, U_LONG_DIGITS, 16, 0x0030002bu, 0, FINISHED, 80000000},
    {4, {U_LONG, 16}, U_LONG_DIGITS, 20, 0x00660037u, 0, FINISHED, 0x81000000u},
    {4, {U_LONG, 16}, U_LONG_DIGITS, 32, 0x00310030u, 0, LEFT, 0},
    {4, {U_LONG, 16}, U_LONG_DIGITS, 16, 0x002f002du, 0, LEFT, 0},
    {4, {U_LONG, 16}, U_LONG_DIGITS, BDJ_OBJECT_LENGTH, 2, 0, FINISHED, 0},
    {4, {U_LONG, 16}, U_LONG_DIGITS, BDJ_OBJECT_LENGTH, 1, 0, LEFT, 0},
    {4, {U_LONG, 16}, U_LONG_DIGITS, BDJ_OBJECT_LENGTH, 0, 0, LEFT, 0},
    {4, {U_S, 10}, U_CHARS, 16, D12, 0, LEFT, 0},
    {4, {U_S, 10}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_S, 16}, 0, 0, 0, 0, LEFT, 0},
    {4, {0, 10}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_CHARS, 10}, 0, 0, 0, 0, LEFT, 0},
    {4, {U_TAIL, 10}, 0, 0, 0, 0, LEFT, 0},
    /* mulAdd: ints is {1, 2, 3, -1} */
    {5, {U_INTS, U_INTS, 0, 4, 1}, 0, 0, 0, 0, FINISHED_ANY, 0},
    {5, {U_INTS, U_INTS, 3, 1, 2}, 0, 0, 0, 0, FINISHED, 0},
    {5, {U_INTS, U_INTS, 0, 0, 2}, 0, 0, 0, 0, FINISHED, 0},
    {5, {U_INTS, U_INTS, 4, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 0xffffffffu, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 0, 5, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 1, 4, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 0, 0xffffffffu, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 0, 0x80000000u, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 0x7fffffffu, 1, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_BYTES, U_INTS, 0, 1, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_FLOATS, 0, 1, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, 0, 0, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_TOP_8, 0, 1, 1}, 0, 0, 0, 0, LEFT, 0},
    {5, {U_INTS, U_INTS, 0, 4, 1}, U_INTS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    /* addOne: offset 0 and mlen 0 add at index 3; carry 1 into -1 ripples to index 2 */
    {6, {U_INTS, 0, 0, 0}, 0, 0, 0, 0, FINISHED, 0},
    {6, {U_INTS, 0, 3, 1}, 0, 0, 0, 0, FINISHED, 0},
    {6, {U_INTS, 0, 0, 1}, 0, 0, 0, 0, FINISHED, 1},
    {6, {U_INTS, 3, 0, 0}, 0, 0, 0, 0, FINISHED, 0},
    {6, {U_INTS, 4, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {6, {U_INTS, 0xffffffffu, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {6, {U_INTS, 0x80000000u, 0x80000000u, 1}, 0, 0, 0, 0, FINISHED, 0},
    {6, {U_INTS, 0x80000000u, 0x7fffffffu, 1}, 0, 0, 0, 0, LEFT, 0},
    {6, {U_FLOATS, 0, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {6, {U_BYTES, 0, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {6, {U_INTS, 0, 0, 1}, U_INTS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    {6, {U_INTS, 0, 0, 1}, U_INTS, BDJ_OBJECT_CLASS, 77, 0, LEFT, 0},
    {6, {0, 0, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {7, {U_INTS, 3, 1}, 0, 0, 0, 0, FINISHED_ANY, 0},
    {7, {U_INTS, 3, 1}, U_INTS, BDJ_OBJECT_LENGTH, 0, 0, LEFT, 0},
    {7, {U_FLOATS, 3, 1}, 0, 0, 0, 0, LEFT, 0},
    {7, {U_LOW, 3, 1}, 0, 0, 0, 0, LEFT, 0},
    {7, {0, 3, 1}, 0, 0, 0, 0, LEFT, 0},
    /* b2iBig: bytes is a byte[8], ints an int[4] */
    {8, {U_BYTES, 0, U_INTS, 0, 8}, 0, 0, 0, 0, FINISHED_ANY, 0},
    {8, {U_BYTES, 4, U_INTS, 3, 4}, 0, 0, 0, 0, FINISHED_ANY, 0},
    {8, {U_BYTES, 0, U_INTS, 0, 0}, 0, 0, 0, 0, FINISHED_ANY, 0},
    {8, {U_BYTES, 0, U_INTS, 0, 3}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_INTS, 0, 0xfffffffcu}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 4, U_INTS, 0, 8}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_INTS, 3, 8}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_INTS, 0xffffffffu, 4}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0xfffffffcu, U_INTS, 0, 4}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_INTS, 0x7fffffffu, 4}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_INTS, 0, U_INTS, 0, 4}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_BYTES, 0, 4}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_FLOATS, 0, 4}, 0, 0, 0, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_INTS, 0, 8}, U_BYTES, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    {8, {U_BYTES, 0, U_INTS, 0, 8}, U_INTS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    {8, {0, 0, U_INTS, 0, 0}, 0, 0, 0, 0, LEFT, 0},
    /* SHA: the receiver's state at 16 and W at 24 */
    {9, {U_SHA, 0, 0}, 0, 0, 0, U_TABLE, FINISHED_ANY, 0},
    {9, {U_SHA, 0, 0}, 0, 0, 0, 0, LEFT, 0},
    {9, {U_SHA, 0, 0}, 0, 0, 0, U_OTHER_TABLE, LEFT, 0},
    {9, {U_SUB, 0, 0}, 0, 0, 0, U_TABLE, LEFT, 0},
    {9, {U_PLAIN, 0, 0}, 0, 0, 0, U_TABLE, LEFT, 0},
    {9, {U_TOP_8, 0, 0}, 0, 0, 0, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_STATE, BDJ_OBJECT_LENGTH, 4, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_W, BDJ_OBJECT_LENGTH, 79, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_W, BDJ_OBJECT_LENGTH, 0x7fffffffu, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_SHA, 24, U_FLOATS, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_SHA, 16, U_BYTES, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_SHA, 16, 0, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_SHA, 16, U_TOP_8, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_TABLE, 4 * BDJ_C_PARAMS_SHA_COMPRESS_W, 8, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_TABLE, 4 * BDJ_C_PARAMS_SHA_COMPRESS_STATE, 34, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_TABLE, 4 * BDJ_C_PARAMS_SHA_COMPRESS_STATE, 32, U_TABLE, LEFT, 0},
    {9, {U_SHA, 0, 0}, U_TABLE, 4 * BDJ_C_PARAMS_SHA_COMPRESS_CLASS, SUB_ID, U_TABLE, LEFT, 0},
  };
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t displays = (code + 4 * 24 + 7) & ~7u, rec = displays + 32, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  set_word(displays, SHA_ID);
  set_word(displays + 4, SHA_ID);
  set_word(displays + 8, SUB_ID);
  const struct { uint32_t id, flags, element, bytes, display, super_id, depth; } kinds[] = {
    {STRING_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_STRING, 0, 32, 0, 0, 0},
    {CHARS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY, 2, 0, 0, 0, 0},
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4, 0, 0, 0, 0},
    {BYTES_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 1, 0, 0, 0, 0},
    {FLOATS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4, 0, 0, 0, 0},
    {SHA_ID, BDJ_CLASS_IS_LIVE, 0, 32, displays, 0, 0},
    {SUB_ID, BDJ_CLASS_IS_LIVE, 0, 40, displays + 4, SHA_ID, 1},
    {PLAIN_ID, BDJ_CLASS_IS_LIVE, 0, 16, 0, 0, 0},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4, 0, 0, 0, 0},
    {CALLER_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_LIBRARY, 0, 16, 0, 0, 0},
    {CHAR_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_PRIMITIVE, 0, 0, 0, 0, 0},
    {INT_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_PRIMITIVE, 0, 0, 0, 0, 0},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t c = bdj_class_record(kinds[k].id);
    set_word(c + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(c + BDJ_CLASS_ELEMENT_BYTES, kinds[k].element);
    set_word(c + BDJ_CLASS_INSTANCE_BYTES, kinds[k].bytes);
    set_word(c + BDJ_CLASS_DISPLAY, kinds[k].display);
    set_word(c + BDJ_CLASS_SUPER, kinds[k].super_id);
    set_word(c + BDJ_CLASS_DEPTH, kinds[k].depth);
  }
  set_word(bdj_class_record(CHARS_ID) + BDJ_CLASS_COMPONENT, CHAR_ID);
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_COMPONENT, INT_ID);
  set_word(bdj_class_record(STRING_ID) + BDJ_CLASS_STRING_FIELDS, 16u | (24u << 16));
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CLASS, CALLER_ID);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 5);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 12);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  const uint32_t W = BDJ_C_PARAMS_SHA_COMPRESS_WORDS;
  uint32_t table = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W), other_table = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * W);
  uint32_t s = bdj_alloc(32), chars = bdj_alloc(32), ints = bdj_alloc(32), bytes = bdj_alloc(24), floats = bdj_alloc(32);
  uint32_t sha = bdj_alloc(32), sub = bdj_alloc(40), state = bdj_alloc(40), w = bdj_alloc(BDJ_OBJECT_HEADER_BYTES + 320);
  uint32_t num = bdj_alloc(32), digits = bdj_alloc(32), long_num = bdj_alloc(32), long_digits = bdj_alloc(40);
  uint32_t plain = bdj_alloc(16), tail = bdj_alloc(16);
  const uint32_t table_words[BDJ_C_PARAMS_SHA_COMPRESS_WORDS] = {BDJ_C_CALL_SHA_COMPRESS, SHA_ID, 16, 24};
  for (uint32_t i = 0; i < W; i++) {
    set_word(table + BDJ_TABLE_PAYLOAD + 4 * i, table_words[i]);
    set_word(other_table + BDJ_TABLE_PAYLOAD + 4 * i, table_words[i]);
  }
  set_word(other_table + BDJ_TABLE_PAYLOAD, BDJ_C_CALL_RECTANGLE_INIT);
  set_word(table + BDJ_OBJECT_CLASS, TABLE_ID);
  set_word(table + BDJ_OBJECT_LENGTH, W);
  set_word(other_table + BDJ_OBJECT_CLASS, TABLE_ID);
  set_word(other_table + BDJ_OBJECT_LENGTH, W);
  set_word(s + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(s + 16, chars);
  set_word(chars + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(chars + BDJ_OBJECT_LENGTH, 5);
  const uint16_t hello[5] = {'h', 'e', 'l', 'l', 'o'};
  memcpy(block + chars + BDJ_OBJECT_HEADER_BYTES, hello, sizeof hello);
  set_word(ints + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(ints + BDJ_OBJECT_LENGTH, 4);
  const uint32_t four[4] = {1, 2, 3, 0xffffffffu};
  memcpy(block + ints + BDJ_OBJECT_HEADER_BYTES, four, sizeof four);
  set_word(bytes + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(bytes + BDJ_OBJECT_LENGTH, 8);
  for (uint32_t i = 0; i < 8; i++) block[bytes + BDJ_OBJECT_HEADER_BYTES + i] = (uint8_t)(0x81 + 0x11 * i);
  set_word(floats + BDJ_OBJECT_CLASS, FLOATS_ID);
  set_word(floats + BDJ_OBJECT_LENGTH, 4);
  set_word(sha + BDJ_OBJECT_CLASS, SHA_ID);
  set_word(sha + 16, state);
  set_word(sha + 24, w);
  set_word(sub + BDJ_OBJECT_CLASS, SUB_ID);
  set_word(sub + 16, state);
  set_word(sub + 24, w);
  set_word(state + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(state + BDJ_OBJECT_LENGTH, 5);
  const uint32_t iv[5] = {0x67452301u, 0xefcdab89u, 0x98badcfeu, 0x10325476u, 0xc3d2e1f0u};
  memcpy(block + state + BDJ_OBJECT_HEADER_BYTES, iv, sizeof iv);
  set_word(w + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(w + BDJ_OBJECT_LENGTH, 80);
  /* W[0..15]: "abc" padded, the one block of FIPS 180's first example */
  set_word(w + BDJ_OBJECT_HEADER_BYTES, 0x61626380u);
  set_word(w + BDJ_OBJECT_HEADER_BYTES + 4 * 15, 24);
  set_word(num + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(num + 16, digits);
  set_word(digits + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(digits + BDJ_OBJECT_LENGTH, 5);
  set_word(digits + BDJ_OBJECT_HEADER_BYTES, D12);
  set_word(digits + BDJ_OBJECT_HEADER_BYTES + 4, D34);
  set_word(digits + BDJ_OBJECT_HEADER_BYTES + 8, '5');
  set_word(long_num + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(long_num + 16, long_digits);
  set_word(long_digits + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(long_digits + BDJ_OBJECT_LENGTH, 10);
  const uint16_t min16[10] = {'-', '0', '8', '0', '0', '0', '0', '0', '0', '0'};
  memcpy(block + long_digits + BDJ_OBJECT_HEADER_BYTES, min16, sizeof min16);
  set_word(plain + BDJ_OBJECT_CLASS, PLAIN_ID);
  set_word(tail + BDJ_OBJECT_CLASS, STRING_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != tail + 16) fail("the objects are not where the allocator puts them", top);
  const uint32_t stand_in[20] = {s, chars, ints, bytes, floats, sha, sub, state, w, plain, tail, top - 8, first - 64, table, other_table, s + 4, num, digits, long_num, long_digits};
  uint32_t span = top - table;
  static uint8_t initial[1024], before[1024];
  if (span > sizeof initial) fail("the objects take more than the check keeps", span);
  memcpy(initial, block + table, span);
  unsigned passed = 0;
  const unsigned nruns = sizeof runs / sizeof runs[0];
  uint32_t done_was[10], left_was[10];
  unsigned want_done[10] = {0}, want_left[10] = {0};
  for (unsigned k = 0; k < 10; k++) {
    done_was[k] = bdj_c_call_count(cases[k].call, BDJ_C_DONE);
    left_was[k] = bdj_c_call_count(cases[k].call, BDJ_C_LEAVE);
  }
  int sha_checked = 0;
  for (unsigned r = 0; r < nruns; r++) {
    const s_small *run = &runs[r];
    unsigned k = run->k;
#define RESOLVE(v) ((v) >= U_S && (v) <= U_LONG_DIGITS ? stand_in[(v) - U_S] : (v))
    memcpy(block + table, initial, span);
    uint32_t nc = 0;
    for (uint32_t i = 0; i < cases[k].nargs; i++) {
      set_word(code + 4 * nc++, I);
      set_word(code + 4 * nc++, i);
    }
    set_word(code + 4 * nc++, cases[k].instance ? BDJ_QUICK_INVOKESPECIAL : BDJ_QUICK_INVOKESTATIC);
    set_word(code + 4 * nc++, 2);
    set_word(code + 4 * nc++, 0);
    set_word(code + 4 * nc++, cases[k].answers ? 0xac : 0xb1);
    set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
    set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | (cases[k].answers ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(mc + BDJ_METHOD_SHAPE, 5 | (cases[k].answers << 16));
    set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC | (cases[k].instance ? 0 : BDJ_METHOD_IS_STATIC) |
                                            (cases[k].answers ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(callee + BDJ_METHOD_CLASS, k == 9 ? SHA_ID : PLAIN_ID);
    set_word(callee + BDJ_METHOD_ARG_SLOTS, cases[k].nargs);
    set_word(callee + BDJ_METHOD_SHAPE, cases[k].nargs | (cases[k].answers << 16));
    set_word(callee + BDJ_METHOD_C_CALL, cases[k].call);
    set_word(callee + BDJ_METHOD_C_PARAMS, run->table == 0 ? 0 : RESOLVE(run->table) + BDJ_TABLE_PAYLOAD);
    if (run->forge_obj != 0) {
      uint32_t at = RESOLVE(run->forge_obj) + run->forge_off + (run->forge_obj == U_TABLE ? BDJ_TABLE_PAYLOAD : 0);
      set_word(at, RESOLVE(run->forge_value));
    }
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 5);
    set_word(frames + BDJ_FRAME_END, 12);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    for (uint32_t i = 0; i < 5; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, RESOLVE(run->local[i]));
      set_word(values + i * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + table, span);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    if (bdj_trace_max >= top) fail("a small C call read or wrote at or past the top", r);
    int same = memcmp(before, block + table, span) == 0 && word(BDJ_HEAP_TOP) == top;
    int ok = 0;
    if (run->end == LEFT) {
      ok = exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same;
      if (!ok) fail("a small C call it must leave was not left to TypeScript as it was", r);
      want_left[k]++;
    } else {
      want_done[k]++;
      if (exit != BDJ_EXIT_RETURNED || word(BDJ_HEAP_TOP) != top) {
        fail("a small C call it must finish was not finished", r);
      } else if (run->end == FINISHED && word(values) != RESOLVE(run->want)) {
        fail("a small C call answered wrong", r);
      } else if (k == 9 && run->table == U_TABLE && run->forge_obj == 0) {
        /* the state after the one block of "abc": its digest, a9993e36 4706816a ba3e2571 7850c26c 9cd0d89d */
        const uint32_t digest[5] = {0xa9993e36u, 0x4706816au, 0xba3e2571u, 0x7850c26cu, 0x9cd0d89du};
        ok = memcmp(block + state + BDJ_OBJECT_HEADER_BYTES, digest, sizeof digest) == 0;
        if (!ok) fail("SHA.implCompress0 did not compute FIPS 180's \"abc\"", r);
        sha_checked = ok;
      } else if (k == 8 && run->local[1] == 0 && run->local[4] == 8 && (word(ints + 16) != 0x8192a3b4u || word(ints + 20) != 0xc5d6e7f8u)) {
        fail("b2iBig did not store the big-endian words", r);
      } else if (k == 7 && (word(ints + 16) != 3 || word(ints + 20) != 6 || word(ints + 24) != 11 || word(ints + 28) != 0xfffffffeu)) {
        /* {1, 2, 3, -1} * 3 + 1: the last word 0xfffffffd (its carry of 2 into the word above) plus 1 */
        fail("destructiveMulAdd did not multiply and add", r);
      } else {
        ok = 1;
      }
    }
    if (ok) passed++;
#undef RESOLVE
  }
  for (unsigned k = 0; k < 10; k++) {
    if (bdj_c_call_count(cases[k].call, BDJ_C_DONE) - done_was[k] != want_done[k] || bdj_c_call_count(cases[k].call, BDJ_C_LEAVE) - left_was[k] != want_left[k]) {
      fail("a small C call's answers were not counted", k);
    }
  }
  if (passed == nruns && sha_checked) {
    printf("native-check: tableSizeFor, lowerCaseHashCode, Attributes.Name.isValid, normalize, parseInt, BigInteger's mulAdd, addOne and destructiveMulAdd, b2iBig and SHA-1's block (FIPS 180's \"abc\") finished in C; forged strings, arrays, lengths, indexes, receivers, tables and field offsets left to TypeScript, the block untouched, no access at or past the top\n");
  } else {
    fail("not every run of the small C calls passed", passed);
  }
  memcpy(block + table, initial, span);
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* Stand-ins in check_read_c_calls' runs for what it allocates, resolved when a run starts. */
enum {
  R_LIST = 0xf3000001u, R_ELEMS, R_MODEL, R_DIS, R_BAIS, R_SUB_BAIS, R_BUF, R_FIS, R_LINES, R_B, R_ROOT, R_SUB_ROOT, R_PIXELS, R_INTS,
  R_PLAIN, R_TOP_8, R_T_LIST, R_T_RGB, R_T_INT, R_T_SHORT, R_T_LINE, R_T_ROOT, R_T_OTHER
};

/*
 * The C calls of the reads of fields, streams and lists (calls.c), each through a caller laid out by hand whose locals
 * are the call's arguments and through its parameter table: ArrayList.get, DirectColorModel.getRGB,
 * DataInputStream.readInt and readUnsignedShort over a ByteArrayInputStream, Manifest$FastInputStream.readLine and
 * BDRootWindow.isBackBufferClear (of the class and of a subclass). With good arguments each finishes with its answer
 * (the stream's pos advanced, readLine's bytes copied); with forged ones each is left to TypeScript (EXIT_CALL at the
 * callee, the objects and the top as they were): receivers of another class, past the top; an index outside the size
 * or the array; an element array that is no reference array or has a forged length; masks of other widths, a
 * premultiplied, linear or not-sRGB model, an alpha mask that disagrees with supportsAlpha; a stream of a subclass, of
 * no class of the table's, whose monitor entry the loop cannot find, whose buffer is no byte[]; a pos or count leaving
 * too few bytes, negative or past the buffer; ranges outside b; a line the buffer does not end; a back buffer null,
 * short or no int[]; field offsets in the header or past the instance, a class id of another class, no table or
 * another call's. No access of any run is made at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_read_c_calls(uint32_t first) {
  enum { AL_ID = 3, REFS_ID, DCM_ID, DIS_ID, BAIS_ID, SUB_BAIS_ID, BYTES_ID, FIS_ID, ROOT_ID, SUB_ROOT_ID, INTS_ID, PLAIN_ID, TABLE_ID, CALLER_ID, INT_ID };
  enum { I = 0x15 };
  static const struct { uint32_t call, nargs; } cases[] = {
    /* 0 */ {BDJ_C_CALL_ARRAY_LIST_GET, 2},
    /* 1 */ {BDJ_C_CALL_DIRECT_GET_RGB, 2},
    /* 2 */ {BDJ_C_CALL_DIS_READ_INT, 1},
    /* 3 */ {BDJ_C_CALL_DIS_READ_UNSIGNED_SHORT, 1},
    /* 4 */ {BDJ_C_CALL_MANIFEST_READ_LINE, 4},
    /* 5 */ {BDJ_C_CALL_BACK_BUFFER_CLEAR, 1},
  };
  enum { NCASES = 6 };
  /* the instances' field offsets, as each table names them */
  enum { M_RED = 16, M_GREEN = 20, M_BLUE = 24, M_ALPHA = 28, M_LINEAR = 32, M_SUPPORTS = 36, M_PREMULTIPLIED = 40, M_SRGB = 44 };
  static const s_small runs[] = {
    /* ArrayList: elementData {null, plain, null, null}, size 2 */
    {0, {R_LIST, 1}, 0, 0, 0, R_T_LIST, FINISHED, R_PLAIN},
    {0, {R_LIST, 0}, 0, 0, 0, R_T_LIST, FINISHED, 0},
    {0, {R_LIST, 2}, 0, 0, 0, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 0xffffffffu}, 0, 0, 0, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 5}, R_LIST, 24, 9, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_LIST, 24, 0x80000000u, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_LIST, 16, R_INTS, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_LIST, 16, 0, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_LIST, 16, R_T_LIST, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_ELEMS, BDJ_OBJECT_LENGTH, 0x7fffffffu, R_T_LIST, LEFT, 0},
    {0, {R_PLAIN, 1}, 0, 0, 0, R_T_LIST, LEFT, 0},
    {0, {R_TOP_8, 1}, 0, 0, 0, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, 0, 0, 0, 0, LEFT, 0},
    {0, {R_LIST, 1}, 0, 0, 0, R_T_OTHER, LEFT, 0},
    {0, {R_LIST, 1}, R_T_LIST, 4 * BDJ_C_PARAMS_ARRAY_LIST_GET_ELEMENT_DATA, 8, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_T_LIST, 4 * BDJ_C_PARAMS_ARRAY_LIST_GET_SIZE, 32, R_T_LIST, LEFT, 0},
    {0, {R_LIST, 1}, R_T_LIST, 4 * BDJ_C_PARAMS_ARRAY_LIST_GET_CLASS, PLAIN_ID, R_T_LIST, LEFT, 0},
    /* DirectColorModel: 8-bit ARGB, sRGB, not premultiplied */
    {1, {R_MODEL, 0x80123456u}, 0, 0, 0, R_T_RGB, FINISHED, 0x80123456u},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_RED, 0xffu, R_T_RGB, FINISHED, 0x80563456u},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_GREEN, 0xff000000u, R_T_RGB, FINISHED, 0x80128056u},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_ALPHA, 0, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_SUPPORTS, 0, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_SRGB, 0, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_PREMULTIPLIED, 1, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_LINEAR, 1, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_RED, 0xf800u, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_RED, 0x1ff0000u, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 0x80123456u}, R_MODEL, M_BLUE, 0, R_T_RGB, LEFT, 0},
    {1, {R_PLAIN, 1}, 0, 0, 0, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 1}, R_T_RGB, 4 * BDJ_C_PARAMS_DIRECT_GET_RGB_SRGB, 48, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 1}, R_T_RGB, 4 * BDJ_C_PARAMS_DIRECT_GET_RGB_RED_MASK, 4, R_T_RGB, LEFT, 0},
    {1, {R_MODEL, 1}, 0, 0, 0, R_T_OTHER, LEFT, 0},
    /* readInt: buf {0x81, 0x92, ..., 0xf8}, pos 0, count 8 */
    {2, {R_DIS}, 0, 0, 0, R_T_INT, FINISHED, 0x8192a3b4u},
    {2, {R_DIS}, R_BAIS, 24, 4, R_T_INT, FINISHED, 0xc5d6e7f8u},
    {2, {R_DIS}, R_BAIS, 32, 100, R_T_INT, FINISHED, 0x8192a3b4u},
    {2, {R_DIS}, R_BAIS, 24, 5, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 32, 3, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 32, 0x80000000u, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 24, 0xffffffffu, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 24, 0x7ffffffeu, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 16, R_INTS, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 16, 0, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, 16, R_TOP_8, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BAIS, BDJ_OBJECT_MONITOR, 0x12345u, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_BUF, BDJ_OBJECT_LENGTH, 0x7fffffffu, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_DIS, 16, R_SUB_BAIS, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_DIS, 16, R_PLAIN, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_DIS, 16, 0, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_DIS, 16, R_TOP_8, R_T_INT, LEFT, 0},
    {2, {R_PLAIN}, 0, 0, 0, R_T_INT, LEFT, 0},
    {2, {R_DIS}, 0, 0, 0, R_T_SHORT, LEFT, 0},
    {2, {R_DIS}, 0, 0, 0, 0, LEFT, 0},
    {2, {R_DIS}, R_T_INT, 4 * BDJ_C_PARAMS_DIS_READ_STREAM, SUB_BAIS_ID, R_T_INT, LEFT, 0},
    {2, {R_DIS}, R_T_INT, 4 * BDJ_C_PARAMS_DIS_READ_COUNT, 40, R_T_INT, LEFT, 0},
    {3, {R_DIS}, 0, 0, 0, R_T_SHORT, FINISHED, 0x8192u},
    {3, {R_DIS}, R_BAIS, 24, 6, R_T_SHORT, FINISHED, 0xe7f8u},
    {3, {R_DIS}, R_BAIS, 24, 7, R_T_SHORT, LEFT, 0},
    {3, {R_DIS}, 0, 0, 0, R_T_INT, LEFT, 0},
    /* readLine: buf "ab\ncd\r\nx", count 8, pos 0; b a byte[8] */
    {4, {R_FIS, R_B, 0, 8}, 0, 0, 0, R_T_LINE, FINISHED, 3},
    {4, {R_FIS, R_B, 0, 2}, 0, 0, 0, R_T_LINE, FINISHED, 2},
    {4, {R_FIS, R_B, 8, 0}, 0, 0, 0, R_T_LINE, FINISHED, 0},
    {4, {R_FIS, R_B, 1, 7}, R_FIS, 32, 3, R_T_LINE, FINISHED, 4},
    {4, {R_FIS, R_B, 0, 8}, R_FIS, 32, 7, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_FIS, 32, 8, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_FIS, 32, 0xffffffffu, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_FIS, 24, 9, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_FIS, 16, R_INTS, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_FIS, 16, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 7, 2}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0xffffffffu, 2}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 0xffffffffu}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 1, 0x7fffffffu}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_INTS, 0, 8}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, 0, 0, 8}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_B, BDJ_OBJECT_LENGTH, 0x7fffffffu, R_T_LINE, LEFT, 0},
    {4, {R_PLAIN, R_B, 0, 8}, 0, 0, 0, R_T_LINE, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, 0, 0, 0, R_T_OTHER, LEFT, 0},
    {4, {R_FIS, R_B, 0, 8}, R_T_LINE, 4 * BDJ_C_PARAMS_MANIFEST_READ_LINE_POS, 40, R_T_LINE, LEFT, 0},
    /* isBackBufferClear: 2 by 2 over pixels {0, 0, 0, 0} */
    {5, {R_ROOT}, 0, 0, 0, R_T_ROOT, FINISHED, 1},
    {5, {R_SUB_ROOT}, 0, 0, 0, R_T_ROOT, FINISHED, 1},
    {5, {R_ROOT}, R_PIXELS, 16 + 12, 5, R_T_ROOT, FINISHED, 0},
    {5, {R_ROOT}, R_ROOT, 16, 0, R_T_ROOT, FINISHED, 1},
    {5, {R_ROOT}, R_ROOT, 24, 0xffffffffu, R_T_ROOT, FINISHED, 1},
    {5, {R_ROOT}, R_ROOT, 16, 0x80000000u, R_T_ROOT, FINISHED, 1},
    {5, {R_ROOT}, R_ROOT, 32, 0, R_T_ROOT, LEFT, 0},
    {5, {R_ROOT}, R_ROOT, 16, 3, R_T_ROOT, LEFT, 0},
    {5, {R_ROOT}, R_ROOT, 32, R_BUF, R_T_ROOT, LEFT, 0},
    {5, {R_ROOT}, R_PIXELS, BDJ_OBJECT_LENGTH, 0x7fffffffu, R_T_ROOT, LEFT, 0},
    {5, {R_PLAIN}, 0, 0, 0, R_T_ROOT, LEFT, 0},
    {5, {R_TOP_8}, 0, 0, 0, R_T_ROOT, LEFT, 0},
    {5, {R_ROOT}, R_T_ROOT, 4 * BDJ_C_PARAMS_BACK_BUFFER_CLEAR_CLASS, SUB_ROOT_ID, R_T_ROOT, LEFT, 0},
    {5, {R_ROOT}, R_T_ROOT, 4 * BDJ_C_PARAMS_BACK_BUFFER_CLEAR_BACK_BUFFER, 12, R_T_ROOT, LEFT, 0},
    {5, {R_ROOT}, 0, 0, 0, 0, LEFT, 0},
  };
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t displays = (code + 4 * 24 + 7) & ~7u, rec = displays + 32, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  /* ROOT's display {ROOT}, its subclass's {ROOT, SUB_ROOT}; the byte stream's {BAIS}, its subclass's {BAIS, SUB_BAIS} */
  set_word(displays, ROOT_ID);
  set_word(displays + 4, ROOT_ID);
  set_word(displays + 8, SUB_ROOT_ID);
  set_word(displays + 12, BAIS_ID);
  set_word(displays + 16, BAIS_ID);
  set_word(displays + 20, SUB_BAIS_ID);
  /* (the displays' addresses are set after: the table is static, to keep the frame small) */
  static const struct { uint32_t id, flags, element, bytes, display, super_id, depth; } kinds[] = {
    {AL_ID, BDJ_CLASS_IS_LIVE, 0, 32, 0, 0, 0},
    {REFS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_REF_ARRAY, 4, 0, 0, 0, 0},
    {DCM_ID, BDJ_CLASS_IS_LIVE, 0, 48, 0, 0, 0},
    {DIS_ID, BDJ_CLASS_IS_LIVE, 0, 24, 0, 0, 0},
    {BAIS_ID, BDJ_CLASS_IS_LIVE, 0, 40, 12, 0, 0},
    {SUB_BAIS_ID, BDJ_CLASS_IS_LIVE, 0, 40, 16, BAIS_ID, 1},
    {BYTES_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 1, 0, 0, 0, 0},
    {FIS_ID, BDJ_CLASS_IS_LIVE, 0, 40, 0, 0, 0},
    {ROOT_ID, BDJ_CLASS_IS_LIVE, 0, 40, 0, 0, 0},
    {SUB_ROOT_ID, BDJ_CLASS_IS_LIVE, 0, 48, 4, ROOT_ID, 1},
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4, 0, 0, 0, 0},
    {PLAIN_ID, BDJ_CLASS_IS_LIVE, 0, 48, 0, 0, 0},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4, 0, 0, 0, 0},
    {CALLER_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_LIBRARY, 0, 16, 0, 0, 0},
    {INT_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_PRIMITIVE, 0, 0, 0, 0, 0},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t c = bdj_class_record(kinds[k].id);
    set_word(c + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(c + BDJ_CLASS_ELEMENT_BYTES, kinds[k].element);
    set_word(c + BDJ_CLASS_INSTANCE_BYTES, kinds[k].bytes);
    /* a display's offset from `displays` for the four classes that have one, else none */
    int has = kinds[k].id == BAIS_ID || kinds[k].id == SUB_BAIS_ID || kinds[k].id == ROOT_ID || kinds[k].id == SUB_ROOT_ID;
    set_word(c + BDJ_CLASS_DISPLAY, has ? displays + kinds[k].display : 0);
    set_word(c + BDJ_CLASS_SUPER, kinds[k].super_id);
    set_word(c + BDJ_CLASS_DEPTH, kinds[k].depth);
  }
  set_word(bdj_class_record(INTS_ID) + BDJ_CLASS_COMPONENT, INT_ID);
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CLASS, CALLER_ID);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 5);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 12);
  set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC);
  set_word(mc + BDJ_METHOD_SHAPE, 5 | (1u << 16));
  set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC);
  set_word(callee + BDJ_METHOD_CLASS, PLAIN_ID);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* the tables, each as tables.ts writes it for these classes' field offsets */
  static const uint32_t list_words[] = {BDJ_C_CALL_ARRAY_LIST_GET, AL_ID, 16, 24};
  static const uint32_t rgb_words[] = {BDJ_C_CALL_DIRECT_GET_RGB, DCM_ID, M_RED, M_GREEN, M_BLUE, M_ALPHA, M_LINEAR, M_SUPPORTS, M_PREMULTIPLIED, M_SRGB};
  static const uint32_t int_words[] = {BDJ_C_CALL_DIS_READ_INT, DIS_ID, 16, BAIS_ID, 16, 24, 32};
  static const uint32_t short_words[] = {BDJ_C_CALL_DIS_READ_UNSIGNED_SHORT, DIS_ID, 16, BAIS_ID, 16, 24, 32};
  static const uint32_t line_words[] = {BDJ_C_CALL_MANIFEST_READ_LINE, FIS_ID, 16, 24, 32};
  static const uint32_t root_words[] = {BDJ_C_CALL_BACK_BUFFER_CLEAR, ROOT_ID, 16, 24, 32};
  static const uint32_t other_words[] = {BDJ_C_CALL_RECTANGLE_INIT, AL_ID, 16, 24, 16, 24, 32, 36, 40, 44};
  static const struct { const uint32_t *w; uint32_t n; } tables[] = {
    {list_words, 4}, {rgb_words, 10}, {int_words, 7}, {short_words, 7}, {line_words, 5}, {root_words, 5}, {other_words, 10},
  };
  if (BDJ_C_PARAMS_ARRAY_LIST_GET_WORDS != 4 || BDJ_C_PARAMS_DIRECT_GET_RGB_WORDS != 10 || BDJ_C_PARAMS_DIS_READ_WORDS != 7 ||
      BDJ_C_PARAMS_MANIFEST_READ_LINE_WORDS != 5 || BDJ_C_PARAMS_BACK_BUFFER_CLEAR_WORDS != 5) {
    fail("the read calls' parameter tables are not the size the check lays out", 0);
  }
  uint32_t table_at[7];
  for (unsigned t = 0; t < 7; t++) {
    table_at[t] = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * tables[t].n);
    set_word(table_at[t] + BDJ_OBJECT_CLASS, TABLE_ID);
    set_word(table_at[t] + BDJ_OBJECT_LENGTH, tables[t].n);
    for (uint32_t i = 0; i < tables[t].n; i++) set_word(table_at[t] + BDJ_TABLE_PAYLOAD + 4 * i, tables[t].w[i]);
  }
  uint32_t list = bdj_alloc(32), elems = bdj_alloc(32), model = bdj_alloc(48), dis = bdj_alloc(24), bais = bdj_alloc(40);
  uint32_t sub_bais = bdj_alloc(40), buf = bdj_alloc(24), fis = bdj_alloc(40), lines = bdj_alloc(24), b = bdj_alloc(24);
  uint32_t root = bdj_alloc(40), sub_root = bdj_alloc(48), pixels = bdj_alloc(32), ints = bdj_alloc(24), plain = bdj_alloc(48);
  set_word(list + BDJ_OBJECT_CLASS, AL_ID);
  set_word(list + 16, elems);
  set_word(list + 24, 2);
  set_word(elems + BDJ_OBJECT_CLASS, REFS_ID);
  set_word(elems + BDJ_OBJECT_LENGTH, 4);
  set_word(elems + BDJ_OBJECT_HEADER_BYTES + 4, plain);
  set_word(model + BDJ_OBJECT_CLASS, DCM_ID);
  set_word(model + M_RED, 0xff0000u);
  set_word(model + M_GREEN, 0xff00u);
  set_word(model + M_BLUE, 0xffu);
  set_word(model + M_ALPHA, 0xff000000u);
  set_word(model + M_SUPPORTS, 1);
  set_word(model + M_SRGB, 1);
  set_word(dis + BDJ_OBJECT_CLASS, DIS_ID);
  set_word(dis + 16, bais);
  set_word(bais + BDJ_OBJECT_CLASS, BAIS_ID);
  set_word(bais + 16, buf);
  set_word(bais + 32, 8);
  set_word(sub_bais + BDJ_OBJECT_CLASS, SUB_BAIS_ID);
  set_word(sub_bais + 16, buf);
  set_word(sub_bais + 32, 8);
  set_word(buf + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(buf + BDJ_OBJECT_LENGTH, 8);
  for (uint32_t i = 0; i < 8; i++) block[buf + BDJ_OBJECT_HEADER_BYTES + i] = (uint8_t)(0x81 + 0x11 * i);
  set_word(fis + BDJ_OBJECT_CLASS, FIS_ID);
  set_word(fis + 16, lines);
  set_word(fis + 24, 8);
  set_word(lines + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(lines + BDJ_OBJECT_LENGTH, 8);
  memcpy(block + lines + BDJ_OBJECT_HEADER_BYTES, "ab\ncd\r\nx", 8);
  set_word(b + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(b + BDJ_OBJECT_LENGTH, 8);
  set_word(root + BDJ_OBJECT_CLASS, ROOT_ID);
  set_word(root + 16, 2);
  set_word(root + 24, 2);
  set_word(root + 32, pixels);
  set_word(sub_root + BDJ_OBJECT_CLASS, SUB_ROOT_ID);
  set_word(sub_root + 16, 2);
  set_word(sub_root + 24, 2);
  set_word(sub_root + 32, pixels);
  set_word(pixels + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(pixels + BDJ_OBJECT_LENGTH, 4);
  set_word(ints + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(ints + BDJ_OBJECT_LENGTH, 2);
  set_word(plain + BDJ_OBJECT_CLASS, PLAIN_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != plain + 48) fail("the objects are not where the allocator puts them", top);
  const uint32_t stand_in[] = {
    list, elems, model, dis, bais, sub_bais, buf, fis, lines, b, root, sub_root, pixels, ints, plain, top - 8,
    table_at[0], table_at[1], table_at[2], table_at[3], table_at[4], table_at[5], table_at[6],
  };
  uint32_t from = table_at[0], span = top - from;
  static uint8_t initial[2048], before[2048];
  if (span > sizeof initial) fail("the objects take more than the check keeps", span);
  memcpy(initial, block + from, span);
  unsigned passed = 0;
  const unsigned nruns = sizeof runs / sizeof runs[0];
  uint32_t done_was[NCASES], left_was[NCASES];
  unsigned want_done[NCASES] = {0}, want_left[NCASES] = {0};
  for (unsigned k = 0; k < NCASES; k++) {
    done_was[k] = bdj_c_call_count(cases[k].call, BDJ_C_DONE);
    left_was[k] = bdj_c_call_count(cases[k].call, BDJ_C_LEAVE);
  }
  for (unsigned r = 0; r < nruns; r++) {
    const s_small *run = &runs[r];
    unsigned k = run->k;
#define RESOLVE(v) ((v) >= R_LIST && (v) <= R_T_OTHER ? stand_in[(v) - R_LIST] : (v))
    memcpy(block + from, initial, span);
    uint32_t nc = 0;
    for (uint32_t i = 0; i < cases[k].nargs; i++) {
      set_word(code + 4 * nc++, I);
      set_word(code + 4 * nc++, i);
    }
    set_word(code + 4 * nc++, BDJ_QUICK_INVOKESPECIAL);
    set_word(code + 4 * nc++, 2);
    set_word(code + 4 * nc++, 0);
    set_word(code + 4 * nc++, 0xac);
    set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
    set_word(callee + BDJ_METHOD_ARG_SLOTS, cases[k].nargs);
    set_word(callee + BDJ_METHOD_SHAPE, cases[k].nargs | (1u << 16));
    set_word(callee + BDJ_METHOD_C_CALL, cases[k].call);
    set_word(callee + BDJ_METHOD_C_PARAMS, run->table == 0 ? 0 : RESOLVE(run->table) + BDJ_TABLE_PAYLOAD);
    if (run->forge_obj != 0) {
      uint32_t at = RESOLVE(run->forge_obj) + run->forge_off + (run->forge_obj >= R_T_LIST ? BDJ_TABLE_PAYLOAD : 0);
      set_word(at, RESOLVE(run->forge_value));
    }
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 5);
    set_word(frames + BDJ_FRAME_END, 12);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    for (uint32_t i = 0; i < 5; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, RESOLVE(run->local[i]));
      set_word(values + i * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + from, span);
    uint32_t pos_was = word(bais + 24), line_pos_was = word(fis + 32);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    if (bdj_trace_max >= top) fail("a read C call read or wrote at or past the top", r);
    int same = memcmp(before, block + from, span) == 0 && word(BDJ_HEAP_TOP) == top;
    int ok = 0;
    if (run->end == LEFT) {
      ok = exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same;
      if (!ok) fail("a read C call it must leave was not left to TypeScript as it was", r);
      want_left[k]++;
    } else {
      want_done[k]++;
      if (exit != BDJ_EXIT_RETURNED || word(BDJ_HEAP_TOP) != top) {
        fail("a read C call it must finish was not finished", r);
      } else if (word(values) != RESOLVE(run->want)) {
        fail("a read C call answered wrong", r);
      } else if ((k == 2 || k == 3) && word(bais + 24) != pos_was + (k == 2 ? 4 : 2)) {
        fail("a stream read did not advance pos by the bytes it read", r);
      } else if (k == 4 && (word(fis + 32) != line_pos_was + word(values) ||
                            memcmp(block + b + BDJ_OBJECT_HEADER_BYTES + RESOLVE(run->local[2]),
                                   block + lines + BDJ_OBJECT_HEADER_BYTES + line_pos_was, word(values)) != 0)) {
        fail("readLine did not copy the line and advance pos past it", r);
      } else if (k != 2 && k != 3 && k != 4 && !same) {
        fail("a read C call that only reads changed the block", r);
      } else {
        ok = 1;
      }
    }
    if (ok) passed++;
#undef RESOLVE
  }
  for (unsigned k = 0; k < NCASES; k++) {
    if (bdj_c_call_count(cases[k].call, BDJ_C_DONE) - done_was[k] != want_done[k] || bdj_c_call_count(cases[k].call, BDJ_C_LEAVE) - left_was[k] != want_left[k]) {
      fail("a read C call's answers were not counted", k);
    }
  }
  if (passed == nruns) {
    printf("native-check: ArrayList.get, DirectColorModel.getRGB, DataInputStream.readInt and readUnsignedShort, Manifest$FastInputStream.readLine and isBackBufferClear finished in C; forged receivers, streams, monitors, arrays, positions, ranges, tables and field offsets left to TypeScript, the block untouched, no access at or past the top\n");
  } else {
    fail("not every run of the read C calls passed", passed);
  }
  memcpy(block + from, initial, span);
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

/* The 2-byte value at `at` in the block, and its store. */
static uint32_t get_half(uint32_t at) {
  uint16_t v;
  memcpy(&v, block + at, 2);
  return v;
}
static void put_half(uint32_t at, uint16_t v) { memcpy(block + at, &v, 2); }

/* Stand-ins in check_alloc_c_calls' runs for what it allocates, resolved when a run starts. */
enum {
  A_S = 0xf4000001u, A_BYTES, A_HIGH, A_NAME, A_NAME8, A_NAME_, A_CHARS, A_INTS, A_LONGS, A_BOOLS, A_REFS, A_RECT_A, A_RECT_B,
  A_SUB_RECT, A_PLAIN, A_TOP_8, A_T_BYTES, A_T_RANGE, A_T_RECT, A_T_OTHER
};

/* How a run of check_alloc_c_calls ends besides FINISHED and LEFT: left for want of room (HEAP_ROOM 0 for the run). */
enum { STARVED = LEFT + 1 };

/*
 * The C calls that allocate once (calls.c), each through a caller laid out by hand whose locals are the call's
 * arguments: String(byte[], int, int, String) of ASCII bytes named "UTF-8" or "utf8", Arrays.copyOfRange of a char[],
 * Object.clone of a byte[], char[], int[], long[], boolean[] and Object[], and Rectangle.intersection. With good
 * arguments each finishes with one new object, its header as new and newarray write it (the class, hash 0, no
 * monitor, the length) and its contents (the bytes widened, the range copied and zero-padded, the elements copied, the
 * intersection's fields), at the old top, the heap's use, room and allocation count moved by its size; with forged ones,
 * or with no room, each is left to TypeScript (EXIT_CALL at the callee) with the objects, the top and the allocator's
 * words as they were: a byte of 0x80 or more in the range, ranges outside, other names, a receiver of no String, a name
 * of no String, a char[] class id in the table that is no char[], an original of another class, a table object, a
 * rectangle of a subclass or null, field offsets in the header or past the instance, no table or another call's. No
 * access of any run is made at or past the top. The block is left as it was.
 */
__attribute__((noinline)) static void check_alloc_c_calls(uint32_t first) {
  enum { STRING_ID = 3, CHARS_ID, BYTES_ID, BOOLS_ID, INTS_ID, LONGS_ID, REFS_ID, RECT_ID, SUB_RECT_ID, PLAIN_ID, TABLE_ID, CALLER_ID };
  enum { I = 0x15 };
  static const struct { uint32_t call, nargs, answers; } cases[] = {
    /* 0 */ {BDJ_C_CALL_STRING_FROM_BYTES, 5, 0},
    /* 1 */ {BDJ_C_CALL_COPY_OF_RANGE_CHARS, 3, 1},
    /* 2 */ {BDJ_C_CALL_CLONE_ARRAY, 1, 1},
    /* 3 */ {BDJ_C_CALL_RECTANGLE_INTERSECTION, 2, 1},
  };
  enum { NCASES = 4 };
  /* the expected intersections (x, y, width, height), by a run's `want` */
  static const int32_t rects[][4] = {
    {5, 5, 5, 5},
    {5, 5, 10, 10},
    {INT32_MAX, 5, 15 - INT32_MAX, 5},
    {0, 0, 10, 10},
    {5, 5, INT32_MIN, 5},
  };
  static const s_small runs[] = {
    /* String: bytes "Hello, W", name "UTF-8"; high {0x41, 0x80, 0x42, 0xff} */
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, 0, 0, 0, A_T_BYTES, FINISHED, 0},
    {0, {A_S, A_BYTES, 2, 3, A_NAME8}, 0, 0, 0, A_T_BYTES, FINISHED, 0},
    {0, {A_S, A_BYTES, 8, 0, A_NAME}, 0, 0, 0, A_T_BYTES, FINISHED, 0},
    {0, {A_S, A_HIGH, 0, 1, A_NAME}, 0, 0, 0, A_T_BYTES, FINISHED, 0},
    {0, {A_S, A_HIGH, 2, 1, A_NAME}, 0, 0, 0, A_T_BYTES, FINISHED, 0},
    {0, {A_S, A_HIGH, 0, 2, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_HIGH, 3, 1, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 9, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 9, 0, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0xffffffffu, 1, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 1, 0x7fffffffu, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0x7fffffffu, 1, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 0xffffffffu, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME_}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, 0}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_PLAIN}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, 0, 0, 0, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BOOLS, 0, 1, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_CHARS, 0, 1, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_PLAIN, A_BYTES, 0, 8, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_TOP_8, A_BYTES, 0, 8, A_NAME}, 0, 0, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, A_NAME, 16, A_INTS, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, A_BYTES, BDJ_OBJECT_LENGTH, 0x7fffffffu, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, A_T_BYTES, 4 * BDJ_C_PARAMS_STRING_FROM_BYTES_CHARS, BYTES_ID, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, A_T_BYTES, 4 * BDJ_C_PARAMS_STRING_FROM_BYTES_CHARS, 0, A_T_BYTES, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, 0, 0, 0, 0, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, 0, 0, 0, A_T_OTHER, LEFT, 0},
    {0, {A_S, A_BYTES, 0, 8, A_NAME}, 0, 0, 0, A_T_BYTES, STARVED, 0},
    /* copyOfRange: chars "abcdef" */
    {1, {A_CHARS, 0, 6}, 0, 0, 0, A_T_RANGE, FINISHED, 0},
    {1, {A_CHARS, 1, 4}, 0, 0, 0, A_T_RANGE, FINISHED, 0},
    {1, {A_CHARS, 4, 9}, 0, 0, 0, A_T_RANGE, FINISHED, 0},
    {1, {A_CHARS, 6, 6}, 0, 0, 0, A_T_RANGE, FINISHED, 0},
    {1, {A_CHARS, 6, 8}, 0, 0, 0, A_T_RANGE, FINISHED, 0},
    {1, {A_CHARS, 7, 8}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 3, 2}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 0xffffffffu, 2}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 0, 0x80000000u}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 0, 0x7fffffffu}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_INTS, 0, 1}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_BYTES, 0, 1}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {0, 0, 1}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_TOP_8, 0, 1}, 0, 0, 0, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 0, 1}, A_CHARS, BDJ_OBJECT_LENGTH, 0x7fffffffu, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 0, 1}, A_T_RANGE, 4 * BDJ_C_PARAMS_COPY_OF_RANGE_CHARS_CHARS, INTS_ID, A_T_RANGE, LEFT, 0},
    {1, {A_CHARS, 0, 1}, 0, 0, 0, 0, LEFT, 0},
    {1, {A_CHARS, 0, 1}, 0, 0, 0, A_T_OTHER, LEFT, 0},
    {1, {A_CHARS, 0, 6}, 0, 0, 0, A_T_RANGE, STARVED, 0},
    /* clone: each kind of array; a table object, no array, forged lengths, no room */
    {2, {A_BYTES}, 0, 0, 0, 0, FINISHED, 0},
    {2, {A_CHARS}, 0, 0, 0, 0, FINISHED, 0},
    {2, {A_INTS}, 0, 0, 0, 0, FINISHED, 0},
    {2, {A_LONGS}, 0, 0, 0, 0, FINISHED, 0},
    {2, {A_BOOLS}, 0, 0, 0, 0, FINISHED, 0},
    {2, {A_REFS}, 0, 0, 0, 0, FINISHED, 0},
    {2, {A_INTS}, A_INTS, BDJ_OBJECT_LENGTH, 0, 0, FINISHED, 0},
    {2, {A_T_RANGE}, 0, 0, 0, 0, LEFT, 0},
    {2, {A_PLAIN}, 0, 0, 0, 0, LEFT, 0},
    {2, {A_TOP_8}, 0, 0, 0, 0, LEFT, 0},
    {2, {A_INTS}, A_INTS, BDJ_OBJECT_LENGTH, 0x7fffffffu, 0, LEFT, 0},
    {2, {A_LONGS}, A_LONGS, BDJ_OBJECT_LENGTH, 0x20000000u, 0, LEFT, 0},
    {2, {A_INTS}, 0, 0, 0, 0, STARVED, 0},
    /* intersection: a (0, 0, 10, 10), b (5, 5, 10, 10) */
    {3, {A_RECT_A, A_RECT_B}, 0, 0, 0, A_T_RECT, FINISHED, 0},
    {3, {A_RECT_B, A_RECT_B}, 0, 0, 0, A_T_RECT, FINISHED, 1},
    {3, {A_RECT_A, A_RECT_A}, 0, 0, 0, A_T_RECT, FINISHED, 3},
    {3, {A_RECT_A, A_RECT_B}, A_RECT_A, 16, 0x7fffffffu, A_T_RECT, FINISHED, 2},
    {3, {A_RECT_A, A_RECT_B}, A_RECT_A, 24, 0x80000000u, A_T_RECT, FINISHED, 4},
    {3, {A_RECT_A, A_SUB_RECT}, 0, 0, 0, A_T_RECT, LEFT, 0},
    {3, {A_SUB_RECT, A_RECT_A}, 0, 0, 0, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, 0}, 0, 0, 0, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, A_PLAIN}, 0, 0, 0, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, A_TOP_8}, 0, 0, 0, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, A_RECT_B}, A_T_RECT, 4 * BDJ_C_PARAMS_RECTANGLE_INTERSECTION_X, 8, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, A_RECT_B}, A_T_RECT, 4 * BDJ_C_PARAMS_RECTANGLE_INTERSECTION_HEIGHT, 32, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, A_RECT_B}, A_T_RECT, 4 * BDJ_C_PARAMS_RECTANGLE_INTERSECTION_CLASS, SUB_RECT_ID, A_T_RECT, LEFT, 0},
    {3, {A_RECT_A, A_RECT_B}, 0, 0, 0, 0, LEFT, 0},
    {3, {A_RECT_A, A_RECT_B}, 0, 0, 0, A_T_OTHER, LEFT, 0},
    {3, {A_RECT_A, A_RECT_B}, 0, 0, 0, A_T_RECT, STARVED, 0},
  };
  uint32_t classes = first, class_chunk = first + 16, methods = class_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_CLASS_RECORD_BYTES;
  uint32_t method_chunk = methods + 16, code = method_chunk + BDJ_TABLE_CHUNK_RECORDS * BDJ_METHOD_RECORD_BYTES;
  uint32_t rec = (code + 4 * 24 + 7) & ~7u, values = rec + 128, frames = values + 64 * BDJ_SLOT_BYTES;
  uint32_t end = (frames + 4 * BDJ_FRAME_RECORD_BYTES + 7) & ~7u;
  static uint8_t header[256];
  memcpy(header, block, sizeof header);
  set_word(BDJ_HEAP_TABLE_CLASS, TABLE_ID);
  set_word(classes, class_chunk);
  set_word(BDJ_HEAP_CLASS_DIRECTORY, classes);
  set_word(BDJ_HEAP_CLASS_DIRECTORY_CAPACITY, 1);
  static const struct { uint32_t id, flags, element, bytes; } kinds[] = {
    {STRING_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_STRING, 0, 24},
    {CHARS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY, 2, 0},
    {BYTES_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 1, 0},
    {BOOLS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_BOOLEAN_ARRAY, 1, 0},
    {INTS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_INT_ARRAY, 4, 0},
    {LONGS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 8, 0},
    {REFS_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_REF_ARRAY, 4, 0},
    {RECT_ID, BDJ_CLASS_IS_LIVE, 0, 32},
    {SUB_RECT_ID, BDJ_CLASS_IS_LIVE, 0, 32},
    {PLAIN_ID, BDJ_CLASS_IS_LIVE, 0, 48},
    {TABLE_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_ARRAY, 4, 0},
    {CALLER_ID, BDJ_CLASS_IS_LIVE | BDJ_CLASS_IS_LIBRARY, 0, 16},
  };
  for (unsigned k = 0; k < sizeof kinds / sizeof kinds[0]; k++) {
    uint32_t c = bdj_class_record(kinds[k].id);
    set_word(c + BDJ_CLASS_FLAGS, kinds[k].flags);
    set_word(c + BDJ_CLASS_ELEMENT_BYTES, kinds[k].element);
    set_word(c + BDJ_CLASS_INSTANCE_BYTES, kinds[k].bytes);
  }
  /* String's value at 16, its hash at 20 */
  set_word(bdj_class_record(STRING_ID) + BDJ_CLASS_STRING_FIELDS, 16u | (20u << 16));
  set_word(methods, method_chunk);
  set_word(BDJ_HEAP_METHOD_DIRECTORY, methods);
  set_word(BDJ_HEAP_METHOD_DIRECTORY_CAPACITY, 1);
  uint32_t mc = bdj_method_record(1), callee = bdj_method_record(2);
  set_word(mc + BDJ_METHOD_CODE, code);
  set_word(mc + BDJ_METHOD_CLASS, CALLER_ID);
  set_word(mc + BDJ_METHOD_MAX_LOCALS, 5);
  set_word(mc + BDJ_METHOD_ARG_SLOTS, 5);
  set_word(mc + BDJ_METHOD_FRAME_SLOTS, 12);
  set_word(callee + BDJ_METHOD_CLASS, PLAIN_ID);
  set_word(rec + BDJ_THREAD_FLAGS, BDJ_THREAD_IS_LIVE);
  set_word(rec + BDJ_THREAD_VALUES, values);
  set_word(rec + BDJ_THREAD_VALUES_LIMIT, 64);
  values_table(values, 64);
  set_word(rec + BDJ_THREAD_FRAMES, frames);
  set_word(rec + BDJ_THREAD_FRAMES_CAPACITY, 4);
  set_word(rec + BDJ_THREAD_ENTRY_DEPTH, 1);
  set_word(BDJ_HEAP_TOP, end);
  /* the tables, as tables.ts writes them for these classes */
  static const uint32_t bytes_words[] = {BDJ_C_CALL_STRING_FROM_BYTES, CHARS_ID};
  static const uint32_t range_words[] = {BDJ_C_CALL_COPY_OF_RANGE_CHARS, CHARS_ID};
  static const uint32_t rect_words[] = {BDJ_C_CALL_RECTANGLE_INTERSECTION, RECT_ID, 16, 20, 24, 28};
  static const uint32_t other_words[] = {BDJ_C_CALL_RECTANGLE_INIT, RECT_ID, 16, 20, 24, 28, 16, 20, 24, 28};
  static const struct { const uint32_t *w; uint32_t n; } tables[] = {{bytes_words, 2}, {range_words, 2}, {rect_words, 6}, {other_words, 10}};
  if (BDJ_C_PARAMS_STRING_FROM_BYTES_WORDS != 2 || BDJ_C_PARAMS_COPY_OF_RANGE_CHARS_WORDS != 2 || BDJ_C_PARAMS_RECTANGLE_INTERSECTION_WORDS != 6) {
    fail("the allocating calls' parameter tables are not the size the check lays out", 0);
  }
  uint32_t table_at[4];
  for (unsigned t = 0; t < 4; t++) {
    table_at[t] = bdj_alloc(BDJ_TABLE_PAYLOAD + 4 * tables[t].n);
    set_word(table_at[t] + BDJ_OBJECT_CLASS, TABLE_ID);
    set_word(table_at[t] + BDJ_OBJECT_LENGTH, tables[t].n);
    for (uint32_t i = 0; i < tables[t].n; i++) set_word(table_at[t] + BDJ_TABLE_PAYLOAD + 4 * i, tables[t].w[i]);
  }
  uint32_t s = bdj_alloc(24), bytes = bdj_alloc(24), high = bdj_alloc(24), name = bdj_alloc(24), name8 = bdj_alloc(24);
  uint32_t name_ = bdj_alloc(24), name_chars = bdj_alloc(32), name8_chars = bdj_alloc(24), name__chars = bdj_alloc(32);
  uint32_t chars = bdj_alloc(32), ints = bdj_alloc(32), longs = bdj_alloc(32), bools = bdj_alloc(24), refs = bdj_alloc(24);
  uint32_t rect_a = bdj_alloc(32), rect_b = bdj_alloc(32), sub_rect = bdj_alloc(32), plain = bdj_alloc(48);
  set_word(s + BDJ_OBJECT_CLASS, STRING_ID);
  set_word(s + 20, 0x1234u);
  set_word(bytes + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(bytes + BDJ_OBJECT_LENGTH, 8);
  memcpy(block + bytes + BDJ_OBJECT_HEADER_BYTES, "Hello, W", 8);
  set_word(high + BDJ_OBJECT_CLASS, BYTES_ID);
  set_word(high + BDJ_OBJECT_LENGTH, 4);
  set_word(high + BDJ_OBJECT_HEADER_BYTES, 0xff428041u);
  const uint32_t name_of[3] = {name, name8, name_}, chars_of[3] = {name_chars, name8_chars, name__chars};
  static const char *const spelled[3] = {"UTF-8", "utf8", "UTF_8"};
  for (unsigned i = 0; i < 3; i++) {
    uint32_t n = (uint32_t)strlen(spelled[i]);
    set_word(name_of[i] + BDJ_OBJECT_CLASS, STRING_ID);
    set_word(name_of[i] + 16, chars_of[i]);
    set_word(chars_of[i] + BDJ_OBJECT_CLASS, CHARS_ID);
    set_word(chars_of[i] + BDJ_OBJECT_LENGTH, n);
    for (uint32_t j = 0; j < n; j++) put_half(chars_of[i] + BDJ_OBJECT_HEADER_BYTES + 2 * j, (uint16_t)spelled[i][j]);
  }
  set_word(chars + BDJ_OBJECT_CLASS, CHARS_ID);
  set_word(chars + BDJ_OBJECT_LENGTH, 6);
  for (uint32_t j = 0; j < 6; j++) put_half(chars + BDJ_OBJECT_HEADER_BYTES + 2 * j, (uint16_t)(0x61 + j + 0x100 * j));
  set_word(ints + BDJ_OBJECT_CLASS, INTS_ID);
  set_word(ints + BDJ_OBJECT_LENGTH, 3);
  for (uint32_t j = 0; j < 3; j++) set_word(ints + BDJ_OBJECT_HEADER_BYTES + 4 * j, 0x01020304u * (j + 1));
  set_word(longs + BDJ_OBJECT_CLASS, LONGS_ID);
  set_word(longs + BDJ_OBJECT_LENGTH, 2);
  for (uint32_t j = 0; j < 4; j++) set_word(longs + BDJ_OBJECT_HEADER_BYTES + 4 * j, 0x89abcdefu + j);
  set_word(bools + BDJ_OBJECT_CLASS, BOOLS_ID);
  set_word(bools + BDJ_OBJECT_LENGTH, 3);
  set_word(bools + BDJ_OBJECT_HEADER_BYTES, 0x00010001u);
  set_word(refs + BDJ_OBJECT_CLASS, REFS_ID);
  set_word(refs + BDJ_OBJECT_LENGTH, 2);
  set_word(refs + BDJ_OBJECT_HEADER_BYTES, plain);
  set_word(refs + BDJ_OBJECT_HEADER_BYTES + 4, s);
  const uint32_t rect_of[3] = {rect_a, rect_b, sub_rect};
  static const int32_t rect_is[3][4] = {{0, 0, 10, 10}, {5, 5, 10, 10}, {0, 0, 10, 10}};
  for (unsigned i = 0; i < 3; i++) {
    set_word(rect_of[i] + BDJ_OBJECT_CLASS, i == 2 ? SUB_RECT_ID : RECT_ID);
    for (unsigned j = 0; j < 4; j++) set_word(rect_of[i] + 16 + 4 * j, (uint32_t)rect_is[i][j]);
  }
  set_word(plain + BDJ_OBJECT_CLASS, PLAIN_ID);
  uint32_t top = word(BDJ_HEAP_TOP);
  if (top != plain + 48) fail("the objects are not where the allocator puts them", top);
  const uint32_t stand_in[] = {
    s, bytes, high, name, name8, name_, chars, ints, longs, bools, refs, rect_a, rect_b, sub_rect, plain, top - 8,
    table_at[0], table_at[1], table_at[2], table_at[3],
  };
  uint32_t from = table_at[0], span = top - from;
  static uint8_t initial[2048], before[2048];
  if (span > sizeof initial) fail("the objects take more than the check keeps", span);
  memcpy(initial, block + from, span);
  unsigned passed = 0;
  const unsigned nruns = sizeof runs / sizeof runs[0];
  uint32_t done_was[NCASES], left_was[NCASES];
  unsigned want_done[NCASES] = {0}, want_left[NCASES] = {0};
  for (unsigned k = 0; k < NCASES; k++) {
    done_was[k] = bdj_c_call_count(cases[k].call, BDJ_C_DONE);
    left_was[k] = bdj_c_call_count(cases[k].call, BDJ_C_LEAVE);
  }
  for (unsigned r = 0; r < nruns; r++) {
    const s_small *run = &runs[r];
    unsigned k = run->k;
#define RESOLVE(v) ((v) >= A_S && (v) <= A_T_OTHER ? stand_in[(v) - A_S] : (v))
    memcpy(block + from, initial, span);
    uint32_t nc = 0;
    for (uint32_t i = 0; i < cases[k].nargs; i++) {
      set_word(code + 4 * nc++, I);
      set_word(code + 4 * nc++, i);
    }
    /* copyOfRange static, the others on a receiver (a null one is the loop's own NullPointerException, before any call) */
    set_word(code + 4 * nc++, k == 1 ? BDJ_QUICK_INVOKESTATIC : BDJ_QUICK_INVOKESPECIAL);
    set_word(code + 4 * nc++, 2);
    set_word(code + 4 * nc++, 0);
    set_word(code + 4 * nc++, cases[k].answers ? 0xac : 0xb1);
    set_word(mc + BDJ_METHOD_CODE_LENGTH, nc);
    set_word(mc + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_IS_STATIC | (cases[k].answers ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(mc + BDJ_METHOD_SHAPE, 5 | (cases[k].answers << 16));
    set_word(callee + BDJ_METHOD_FLAGS, BDJ_METHOD_IS_LIVE | BDJ_METHOD_HAS_INTRINSIC | (k == 1 ? BDJ_METHOD_IS_STATIC : 0) |
                                            (cases[k].answers ? 0 : BDJ_METHOD_RETURNS_VOID));
    set_word(callee + BDJ_METHOD_ARG_SLOTS, cases[k].nargs);
    set_word(callee + BDJ_METHOD_SHAPE, cases[k].nargs | (cases[k].answers << 16));
    set_word(callee + BDJ_METHOD_C_CALL, cases[k].call);
    set_word(callee + BDJ_METHOD_C_PARAMS, run->table == 0 ? 0 : RESOLVE(run->table) + BDJ_TABLE_PAYLOAD);
    if (run->forge_obj != 0) {
      uint32_t at = RESOLVE(run->forge_obj) + run->forge_off + (run->forge_obj >= A_T_BYTES ? BDJ_TABLE_PAYLOAD : 0);
      set_word(at, RESOLVE(run->forge_value));
    }
    values_table(values, 64);
    set_word(rec + BDJ_THREAD_DEPTH, 1);
    set_word(frames + BDJ_FRAME_METHOD, 1);
    set_word(frames + BDJ_FRAME_BASE, 0);
    set_word(frames + BDJ_FRAME_PC, 0);
    set_word(frames + BDJ_FRAME_SP, 5);
    set_word(frames + BDJ_FRAME_END, 12);
    set_word(frames + BDJ_FRAME_FLAGS, 0);
    for (uint32_t i = 0; i < 5; i++) {
      set_word(values + i * BDJ_SLOT_BYTES, RESOLVE(run->local[i]));
      set_word(values + i * BDJ_SLOT_BYTES + 4, 0);
    }
    memcpy(before, block + from, span);
    uint32_t room_was = word(BDJ_HEAP_ROOM), used_was = word(BDJ_HEAP_USED), count_was = word(BDJ_HEAP_ALLOCATIONS);
    if (run->end == STARVED) set_word(BDJ_HEAP_ROOM, 0);
    uint32_t room_run = word(BDJ_HEAP_ROOM);
    bdj_trace_max = 0;
    int32_t exit = bdj_run(rec, 1000);
    uint32_t top_after = word(BDJ_HEAP_TOP);
    if (bdj_trace_max >= top_after) fail("an allocating C call read or wrote at or past the top", r);
    int same = memcmp(before, block + from, span) == 0 && top_after == top && word(BDJ_HEAP_ROOM) == room_run &&
               word(BDJ_HEAP_USED) == used_was && word(BDJ_HEAP_ALLOCATIONS) == count_was;
    int ok = 0;
    if (run->end == LEFT || run->end == STARVED) {
      ok = exit == BDJ_EXIT_CALL && word(rec + BDJ_THREAD_EXIT_B) == 2 && same;
      if (!ok) fail(run->end == LEFT ? "an allocating C call it must leave was not left to TypeScript as it was" : "an allocating C call with no room was not left to TypeScript as it was", r);
      want_left[k]++;
    } else {
      want_done[k]++;
      /* the one object, at the old top, of the size its header says (rounded to 8), the allocator's words moved by it */
      uint32_t made = k == 0 ? word(s + 16) : word(values);
      uint32_t id = made == top ? word(made + BDJ_OBJECT_CLASS) : 0, n = made == top ? word(made + BDJ_OBJECT_LENGTH) : 0;
      uint32_t eb = id == RECT_ID ? 0 : word(bdj_class_record(id) + BDJ_CLASS_ELEMENT_BYTES);
      uint32_t size = id == RECT_ID ? 32 : (BDJ_OBJECT_HEADER_BYTES + n * eb + 7) & ~7u;
      uint32_t at = made + BDJ_OBJECT_HEADER_BYTES;
      if (exit != BDJ_EXIT_RETURNED || made != top || top_after != top + size || id == 0) {
        fail("an allocating C call it must finish did not make its object at the top", r);
      } else if (word(made + BDJ_OBJECT_HASH) != 0 || word(made + BDJ_OBJECT_MONITOR) != 0 ||
                 word(BDJ_HEAP_USED) != used_was + size || word(BDJ_HEAP_ROOM) != room_was - size ||
                 word(BDJ_HEAP_ALLOCATIONS) != count_was + 1 ||
                 ((block[BDJ_HEAP_HEADER_BYTES + (made >> 6)] >> ((made >> 3) & 7)) & 1) == 0) {
        fail("an allocating C call's object or the allocator's words are not as bdj_alloc leaves them", r);
      } else if (k == 0 && (id != CHARS_ID || n != run->local[3] || word(s + 20) != 0x1234u)) {
        fail("String(byte[], int, int, String) did not set a char[] of the range as the value, the hash untouched", r);
      } else if (k == 1 && (id != CHARS_ID || n != run->local[2] - run->local[1])) {
        fail("copyOfRange did not make a char[] of to - from chars", r);
      } else if (k == 2 && (id != word(RESOLVE(run->local[0]) + BDJ_OBJECT_CLASS) || n != word(RESOLVE(run->local[0]) + BDJ_OBJECT_LENGTH))) {
        fail("clone did not make an array of the original's class and length", r);
      } else if (k == 3 && (id != RECT_ID || n != 0)) {
        fail("intersection did not make a Rectangle", r);
      } else {
        ok = 1;
        uint32_t src = RESOLVE(run->local[k == 0 ? 1 : 0]) + BDJ_OBJECT_HEADER_BYTES;
        for (uint32_t i = 0; ok && i < n; i++) {
          if (k == 0) ok = get_half(at + 2 * i) == block[src + run->local[2] + i];
          if (k == 1) ok = get_half(at + 2 * i) == (run->local[1] + i < 6 ? get_half(src + 2 * (run->local[1] + i)) : 0);
        }
        if (k == 2) ok = memcmp(block + at, block + src, n * eb) == 0;
        if (k == 3) {
          for (uint32_t j = 0; ok && j < 4; j++) ok = (int32_t)word(at + 4 * j) == rects[run->want][j];
        }
        /* nothing but the new object and (for the String) its receiver's value changed */
        if (ok && k == 0) set_word(s + 16, 0);
        if (ok && memcmp(before, block + from, span) != 0) ok = 0;
        if (!ok) fail("an allocating C call's object holds the wrong contents, or it changed another", r);
      }
    }
    if (ok) passed++;
    /* put back the allocation */
    if (top_after != top) {
      memset(block + top, 0, top_after - top);
      block[BDJ_HEAP_HEADER_BYTES + (top >> 6)] &= (uint8_t)~(1u << ((top >> 3) & 7));
      set_word(BDJ_HEAP_TOP, top);
    }
    set_word(BDJ_HEAP_ROOM, room_was);
    set_word(BDJ_HEAP_USED, used_was);
    set_word(BDJ_HEAP_ALLOCATIONS, count_was);
#undef RESOLVE
  }
  for (unsigned k = 0; k < NCASES; k++) {
    if (bdj_c_call_count(cases[k].call, BDJ_C_DONE) - done_was[k] != want_done[k] || bdj_c_call_count(cases[k].call, BDJ_C_LEAVE) - left_was[k] != want_left[k]) {
      fail("an allocating C call's answers were not counted", k);
    }
  }
  if (passed == nruns) {
    printf("native-check: String(byte[], int, int, String), Arrays.copyOfRange, Object.clone of arrays and Rectangle.intersection each made one object at the top (header, contents, the allocator's words); bytes of 0x80 or more, other names, ranges outside, forged receivers, classes, lengths, tables and field offsets, and no room left to TypeScript, the block and the allocator untouched, no access at or past the top\n");
  } else {
    fail("not every run of the allocating C calls passed", passed);
  }
  memcpy(block + from, initial, span);
  memcpy(block, header, sizeof header);
  values_untable(values);
  memset(block + first, 0, top - first);
  memset(block + BDJ_HEAP_HEADER_BYTES, 0, 2 * (((MAX_BYTES + 63) / 64 + 7) / 8 * 8));
}

int main(void) {
  /* 8-aligned, zeroed, laid out as Block lays out a new block of MAX_BYTES at most, all of it there from the start */
  block = calloc(1, MAX_BYTES);
  if (block == NULL) return 2;
  uint32_t first = lay_out();
  /* a base that is not 8-aligned is refused, leaving the block unattached */
  if (bdj_attach(block + 4) == 0 || bdj_base != NULL) fail("a block at an address that is not 8-aligned was attached", 0);
  if (bdj_attach(block) != 0 || bdj_base != block) fail("the block was not attached", 0);
  check_records(first);
  check_threads(first);
  check_loop(first);
  check_objects(first);
  check_calls(first);
  check_monitors(first);
  check_c_calls(first);
  check_native_marker(first);
  check_more_c_calls(first);
  check_bytecode_c_calls(first);
  check_param_c_calls(first);
  check_span_c_call(first);
  check_image_c_call(first);
  check_free_spans(first);
  check_collect(first);
  check_kernels(first);
  check_streams(first);
  check_inflate_c_call(first);
  check_small_c_calls(first);
  check_read_c_calls(first);
  check_alloc_c_calls(first);
  check_drawing(first);
  check_pixels(first);
  check_plane(first);
  check_fmod();

  static uint32_t at_of[LIVE], n_of[LIVE];
  static uint8_t fill_of[LIVE];
  unsigned live = 0, allocations = 0, frees = 0, refusals = 0;
  uint64_t live_sum = 0, allocated = 0;
  uint32_t rng = 20261215;
  for (unsigned step = 0; step < 8000; step++) {
    rng = rng * 1664525u + 1013904223u;
    unsigned r = rng >> 8;
    /* the first half only allocates: the room then is the limit less the bytes in use */
    if (step >= 4000 && live > 0 && r % 10 < 4) {
      unsigned i = (r / 10) % live;
      uint32_t at = at_of[i], n = n_of[i];
      for (uint32_t k = 0; k < n; k++) {
        if (block[at + k] != fill_of[i]) {
          fail("an allocation was overwritten", step);
          break;
        }
      }
      release(at, n);
      live_sum -= n;
      at_of[i] = at_of[live - 1];
      n_of[i] = n_of[live - 1];
      fill_of[i] = fill_of[live - 1];
      live--;
      frees++;
      continue;
    }
    uint32_t bytes = (r % 8 < 7) ? r % (BDJ_SIZE_CLASS_MAX_BYTES + 1) : 257 + r % 3000;
    uint32_t n = bytes <= 8 ? 8 : (bytes + 7) & ~7u;
    uint32_t at = bdj_alloc(bytes);
    if (at == 0) {
      refusals++;
      continue;
    }
    if (at % 8 != 0 || at < first || at + n > MAX_BYTES) fail("an allocation outside the block's objects", step);
    for (uint32_t k = 0; k < n; k++) {
      if (block[at + k] != 0) {
        fail("an allocation was not zeroed", step);
        break;
      }
    }
    if (live == LIVE) {
      fail("too many live allocations for the check", step);
      break;
    }
    uint8_t fill = (uint8_t)(1 + allocations % 255);
    memset(block + at, fill, n);
    at_of[live] = at;
    n_of[live] = n;
    fill_of[live] = fill;
    live++;
    allocations++;
    live_sum += n;
    allocated += n;
    if (word(BDJ_HEAP_USED) != live_sum) fail("the bytes in use are not the live sum", step);
    if ((int32_t)word(BDJ_HEAP_ROOM) != (int32_t)(LIMIT - allocated)) fail("the room is not the limit less the bytes allocated", step);
    if (step < 4000 && (int32_t)word(BDJ_HEAP_ROOM) != (int32_t)(LIMIT - word(BDJ_HEAP_USED))) fail("ROOM != LIMIT - USED", step);
    if (word(BDJ_HEAP_ALLOCATIONS) != allocations) fail("the allocation count is wrong", step);
  }
  for (unsigned i = 0; i < live; i++) {
    for (uint32_t k = 0; k < n_of[i]; k++) {
      if (block[at_of[i] + k] != fill_of[i]) {
        fail("an allocation was overwritten (at the end)", 8000);
        break;
      }
    }
  }
  if (allocations < 3000 || frees < 500 || refusals == 0) fail("too few allocations or frees to mean anything", 8000);
  check_reach();
  printf("native-check: %u allocations, %u frees, %u refused, %u live (%llu bytes), top %u of %u: %s\n", allocations, frees,
    refusals, live, (unsigned long long)live_sum, word(BDJ_HEAP_TOP), MAX_BYTES, failures == 0 ? "ok" : "FAILED");
  free(block);
  return failures == 0 ? 0 : 1;
}
