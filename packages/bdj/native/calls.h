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
/* C_CALL_PARSE_INT: Integer.parseInt(String, int) of a short decimal number. */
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

#endif
