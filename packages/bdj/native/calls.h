/*
 * Original code for Seikou: the loop's small C calls of the class library's arithmetic and string routines (calls.c),
 * declared for c_call in loop.c, which calls each directly from its case.
 *
 * Each takes the call's argument slots in place from the block address `args` (8 bytes a slot, the receiver first for
 * an instance method, read through loop.c's C_ARG), the objects' bounds `first` and `top` (BDJ_REF_OK), and where it
 * counts the elements it reads or writes (`work`). Each answers C_DONE, its result (if any) written at `args`, or
 * C_LEAVE with nothing changed, in exactly the cases layout.json's entry of its C_CALL_ number names.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#ifndef BDJ_CALLS_H
#define BDJ_CALLS_H

#include "bdj.h"

/* C_CALL_TABLE_SIZE_FOR: HashMap.tableSizeFor(int cap). */
int bdj_call_table_size_for(uint32_t args);
/* C_CALL_LOWER_CASE_HASH: ASCIICaseInsensitiveComparator.lowerCaseHashCode(String). */
int bdj_call_lower_case_hash(uint32_t args, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_NAME_IS_VALID: Attributes.Name.isValid(String). */
int bdj_call_name_is_valid(uint32_t args, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_NORMALIZE: UnixFileSystem.normalize(String) of a path it returns unchanged. */
int bdj_call_normalize(uint32_t args, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_PARSE_INT: Integer.parseInt(String, int) of a number that fits an int, in radix 2 to 36. */
int bdj_call_parse_int(uint32_t args, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_BIG_MUL_ADD: BigInteger.mulAdd(int[] out, int[] in, int offset, int len, int k). */
int bdj_call_big_mul_add(uint32_t args, uint32_t *work);
/* C_CALL_BIG_ADD_ONE: BigInteger.addOne(int[] a, int offset, int mlen, int carry). */
int bdj_call_big_add_one(uint32_t args, uint32_t *work);
/* C_CALL_BIG_DESTRUCTIVE_MUL_ADD: BigInteger.destructiveMulAdd(int[] x, int y, int z). */
int bdj_call_big_destructive_mul_add(uint32_t args, uint32_t *work);
/* C_CALL_B2I_BIG: ByteArrayAccess.b2iBig(byte[] in, int inOfs, int[] out, int outOfs, int len). */
int bdj_call_b2i_big(uint32_t args, uint32_t *work);
/* C_CALL_SHA_COMPRESS: SHA.implCompress0(byte[], int), its parameter table at `params` (C_PARAMS_SHA_COMPRESS_WORDS words). */
int bdj_call_sha_compress(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_ARRAY_LIST_GET: ArrayList.get(int), its parameter table at `params` (C_PARAMS_ARRAY_LIST_GET_WORDS words). */
int bdj_call_array_list_get(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_DIRECT_GET_RGB: DirectColorModel.getRGB(int), its parameter table at `params` (C_PARAMS_DIRECT_GET_RGB_WORDS words). */
int bdj_call_direct_get_rgb(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/*
 * C_CALL_DIS_READ_INT (`bytes` 4) and C_CALL_DIS_READ_UNSIGNED_SHORT (`bytes` 2): DataInputStream's read of that many
 * bytes over a ByteArrayInputStream, its parameter table at `params` (C_PARAMS_DIS_READ_WORDS words), `token` the
 * calling thread's monitor token.
 */
int bdj_call_dis_read(uint32_t args, uint32_t params, uint32_t bytes, uint32_t token, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_MANIFEST_READ_LINE: Manifest$FastInputStream.readLine(byte[], int, int), its parameter table at `params`. */
int bdj_call_manifest_read_line(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/*
 * C_CALL_STRING_FROM_BYTES: String(byte[], int, int, String) of ASCII bytes in UTF-8, its parameter table at `params`
 * (C_PARAMS_STRING_FROM_BYTES_WORDS words). Allocates the value once, after every test.
 */
int bdj_call_string_from_bytes(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_COPY_OF_RANGE_CHARS: Arrays.copyOfRange(char[], int, int), its parameter table at `params`. Allocates the copy once. */
int bdj_call_copy_of_range_chars(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_CLONE_ARRAY: Object.clone() of an array. Allocates the copy once, after every test. */
int bdj_call_clone_array(uint32_t args, uint32_t first, uint32_t top, uint32_t *work);
/* C_CALL_RECTANGLE_INTERSECTION: Rectangle.intersection(Rectangle), its parameter table at `params`. Allocates the result once. */
int bdj_call_rectangle_intersection(uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/*
 * C_CALL_RECTANGLE_IS_EMPTY to C_CALL_RECTANGLE_RESIZE (`which`): Rectangle's reads and stores of its four fields, the
 * parameter table at `params` (C_PARAMS_RECTANGLE_FIELDS_WORDS words). Allocates nothing.
 */
int bdj_call_rectangle_fields(uint32_t which, uint32_t args, uint32_t params, uint32_t first, uint32_t top, uint32_t *work);
/*
 * C_CALL_SET_PIXELS_INTS and C_CALL_SET_PIXELS_BYTES (consumer.c): the copy loop of BDImageConsumer.setPixels at its
 * hooked goto, over the frame's locals at the block address `locals` (8 bytes a slot, `max_locals` of them), its
 * parameter table at `params` (C_PARAMS_SET_PIXELS_WORDS words), `flags` PIXELS_BYTES for the byte[] overload, the
 * method's code `code_length` words. C_DONE with the rows converted, locals 9 and 10 set, the pc the frame goes on at
 * in *next_pc and the pixels written in *work; C_LEAVE otherwise, with nothing written.
 */
int bdj_hook_set_pixels(uint32_t locals, uint32_t max_locals, uint32_t params, uint32_t flags, uint32_t code_length, uint32_t first, uint32_t top, uint32_t *work, uint32_t *next_pc);

/*
 * C_CALL_BYTE_RUN (runs.c): a run of small bytes copied into chars at its hooked goto, over the frame's locals at the
 * block address `locals` (`max_locals` of them) as its parameter table at `params` (C_PARAMS_BYTE_RUN_WORDS words)
 * names them. C_DONE with the chars and the two counters written, the pc the frame goes on at in *next_pc and the
 * chars written in *work; C_LEAVE otherwise, with nothing written.
 */
int bdj_hook_byte_run(uint32_t locals, uint32_t max_locals, uint32_t params, uint32_t code_length, uint32_t *work, uint32_t *next_pc);

/*
 * C_CALL_BYTES_WIDEN (runs.c): the bytes a counter still counts widened into chars at its hooked goto, as
 * bdj_hook_byte_run with a table of C_PARAMS_BYTES_WIDEN_WORDS words. C_DONE with the chars written and the counter
 * left at -1; C_LEAVE otherwise, with nothing written.
 */
int bdj_hook_bytes_widen(uint32_t locals, uint32_t max_locals, uint32_t params, uint32_t code_length, uint32_t *work, uint32_t *next_pc);

#endif
