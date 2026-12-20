/*
 * The C module's twin of the loop hook on BDImageConsumer.setPixels (packages/bdj/src/jvm/natives/intrinsics/image.ts):
 * the copy loop of a decoded image's rows into the consumer's back buffer, one ColorModel.getRGB a pixel in the Java,
 * finished here for a DirectColorModel the loop's own getRGB call takes. It decides what the TypeScript hook decides,
 * in its order: the objects, then every remaining row's bounds, and only then the rows, written as the Java loop writes
 * them (each pixel read just before its conversion is written, so pixels that are the back buffer convert in place as
 * the loop leaves them). Anything it does not take it leaves, with nothing written, to that hook.
 *
 * Derived from libbluray, src/libbluray/bdj/java/java/awt/BDImageConsumer.java (setPixels).
 * Copyright (C) 2012  libbluray
 * Copyright (C) 2012-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
 * Modified for Seikou (2026).
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Local `i` of the frame whose locals begin at `locals`, as an int or a reference: the low word of its slot. */
#define HOOK_LOCAL(i) bdj_u32(locals + (uint32_t)(i) * BDJ_SLOT_BYTES + BDJ_SLOT_LOW)

/* The most rows and the most pixels one answer converts: above any picture a disc holds (a plane is 1920 by 1080). */
#define SET_PIXELS_MAX_ROWS 65536
#define SET_PIXELS_MAX_PIXELS ((int64_t)1 << 26)

/*
 * setPixels(int x, int y, int w, int h, ColorModel cm, <pixels>, int offset, int scansize) at the inner loop's goto,
 * with locals 9 = X (already advanced) and 10 = Y:
 *   for (Y = y; Y < y + h; Y++) for (X = x; X < x + w; X++)
 *     backBuffer[Y * width + X] = cm.getRGB(pixels[offset + (Y - y) * scansize + (X - x)]);
 */
int bdj_hook_set_pixels(uint32_t locals, uint32_t max_locals, uint32_t p, uint32_t flags, uint32_t code_length, uint32_t first, uint32_t top, uint32_t *work, uint32_t *next_pc) {
  uint32_t exit_pc = C_PARAM(p, BDJ_C_PARAMS_SET_PIXELS_EXIT_PC);
  if (max_locals < 11u || exit_pc >= code_length) return BDJ_C_LEAVE;
  uint32_t self = HOOK_LOCAL(0), cm = HOOK_LOCAL(5), pixels = HOOK_LOCAL(6);
  int32_t x = (int32_t)HOOK_LOCAL(1), y = (int32_t)HOOK_LOCAL(2), w = (int32_t)HOOK_LOCAL(3), h = (int32_t)HOOK_LOCAL(4);
  int32_t offset = (int32_t)HOOK_LOCAL(7), scansize = (int32_t)HOOK_LOCAL(8);
  int32_t X = (int32_t)HOOK_LOCAL(9), Y = (int32_t)HOOK_LOCAL(10);
  uint32_t size = call_exact(first, top, self, C_PARAM(p, BDJ_C_PARAMS_SET_PIXELS_CLASS));
  if (size == 0 || !call_fields_ok(p, BDJ_C_PARAMS_SET_PIXELS_WIDTH, BDJ_C_PARAMS_SET_PIXELS_BACK_BUFFER, size)) return BDJ_C_LEAVE;
  uint32_t buf = bdj_u32(self + C_PARAM(p, BDJ_C_PARAMS_SET_PIXELS_BACK_BUFFER));
  int32_t width = bdj_i32(self + C_PARAM(p, BDJ_C_PARAMS_SET_PIXELS_WIDTH));
  uint32_t buf_length, pixels_length, shifts;
  if (buf == 0 || pixels == 0 || cm == 0) return BDJ_C_LEAVE;
  if (bdj_int_array_length(buf, &buf_length) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  if (((flags & BDJ_PIXELS_BYTES) != 0 ? bdj_array_length(pixels, 1, &pixels_length) : bdj_int_array_length(pixels, &pixels_length)) != BDJ_KERNEL_OK) return BDJ_C_LEAVE;
  /* the model's parameters lie at the getRGB call's indexes, moved up */
  if (!direct_shifts(cm, p + 4u * BDJ_C_PARAMS_SET_PIXELS_DIRECT, first, top, &shifts)) return BDJ_C_LEAVE;
  /* x + w and y + h as Java's int arithmetic gives them */
  int32_t x_end = (int32_t)((uint32_t)x + (uint32_t)w), y_end = (int32_t)((uint32_t)y + (uint32_t)h);
  /*
   * The goto is inside both loops, which count up from x and y: a frame that is not there is not the loop's. With X
   * and Y no lower than x and y, every sum below fits in 64 bits.
   */
  if (Y >= y_end || Y < y || X < x) return BDJ_C_LEAVE;
  /*
   * Every index the remaining iterations use must be in range, or the bytecode runs and throws where Java does. The
   * int arithmetic agrees with these exact sums modulo 2^32, so an exact sum in range is the index Java uses.
   */
  int32_t c0 = X;
  int64_t total = 0;
  /* a frame with more rows or pixels left than any image has is TypeScript's: the loop holds its thread until done */
  if ((int64_t)y_end - (int64_t)Y > SET_PIXELS_MAX_ROWS) return BDJ_C_LEAVE;
  for (int64_t r = Y; r < (int64_t)y_end; r++, c0 = x) {
    if (c0 >= x_end) continue;
    total += (int64_t)x_end - (int64_t)c0;
    int64_t d = r * (int64_t)width;
    int64_t s = (int64_t)offset + (r - (int64_t)y) * (int64_t)scansize - (int64_t)x;
    if (d + c0 < 0 || d + (int64_t)x_end - 1 >= (int64_t)buf_length || s + c0 < 0 || s + (int64_t)x_end - 1 >= (int64_t)pixels_length) return BDJ_C_LEAVE;
  }
  if (total > SET_PIXELS_MAX_PIXELS) return BDJ_C_LEAVE;
  uint32_t done = 0;
  for (;;) {
    if (X < x_end) {
      int32_t dst_at = (int32_t)((uint32_t)Y * (uint32_t)width + (uint32_t)X);
      int32_t src_at = (int32_t)((uint32_t)offset + ((uint32_t)Y - (uint32_t)y) * (uint32_t)scansize - (uint32_t)x + (uint32_t)X);
      int32_t count = x_end - X;
      if (bdj_pixels_direct(buf, dst_at, pixels, src_at, count, shifts, flags) != BDJ_KERNEL_OK) {
        /* the kernel repeats the checks made above, so it refuses nothing; were a later row refused, the rows done stay
           and the locals say where the loop stands, for TypeScript's hook to go on from (the one leave that has written) */
        if (done != 0) {
          bdj_set_u64(locals + 9u * BDJ_SLOT_BYTES, (uint32_t)X);
          bdj_set_u64(locals + 10u * BDJ_SLOT_BYTES, (uint32_t)Y);
        }
        return BDJ_C_LEAVE;
      }
      done += (uint32_t)count;
      X = x_end;
    }
    if (++Y >= y_end) break;
    X = x;
  }
  bdj_set_u64(locals + 9u * BDJ_SLOT_BYTES, (uint32_t)X);
  bdj_set_u64(locals + 10u * BDJ_SLOT_BYTES, (uint32_t)y_end);
  *work = done;
  *next_pc = exit_pc;
  return BDJ_C_DONE;
}

#undef HOOK_LOCAL
#undef SET_PIXELS_MAX_ROWS
#undef SET_PIXELS_MAX_PIXELS
