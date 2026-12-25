/*
 * Original code for Seikou: the loop's small C calls of the class library's routines. These allocate nothing:
 * HashMap.tableSizeFor, the jar manifest's ASCIICaseInsensitiveComparator.lowerCaseHashCode and
 * Attributes.Name.isValid, UnixFileSystem.normalize of a path it returns as it is, Integer.parseInt of a number that
 * fits an int in any radix, BigInteger's mulAdd, addOne and destructiveMulAdd, ByteArrayAccess.b2iBig, and one block
 * of SHA-1 (SHA.implCompress0); and the reads of fields, streams and lists: ArrayList.get, DirectColorModel.getRGB(int),
 * DataInputStream.readInt and readUnsignedShort over a ByteArrayInputStream and Manifest.FastInputStream.readLine
 * within its buffer. The last four allocate one object each: String(byte[], int, int, String) of ASCII bytes in UTF-8,
 * Arrays.copyOfRange of a char[], Object.clone of an array and Rectangle.intersection (whose behaviour is taken from
 * the Java SE API documentation and the differential test, not from the class library's code or its intrinsic). And
 * Rectangle's plain reads and stores of its four public fields, which the Java SE API documentation states outright:
 * isEmpty, the constructor from a Rectangle, setBounds (both), reshape, setSize and resize. Each
 * is written from what the Java method is documented and observed to do (the Java SE API documentation where the
 * method is public, and the results of the class library's own code compared with these in
 * tests/bdj/native-differential.test.ts) and from published algorithms (SHA-1 from FIPS 180-4; multiply-and-add as
 * schoolbook arithmetic), not from the class library's code or from the TypeScript intrinsics derived from it.
 * layout.json's entry of each C_CALL_ number states the cases it finishes; every other case is left to TypeScript with
 * nothing changed. (BDRootWindow.isBackBufferClear, libbluray's, is in draw.c with libbluray's other drawing code.)
 *
 * Included in exports.c after loop.c (whose C_ARG, C_PARAM, c_done, object_class, string_fields, array_of,
 * int_field_ok, monitor_free and block_move it uses) and arrays.h, before draw.c.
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

/* The value of an ASCII digit or letter ('0' to '9' 0 to 9, 'a' to 'z' and 'A' to 'Z' 10 to 35); 36 for any other char. */
static inline uint32_t ascii_digit_value(uint32_t c) {
  if (c - '0' <= 9u) return c - '0';
  if (c - 'a' <= 'z' - 'a') return c - 'a' + 10u;
  if (c - 'A' <= 'Z' - 'A') return c - 'A' + 10u;
  return 36u;
}

int bdj_call_parse_int(uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t radix = C_ARG(1);
  uint32_t at, n;
  /* radix 2 to 36 (a negative one wraps past 34) */
  if (radix - 2u > 34u || !call_string_chars(first, top, C_ARG(0), &at, &n) || n == 0) return BDJ_C_LEAVE;
  uint32_t i = 0;
  int negative = 0;
  uint32_t c0 = bdj_u16(at);
  if (c0 < '0') {
    if (c0 == '-') negative = 1;
    else if (c0 != '+') return BDJ_C_LEAVE;
    /* a lone sign */
    if (n == 1) return BDJ_C_LEAVE;
    i = 1;
  }
  uint64_t value = 0;
  for (; i < n; i++) {
    uint32_t d = ascii_digit_value(bdj_u16(at + 2u * i));
    if (d >= radix) return BDJ_C_LEAVE;
    value = value * radix + d;
    /* past the magnitude of Integer.MIN_VALUE: an overflow whatever the sign */
    if (value > 0x80000000u) return BDJ_C_LEAVE;
  }
  if (!negative && value > 0x7fffffffu) return BDJ_C_LEAVE;
  *work = n;
  return c_done(args, negative ? 0u - (uint32_t)value : (uint32_t)value);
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

/*
 * The fields, the streams and the lists: ArrayList.get, DirectColorModel.getRGB(int), DataInputStream.readInt and
 * readUnsignedShort over a ByteArrayInputStream, and Manifest.FastInputStream.readLine within its buffer. Each reads
 * its classes' ids and field offsets from its parameter table (c_params).
 */

/*
 * The instance bytes of the object at `ref` when it is a live object of exactly the class `id` whose instance bytes all
 * lie below the top; 0 otherwise (null included).
 */
static inline uint32_t call_exact(uint32_t first, uint32_t top, uint32_t ref, uint32_t id) {
  uint32_t rec = ref == 0 ? 0 : object_class(first, top, ref);
  if (rec == 0 || bdj_u32(ref + BDJ_OBJECT_CLASS) != id) return 0;
  uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
  return BDJ_REF_OK(first, top, ref, size) ? size : 0;
}

/* Whether the parameters `from` to `to` of the table at `p` all name 4-byte fields inside an instance of `size` bytes. */
static inline int call_fields_ok(uint32_t p, uint32_t from, uint32_t to, uint32_t size) {
  for (uint32_t i = from; i <= to; i++) {
    if (!int_field_ok(C_PARAM(p, i), size)) return 0;
  }
  return 1;
}

/* The address of element 0 of the byte[] at `ref`, its length in *n, when the kernels' array check passes it; else 0. */
static inline uint32_t call_bytes(uint32_t ref, uint32_t *n) {
  return bdj_array_length(ref, 1, n) == BDJ_KERNEL_OK ? ref + BDJ_OBJECT_HEADER_BYTES : 0;
}

int bdj_call_array_list_get(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t list = C_ARG(0), index = C_ARG(1);
  uint32_t size = call_exact(first, top, list, C_PARAM(p, BDJ_C_PARAMS_ARRAY_LIST_GET_CLASS));
  if (size == 0 || !call_fields_ok(p, BDJ_C_PARAMS_ARRAY_LIST_GET_ELEMENT_DATA, BDJ_C_PARAMS_ARRAY_LIST_GET_SIZE, size)) return BDJ_C_LEAVE;
  uint32_t data = bdj_u32(list + C_PARAM(p, BDJ_C_PARAMS_ARRAY_LIST_GET_ELEMENT_DATA));
  int32_t count = bdj_i32(list + C_PARAM(p, BDJ_C_PARAMS_ARRAY_LIST_GET_SIZE));
  uint32_t n, table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
  if (data == 0 || !array_of(first, top, data, BDJ_CLASS_IS_REF_ARRAY, 4, &n)) return BDJ_C_LEAVE;
  if (table != 0 && bdj_u32(data + BDJ_OBJECT_CLASS) == table) return BDJ_C_LEAVE;
  /* index as unsigned: a negative one is past every size */
  if (count <= 0 || index >= (uint32_t)count || index >= n) return BDJ_C_LEAVE;
  *work = 1;
  return c_done(args, bdj_u32(data + BDJ_OBJECT_HEADER_BYTES + 4u * index));
}

/* The lowest set bit of `mask` when it is 255 shifted left by 0 to 24, in *shift: 1; else 0. */
static inline int byte_mask(uint32_t mask, uint32_t *shift) {
  for (uint32_t s = 0; s <= 24; s++) {
    if (mask == 255u << s) {
      *shift = s;
      return 1;
    }
  }
  return 0;
}

/*
 * The shifts of the DirectColorModel at `cm`, packed as bdj_pixels_direct takes them (red in the low byte, then green
 * and blue, and alpha in the top byte, PIXELS_NO_ALPHA for a model without one), in *shifts: 1; or 0, for a model
 * C_CALL_DIRECT_GET_RGB leaves. The model's parameters are those of that call at their indexes (C_PARAMS_DIRECT_GET_RGB_)
 * from `p`, which the caller has checked for the nine words: its class exactly, sRGB, not linear, not premultiplied,
 * each colour mask eight contiguous bits, and an alpha mask of eight contiguous bits or none, as supportsAlpha says.
 */
static inline int direct_shifts(uint32_t cm, uint32_t p, uint32_t first, uint32_t top, uint32_t *shifts) {
  uint32_t size = call_exact(first, top, cm, C_PARAM(p, BDJ_C_PARAMS_DIRECT_GET_RGB_CLASS));
  if (size == 0 || !call_fields_ok(p, BDJ_C_PARAMS_DIRECT_GET_RGB_RED_MASK, BDJ_C_PARAMS_DIRECT_GET_RGB_SRGB, size)) return 0;
#define FIELD(name) bdj_u32(cm + C_PARAM(p, BDJ_C_PARAMS_DIRECT_GET_RGB_##name))
  if (FIELD(SRGB) != 1 || FIELD(LINEAR) != 0 || FIELD(PREMULTIPLIED) != 0) return 0;
  uint32_t r, g, b, a = 0;
  if (!byte_mask(FIELD(RED_MASK), &r) || !byte_mask(FIELD(GREEN_MASK), &g) || !byte_mask(FIELD(BLUE_MASK), &b)) return 0;
  uint32_t alpha = FIELD(ALPHA_MASK), supports = FIELD(SUPPORTS_ALPHA);
  if (alpha == 0 ? supports != 0 : supports != 1 || !byte_mask(alpha, &a)) return 0;
#undef FIELD
  *shifts = r | (g << 8) | (b << 16) | ((alpha == 0 ? (uint32_t)BDJ_PIXELS_NO_ALPHA : a) << 24);
  return 1;
}

int bdj_call_direct_get_rgb(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t cm = C_ARG(0), pixel = C_ARG(1);
  uint32_t shifts;
  if (!direct_shifts(cm, p, first, top, &shifts)) return BDJ_C_LEAVE;
  uint32_t r = shifts & 255u, g = (shifts >> 8) & 255u, b = (shifts >> 16) & 255u, a = shifts >> 24;
  uint32_t argb = (a == BDJ_PIXELS_NO_ALPHA ? 0xff000000u : ((pixel >> a) & 255u) << 24) | ((pixel >> r) & 255u) << 16 | ((pixel >> g) & 255u) << 8 | ((pixel >> b) & 255u);
  *work = 1;
  return c_done(args, argb);
}

int bdj_call_dis_read(uint32_t args, uint32_t p, uint32_t bytes, uint32_t token, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t d = C_ARG(0);
  /* the DataInputStream, exactly, and its in: exactly a ByteArrayInputStream, its monitor free (read is synchronized) */
  uint32_t dsize = call_exact(first, top, d, C_PARAM(p, BDJ_C_PARAMS_DIS_READ_CLASS));
  if (dsize == 0 || !int_field_ok(C_PARAM(p, BDJ_C_PARAMS_DIS_READ_IN), dsize)) return BDJ_C_LEAVE;
  uint32_t in = bdj_u32(d + C_PARAM(p, BDJ_C_PARAMS_DIS_READ_IN));
  uint32_t isize = call_exact(first, top, in, C_PARAM(p, BDJ_C_PARAMS_DIS_READ_STREAM));
  if (isize == 0 || !call_fields_ok(p, BDJ_C_PARAMS_DIS_READ_BUF, BDJ_C_PARAMS_DIS_READ_COUNT, isize) || !monitor_free(in, token)) return BDJ_C_LEAVE;
  uint32_t n;
  uint32_t buf = call_bytes(bdj_u32(in + C_PARAM(p, BDJ_C_PARAMS_DIS_READ_BUF)), &n);
  int32_t pos = bdj_i32(in + C_PARAM(p, BDJ_C_PARAMS_DIS_READ_POS)), count = bdj_i32(in + C_PARAM(p, BDJ_C_PARAMS_DIS_READ_COUNT));
  if (buf == 0 || pos < 0 || (int64_t)count - pos < (int64_t)bytes || (uint64_t)(uint32_t)pos + bytes > n) return BDJ_C_LEAVE;
  uint32_t at = buf + (uint32_t)pos, v = 0;
  for (uint32_t i = 0; i < bytes; i++) v = v << 8 | bdj_u8(at + i);
  bdj_set_u32(in + C_PARAM(p, BDJ_C_PARAMS_DIS_READ_POS), (uint32_t)pos + bytes);
  *work = bytes;
  return c_done(args, v);
}

int bdj_call_manifest_read_line(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t s = C_ARG(0), b = C_ARG(1);
  int32_t off = as_i32(C_ARG(2)), len = as_i32(C_ARG(3));
  uint32_t size = call_exact(first, top, s, C_PARAM(p, BDJ_C_PARAMS_MANIFEST_READ_LINE_CLASS));
  if (size == 0 || !call_fields_ok(p, BDJ_C_PARAMS_MANIFEST_READ_LINE_BUF, BDJ_C_PARAMS_MANIFEST_READ_LINE_POS, size)) return BDJ_C_LEAVE;
  uint32_t bn, tn;
  uint32_t to = call_bytes(b, &bn);
  if (to == 0 || off < 0 || len < 0 || (int64_t)off + len > (int64_t)bn) return BDJ_C_LEAVE;
  if (len == 0) return c_done(args, 0);
  uint32_t buf = call_bytes(bdj_u32(s + C_PARAM(p, BDJ_C_PARAMS_MANIFEST_READ_LINE_BUF)), &tn);
  int32_t pos = bdj_i32(s + C_PARAM(p, BDJ_C_PARAMS_MANIFEST_READ_LINE_POS)), count = bdj_i32(s + C_PARAM(p, BDJ_C_PARAMS_MANIFEST_READ_LINE_COUNT));
  /* the bytes already buffered: an empty buffer is refilled from the stream under it */
  if (buf == 0 || pos < 0 || pos >= count || (uint32_t)count > tn) return BDJ_C_LEAVE;
  uint32_t avail = (uint32_t)(count - pos), n = (uint32_t)len < avail ? (uint32_t)len : avail;
  uint32_t from = buf + (uint32_t)pos, k = 0;
  int ended = 0;
  /* a line ends at LF alone (a CR before it is a byte of the line, and a CR alone ends nothing) */
  while (k < n) {
    if (bdj_u8(from + k++) == '\n') {
      ended = 1;
      break;
    }
  }
  /* neither a line's end nor len bytes in the buffer: the rest of the line needs a refill */
  if (!ended && k < (uint32_t)len) return BDJ_C_LEAVE;
  *work = k;
  block_move(to + (uint32_t)off, from, k);
  bdj_set_u32(s + C_PARAM(p, BDJ_C_PARAMS_MANIFEST_READ_LINE_POS), (uint32_t)pos + k);
  return c_done(args, k);
}

/*
 * The calls that allocate once: String(byte[], int, int, String) of ASCII bytes, Arrays.copyOfRange of a char[],
 * Object.clone of an array and Rectangle.intersection. Each makes every test first and then allocates its one object
 * through call_new (bdj_alloc), so that one finding no room changes nothing; the new object is then filled and stored
 * where the call puts it (the receiver's field, or the result slot) before the call returns. No collection runs inside
 * C: the object is reachable from the caller's frame or the receiver by the next slice boundary, where collections run.
 */

/*
 * A new object of class `id` of `bytes` bytes (the header included), its header written as new and newarray write one
 * (the class, no identity hash, no monitor, `length` in the length word), its payload zero (alloc.c): its address, or
 * 0 when the size passes what bdj_alloc takes or bdj_alloc finds no room, nothing changed then.
 */
static inline uint32_t call_new(uint32_t id, uint64_t bytes, uint32_t length) {
  if (bytes > BDJ_BLOCK_MAX_BYTES) return 0;
  uint32_t at = bdj_alloc((uint32_t)bytes);
  if (at == 0) return 0;
  bdj_set_u32(at + BDJ_OBJECT_CLASS, id);
  bdj_set_u32(at + BDJ_OBJECT_HASH, 0);
  bdj_set_u32(at + BDJ_OBJECT_MONITOR, 0);
  bdj_set_u32(at + BDJ_OBJECT_LENGTH, length);
  return at;
}

/* Whether `id` is a live char[] class (CLASS_IS_CHAR_ARRAY, 2 bytes an element). */
static inline int call_char_class(uint32_t id) {
  uint32_t rec = bdj_live_class(id);
  return rec != 0 && (bdj_u32(rec + BDJ_CLASS_FLAGS) & (BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY)) == (BDJ_CLASS_IS_ARRAY | BDJ_CLASS_IS_CHAR_ARRAY) &&
         bdj_u32(rec + BDJ_CLASS_ELEMENT_BYTES) == 2;
}

/* Whether the `n` chars at `at` are "utf-8" or "utf8", with 'A' to 'Z' taken as 'a' to 'z'. */
static inline int utf8_name(uint32_t at, uint32_t n) {
  static const char name[] = "utf-8";
  if (n != 4 && n != 5) return 0;
  for (uint32_t i = 0, k = 0; i < n; i++, k++) {
    /* "utf8" is "utf-8" without its '-' */
    if (n == 4 && k == 3) k++;
    if (ascii_lower(bdj_u16(at + 2u * i)) != (uint32_t)name[k]) return 0;
  }
  return 1;
}

int bdj_call_string_from_bytes(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t s = C_ARG(0), b = C_ARG(1), name = C_ARG(4);
  int32_t off = as_i32(C_ARG(2)), len = as_i32(C_ARG(3));
  uint32_t id = C_PARAM(p, BDJ_C_PARAMS_STRING_FROM_BYTES_CHARS);
  uint32_t fields = string_fields(first, top, s, 1);
  if (fields == 0 || !call_char_class(id)) return BDJ_C_LEAVE;
  uint32_t bn, at, n;
  uint32_t from = call_bytes(b, &bn);
  if (from == 0 || off < 0 || len < 0 || (int64_t)off + len > (int64_t)bn) return BDJ_C_LEAVE;
  if (!call_string_chars(first, top, name, &at, &n) || !utf8_name(at, n)) return BDJ_C_LEAVE;
  from += (uint32_t)off;
  for (uint32_t i = 0; i < (uint32_t)len; i++) {
    if (bdj_u8(from + i) >= 0x80u) return BDJ_C_LEAVE;
  }
  uint32_t value = call_new(id, BDJ_OBJECT_HEADER_BYTES + 2u * (uint64_t)(uint32_t)len, (uint32_t)len);
  if (value == 0) return BDJ_C_LEAVE;
  for (uint32_t i = 0; i < (uint32_t)len; i++) bdj_set_u16(value + BDJ_OBJECT_HEADER_BYTES + 2u * i, bdj_u8(from + i));
  bdj_set_u32(s + (fields & 0xffffu), value);
  *work = (uint32_t)len;
  return BDJ_C_DONE;
}

int bdj_call_copy_of_range_chars(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t o = C_ARG(0);
  int32_t from = as_i32(C_ARG(1)), to = as_i32(C_ARG(2));
  uint32_t id = C_PARAM(p, BDJ_C_PARAMS_COPY_OF_RANGE_CHARS_CHARS);
  uint32_t n;
  if (!call_char_class(id) || !array_of(first, top, o, BDJ_CLASS_IS_CHAR_ARRAY, 2, &n) || bdj_u32(o + BDJ_OBJECT_CLASS) != id) return BDJ_C_LEAVE;
  if (from < 0 || (uint32_t)from > n || to < from) return BDJ_C_LEAVE;
  /* below 2^31, from being at least 0 */
  uint32_t len = (uint32_t)((int64_t)to - from), kept = n - (uint32_t)from < len ? n - (uint32_t)from : len;
  uint32_t copy = call_new(id, BDJ_OBJECT_HEADER_BYTES + 2u * (uint64_t)len, len);
  if (copy == 0) return BDJ_C_LEAVE;
  block_move(copy + BDJ_OBJECT_HEADER_BYTES, o + BDJ_OBJECT_HEADER_BYTES + 2u * (uint32_t)from, 2u * kept);
  *work = len;
  return c_done(args, copy);
}

int bdj_call_clone_array(uint32_t args, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t o = C_ARG(0);
  uint32_t rec = o == 0 ? 0 : object_class(first, top, o);
  if (rec == 0 || (bdj_u32(rec + BDJ_CLASS_FLAGS) & BDJ_CLASS_IS_ARRAY) == 0) return BDJ_C_LEAVE;
  uint32_t id = bdj_u32(o + BDJ_OBJECT_CLASS), table = bdj_u32(BDJ_HEAP_TABLE_CLASS);
  if (table != 0 && id == table) return BDJ_C_LEAVE;
  uint32_t eb = bdj_u32(rec + BDJ_CLASS_ELEMENT_BYTES), n;
  if ((eb != 1 && eb != 2 && eb != 4 && eb != 8) || !array_of(first, top, o, 0, eb, &n)) return BDJ_C_LEAVE;
  uint32_t copy = call_new(id, BDJ_OBJECT_HEADER_BYTES + (uint64_t)n * eb, n);
  if (copy == 0) return BDJ_C_LEAVE;
  block_move(copy + BDJ_OBJECT_HEADER_BYTES, o + BDJ_OBJECT_HEADER_BYTES, n * eb);
  *work = n;
  return c_done(args, copy);
}

int bdj_call_rectangle_intersection(uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t a = C_ARG(0), b = C_ARG(1);
  uint32_t id = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_CLASS);
  uint32_t size = call_exact(first, top, a, id);
  if (size == 0 || call_exact(first, top, b, id) != size) return BDJ_C_LEAVE;
  if (!call_fields_ok(p, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_X, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_HEIGHT, size)) return BDJ_C_LEAVE;
  uint32_t fx = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_X), fy = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_Y);
  uint32_t fw = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_WIDTH), fh = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_INTERSECTION_HEIGHT);
  int64_t ax = bdj_i32(a + fx), ay = bdj_i32(a + fy), bx = bdj_i32(b + fx), by = bdj_i32(b + fy);
  int64_t ar = ax + bdj_i32(a + fw), ab = ay + bdj_i32(a + fh), br = bx + bdj_i32(b + fw), bb = by + bdj_i32(b + fh);
  int64_t x = ax > bx ? ax : bx, y = ay > by ? ay : by;
  int64_t w = (ar < br ? ar : br) - x, h = (ab < bb ? ab : bb) - y;
  if (w < INT32_MIN) w = INT32_MIN;
  if (h < INT32_MIN) h = INT32_MIN;
  uint32_t r = call_new(id, size, 0);
  if (r == 0) return BDJ_C_LEAVE;
  bdj_set_u32(r + fx, (uint32_t)x);
  bdj_set_u32(r + fy, (uint32_t)y);
  bdj_set_u32(r + fw, (uint32_t)w);
  bdj_set_u32(r + fh, (uint32_t)h);
  *work = 4;
  return c_done(args, r);
}

/*
 * The instance bytes of the object at `ref` when it is a live object whose class is assignable to the class `id`
 * (exactly that class when `exact`) and whose instance bytes all lie below the top; 0 otherwise (null included).
 */
static inline uint32_t call_rectangle(uint32_t first, uint32_t top, uint32_t ref, uint32_t id, int exact) {
  if (exact) return call_exact(first, top, ref, id);
  uint32_t rec = ref == 0 ? 0 : object_class(first, top, ref);
  if (rec == 0 || !bdj_is_assignable(bdj_u32(ref + BDJ_OBJECT_CLASS), id)) return 0;
  uint32_t size = bdj_u32(rec + BDJ_CLASS_INSTANCE_BYTES);
  return BDJ_REF_OK(first, top, ref, size) ? size : 0;
}

int bdj_call_rectangle_fields(uint32_t which, uint32_t args, uint32_t p, uint32_t first, uint32_t top, uint32_t *work) {
  uint32_t r = C_ARG(0), id = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_CLASS);
  int exact = which == BDJ_C_CALL_RECTANGLE_SET_BOUNDS_FROM || which == BDJ_C_CALL_RECTANGLE_SET_BOUNDS || which == BDJ_C_CALL_RECTANGLE_SET_SIZE;
  uint32_t size = call_rectangle(first, top, r, id, exact);
  if (size == 0 || !call_fields_ok(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_X, BDJ_C_PARAMS_RECTANGLE_FIELDS_HEIGHT, size)) return BDJ_C_LEAVE;
  uint32_t fx = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_X), fy = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_Y);
  uint32_t fw = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_WIDTH), fh = C_PARAM(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_HEIGHT);
  switch (which) {
    case BDJ_C_CALL_RECTANGLE_IS_EMPTY:
      *work = 2;
      return c_done(args, bdj_i32(r + fw) <= 0 || bdj_i32(r + fh) <= 0 ? 1u : 0u);
    case BDJ_C_CALL_RECTANGLE_COPY:
    case BDJ_C_CALL_RECTANGLE_SET_BOUNDS_FROM: {
      /* the other Rectangle: only its fields are read, and a subclass keeps them where Rectangle has them */
      uint32_t o = C_ARG(1), osize = call_rectangle(first, top, o, id, 0);
      if (osize == 0 || !call_fields_ok(p, BDJ_C_PARAMS_RECTANGLE_FIELDS_X, BDJ_C_PARAMS_RECTANGLE_FIELDS_HEIGHT, osize)) return BDJ_C_LEAVE;
      uint32_t x = bdj_u32(o + fx), y = bdj_u32(o + fy), w = bdj_u32(o + fw), h = bdj_u32(o + fh);
      bdj_set_u32(r + fx, x);
      bdj_set_u32(r + fy, y);
      bdj_set_u32(r + fw, w);
      bdj_set_u32(r + fh, h);
      *work = 4;
      return BDJ_C_DONE;
    }
    case BDJ_C_CALL_RECTANGLE_SET_BOUNDS:
    case BDJ_C_CALL_RECTANGLE_RESHAPE:
      bdj_set_u32(r + fx, C_ARG(1));
      bdj_set_u32(r + fy, C_ARG(2));
      bdj_set_u32(r + fw, C_ARG(3));
      bdj_set_u32(r + fh, C_ARG(4));
      *work = 4;
      return BDJ_C_DONE;
    case BDJ_C_CALL_RECTANGLE_SET_SIZE:
    case BDJ_C_CALL_RECTANGLE_RESIZE:
      bdj_set_u32(r + fw, C_ARG(1));
      bdj_set_u32(r + fh, C_ARG(2));
      *work = 2;
      return BDJ_C_DONE;
    default:
      return BDJ_C_LEAVE;
  }
}
