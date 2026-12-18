/*
 * Original code for Seikou: the loop's small C calls of the class library's arithmetic and string routines, none of
 * which allocates: HashMap.tableSizeFor, the jar manifest's ASCIICaseInsensitiveComparator.lowerCaseHashCode and
 * Attributes.Name.isValid, UnixFileSystem.normalize of a path it returns as it is, Integer.parseInt of a short decimal
 * number, BigInteger's mulAdd, addOne and destructiveMulAdd, ByteArrayAccess.b2iBig, and one block of SHA-1
 * (SHA.implCompress0). Each is written from what the Java method is documented and observed to do (the Java SE API
 * documentation where the method is public, and the results of the class library's own code compared with these in
 * tests/bdj/native-differential.test.ts) and from published algorithms (SHA-1 from FIPS 180-4; multi-word
 * multiply-and-add as schoolbook arithmetic), not from the class library's code or from the TypeScript intrinsics
 * derived from it. layout.json's entry of each C_CALL_ number states the cases it finishes; every other case is left to
 * TypeScript with nothing changed.
 *
 * Included in exports.c after loop.c (whose C_ARG, C_PARAM, c_done, object_class, string_fields, array_of and
 * int_field_ok it uses) and arrays.h, before draw.c.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "calls.h"
#include "arrays.h"

/*
 * The chars of the String at `s`: 1 with the address of its first char in *at and their count in *n when `s` is a
 * live CLASS_IS_STRING instance holding its fields below the top and its value is a char[] whose elements lie below
 * the top; 0 otherwise (null included).
 */
static inline int call_string_chars(uint32_t first, uint32_t top, uint32_t s, uint32_t *at, uint32_t *n) {
  uint32_t fields = string_fields(first, top, s, 1);
  if (fields == 0) return 0;
  uint32_t value = bdj_u32(s + (fields & 0xffffu));
  if (!array_of(first, top, value, BDJ_CLASS_IS_CHAR_ARRAY, 2, n)) return 0;
  *at = value + BDJ_OBJECT_HEADER_BYTES;
  return 1;
}

/* The address of element 0 of the int[] at `ref`, its length in *n, when the kernels' array check passes it; else 0. */
static inline uint32_t call_ints(uint32_t ref, uint32_t *n) {
  return bdj_int_array_length(ref, n) == BDJ_KERNEL_OK ? ref + BDJ_OBJECT_HEADER_BYTES : 0;
}

int bdj_call_table_size_for(uint32_t args) {
  uint32_t n = C_ARG(0) - 1u;
  n |= n >> 1;
  n |= n >> 2;
  n |= n >> 4;
  n |= n >> 8;
  n |= n >> 16;
  if ((n & 0x80000000u) != 0) return c_done(args, 1);
  if (n >= 0x40000000u) return c_done(args, 0x40000000u);
  return c_done(args, n + 1u);
}

/* 'A' to 'Z' as 'a' to 'z'; every other char as it is. */
static inline uint32_t ascii_lower(uint32_t c) {
  return c - 'A' <= 'Z' - 'A' ? c + ('a' - 'A') : c;
}

int bdj_call_lower_case_hash(uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t at, n;
  if (!call_string_chars(first, top, C_ARG(0), &at, &n)) return BDJ_C_LEAVE;
  uint32_t h = 0;
  for (uint32_t i = 0; i < n; i++) h = 31u * h + ascii_lower(bdj_u16(at + 2u * i));
  *work = n;
  return c_done(args, h);
}

/* An ASCII letter or digit, '_' or '-'. */
static inline int name_char(uint32_t c) {
  return c - 'a' <= 'z' - 'a' || c - 'A' <= 'Z' - 'A' || c - '0' <= 9u || c == '_' || c == '-';
}

int bdj_call_name_is_valid(uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t at, n;
  if (!call_string_chars(first, top, C_ARG(0), &at, &n)) return BDJ_C_LEAVE;
  if (n == 0 || n > 70) return c_done(args, 0);
  for (uint32_t i = 0; i < n; i++) {
    if (!name_char(bdj_u16(at + 2u * i))) {
      *work = i + 1;
      return c_done(args, 0);
    }
  }
  *work = n;
  return c_done(args, 1);
}

int bdj_call_normalize(uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t self = C_ARG(0), path = C_ARG(1);
  uint32_t at, n;
  if (self == 0 || object_class(first, top, self) == 0) return BDJ_C_LEAVE;
  if (!call_string_chars(first, top, path, &at, &n)) return BDJ_C_LEAVE;
  uint32_t prev = 0;
  for (uint32_t i = 0; i < n; i++) {
    uint32_t c = bdj_u16(at + 2u * i);
    /* a doubled '/': the path changes */
    if (prev == '/' && c == '/') return BDJ_C_LEAVE;
    prev = c;
  }
  /* a trailing '/' ("/" itself included): the path changes, or is answered as the method's own "/" */
  if (prev == '/') return BDJ_C_LEAVE;
  *work = n;
  return c_done(args, path);
}

int bdj_call_parse_int(uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t at, n;
  if (C_ARG(1) != 10u || !call_string_chars(first, top, C_ARG(0), &at, &n) || n == 0) return BDJ_C_LEAVE;
  uint32_t i = bdj_u16(at) == '-' ? 1u : 0u;
  if (n - i < 1u || n - i > 9u) return BDJ_C_LEAVE;
  uint32_t value = 0;
  for (uint32_t k = i; k < n; k++) {
    uint32_t d = bdj_u16(at + 2u * k) - '0';
    if (d > 9u) return BDJ_C_LEAVE;
    value = value * 10u + d;
  }
  *work = n;
  return c_done(args, i != 0 ? 0u - value : value);
}

int bdj_call_big_mul_add(uint32_t args, uint32_t *work) {
  int32_t offset = as_i32(C_ARG(2)), len = as_i32(C_ARG(3));
  uint32_t k = C_ARG(4);
  uint32_t on, in_n;
  uint32_t out = call_ints(C_ARG(0), &on), in = call_ints(C_ARG(1), &in_n);
  if (out == 0 || in == 0 || len < 0 || (uint32_t)len > in_n) return BDJ_C_LEAVE;
  if (offset < 0 || on == 0 || (uint32_t)offset > on - 1u || (uint32_t)len > on - (uint32_t)offset) return BDJ_C_LEAVE;
  /* from the word offset places above the least significant, down: o - len + 1 >= 0 by the tests above */
  uint32_t o = on - (uint32_t)offset - 1u;
  uint64_t carry = 0;
  for (int32_t j = len - 1; j >= 0; j--, o--) {
    uint64_t p = (uint64_t)bdj_u32(in + 4u * (uint32_t)j) * k + bdj_u32(out + 4u * o) + carry;
    bdj_set_u32(out + 4u * o, (uint32_t)p);
    carry = p >> 32;
  }
  *work = (uint32_t)len;
  return c_done(args, (uint32_t)carry);
}

int bdj_call_big_add_one(uint32_t args, uint32_t *work) {
  uint32_t offset = C_ARG(1), carry = C_ARG(3);
  int32_t mlen = as_i32(C_ARG(2));
  uint32_t n;
  uint32_t a = call_ints(C_ARG(0), &n);
  if (a == 0) return BDJ_C_LEAVE;
  /* the index in 32-bit arithmetic, wrapping as Java's */
  int32_t o = as_i32(n - 1u - (uint32_t)mlen - offset);
  if (o < 0 || (uint32_t)o >= n) return BDJ_C_LEAVE;
  uint64_t t = (uint64_t)bdj_u32(a + 4u * (uint32_t)o) + carry;
  bdj_set_u32(a + 4u * (uint32_t)o, (uint32_t)t);
  uint32_t touched = 1;
  uint32_t answer = 1;
  if ((t >> 32) == 0) {
    answer = 0;
  } else {
    /* each step takes o down by one, so at most o + 1 steps; mlen wraps as Java's */
    for (mlen = as_i32((uint32_t)mlen - 1u); mlen >= 0; mlen = as_i32((uint32_t)mlen - 1u)) {
      if (--o < 0) break;
      uint32_t v = bdj_u32(a + 4u * (uint32_t)o) + 1u;
      bdj_set_u32(a + 4u * (uint32_t)o, v);
      touched++;
      if (v != 0) {
        answer = 0;
        break;
      }
    }
  }
  *work = touched;
  return c_done(args, answer);
}

int bdj_call_big_destructive_mul_add(uint32_t args, uint32_t *work) {
  uint32_t y = C_ARG(1), z = C_ARG(2);
  uint32_t n;
  uint32_t x = call_ints(C_ARG(0), &n);
  if (x == 0 || n == 0) return BDJ_C_LEAVE;
  uint64_t carry = 0;
  for (uint32_t i = n; i-- > 0;) {
    uint64_t p = (uint64_t)y * bdj_u32(x + 4u * i) + carry;
    bdj_set_u32(x + 4u * i, (uint32_t)p);
    carry = p >> 32;
  }
  carry = z;
  for (uint32_t i = n; i-- > 0 && carry != 0;) {
    uint64_t s = (uint64_t)bdj_u32(x + 4u * i) + carry;
    bdj_set_u32(x + 4u * i, (uint32_t)s);
    carry = s >> 32;
  }
  *work = 2u * n;
  return BDJ_C_DONE;
}

int bdj_call_b2i_big(uint32_t args, uint32_t *work) {
  int32_t in_ofs = as_i32(C_ARG(1)), out_ofs = as_i32(C_ARG(3)), len = as_i32(C_ARG(4));
  uint32_t in_at, on;
  uint32_t out = call_ints(C_ARG(2), &on);
  if (out == 0 || len < 0 || (len & 3) != 0) return BDJ_C_LEAVE;
  if (bdj_array_span(C_ARG(0), 1, in_ofs, len, &in_at) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  uint32_t words = (uint32_t)len >> 2;
  if (out_ofs < 0 || (uint64_t)(uint32_t)out_ofs + words > on) return BDJ_C_LEAVE;
  uint32_t to = out + 4u * (uint32_t)out_ofs;
  for (uint32_t i = 0; i < words; i++) {
    uint32_t b = in_at + 4u * i;
    bdj_set_u32(to + 4u * i, (uint32_t)bdj_u8(b) << 24 | (uint32_t)bdj_u8(b + 1) << 16 | (uint32_t)bdj_u8(b + 2) << 8 | bdj_u8(b + 3));
  }
  *work = (uint32_t)len;
  return BDJ_C_DONE;
}

/* x rotated left by n (0 < n < 32). */
static inline uint32_t rotl32(uint32_t x, uint32_t n) {
  return (x << n) | (x >> (32u - n));
}

int bdj_call_sha_compress(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t r = C_ARG(0);
  /* the receiver: exactly this JVM's SHA, its two fields inside it */
  uint32_t rec = r == 0 ? 0 : object_class(first, top, r);
  if (rec == 0 || bdj_u32(r + BDJ_OBJECT_CLASS) != C_PARAM(p, BDJ_C_PARAMS_SHA_COMPRESS_CLASS)) return BDJ_C_LEAVE;
  uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
  uint32_t f_state = C_PARAM(p, BDJ_C_PARAMS_SHA_COMPRESS_STATE), f_w = C_PARAM(p, BDJ_C_PARAMS_SHA_COMPRESS_W);
  if (!int_field_ok(f_state, size) || !int_field_ok(f_w, size) || !BDJ_REF_OK(first, top, r, size)) return BDJ_C_LEAVE;
  uint32_t sn, wn;
  uint32_t state = call_ints(bdj_u32(r + f_state), &sn), w = call_ints(bdj_u32(r + f_w), &wn);
  if (state == 0 || w == 0 || sn < 5 || wn < 80) return BDJ_C_LEAVE;
  /* FIPS 180-4, 6.1.2: the message schedule from the 16 words already in W[0] to W[15] */
  for (uint32_t t = 16; t < 80; t++) {
    uint32_t v = bdj_u32(w + 4u * (t - 3)) ^ bdj_u32(w + 4u * (t - 8)) ^ bdj_u32(w + 4u * (t - 14)) ^ bdj_u32(w + 4u * (t - 16));
    bdj_set_u32(w + 4u * t, rotl32(v, 1));
  }
  uint32_t a = bdj_u32(state), b = bdj_u32(state + 4), c = bdj_u32(state + 8), d = bdj_u32(state + 12), e = bdj_u32(state + 16);
  for (uint32_t t = 0; t < 80; t++) {
    uint32_t f, k;
    if (t < 20) {
      f = (b & c) ^ (~b & d);
      k = 0x5a827999u;
    } else if (t < 40) {
      f = b ^ c ^ d;
      k = 0x6ed9eba1u;
    } else if (t < 60) {
      f = (b & c) ^ (b & d) ^ (c & d);
      k = 0x8f1bbcdcu;
    } else {
      f = b ^ c ^ d;
      k = 0xca62c1d6u;
    }
    uint32_t temp = rotl32(a, 5) + f + e + k + bdj_u32(w + 4u * t);
    e = d;
    d = c;
    c = rotl32(b, 30);
    b = a;
    a = temp;
  }
  bdj_set_u32(state, bdj_u32(state) + a);
  bdj_set_u32(state + 4, bdj_u32(state + 4) + b);
  bdj_set_u32(state + 8, bdj_u32(state + 8) + c);
  bdj_set_u32(state + 12, bdj_u32(state + 12) + d);
  bdj_set_u32(state + 16, bdj_u32(state + 16) + e);
  *work = 85;
  return BDJ_C_DONE;
}
