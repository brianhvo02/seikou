// SPDX-License-Identifier: LGPL-3.0-or-later
//
// A prototype, not the JVM: the interpreter's loop alone, in C, on the programs `interp-bench.ts micro` times in
// JavaScript (docs/superpowers/specs/2026-12-14-bdj-native-interpreter-design.md, stage 0). The same source is built
// natively and to WebAssembly, to compare both with the TypeScript interpreter:
//
//   sh tools/bdj-bench/c-loop/run.sh
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

typedef struct { const int32_t *code; int argSlots, locals, slots; } Method;
typedef struct { int method, base, sp, nextPc; } Frame;

static Method methods[32];
static int methodCount;
static int vtables[4][4];
static int64_t heap[1 << 20];
static int heapTop = 1;
static int64_t statics[64];
static int64_t values[1 << 16];
static Frame frames[4000];

static int add(const int32_t *code, int args, int locals, int stack) {
  int l = locals > args ? locals : args;
  methods[methodCount] = (Method){code, args, l, l + stack};
  return methodCount++;
}

static int64_t newObject(int cls, int fields) {
  if (heapTop + 1 + fields > (1 << 20)) heapTop = 1; // the prototype has no collector: start over
  int at = heapTop;
  heap[at] = cls;
  for (int i = 0; i < fields; i++) heap[at + 1 + i] = 0;
  heapTop += 1 + fields;
  return at;
}

/** Runs method `m` until it returns, counting instructions against `budget` as the JVM does. */
static int64_t run(int m, int64_t a0, int64_t a1, int64_t budget) {
  int depth = 0;
  const Method *method = &methods[m];
  const int32_t *code = method->code;
  int lb = 0;
  values[0] = a0;
  values[1] = a1;
  int sp = method->locals;
  int pc = 0;
  frames[0] = (Frame){m, 0, sp, 0};
  for (;;) {
    if (--budget < 0) return -1;
    int32_t op = code[pc];
    switch (op) {
      case 0x03: values[sp++] = 0; pc++; break; // iconst_0
      case 0x04: values[sp++] = 1; pc++; break; // iconst_1
      case 0x1a: case 0x1b: case 0x1c: case 0x1d: values[sp++] = values[lb + op - 0x1a]; pc++; break; // iload_n
      case 0x2a: case 0x2b: case 0x2c: case 0x2d: values[sp++] = values[lb + op - 0x2a]; pc++; break; // aload_n
      case 0x3b: case 0x3c: case 0x3d: case 0x3e: values[lb + op - 0x3b] = values[--sp]; pc++; break; // istore_n
      case 0x57: sp--; pc++; break; // pop
      case 0x60: sp--; values[sp - 1] = (int32_t)(values[sp - 1] + values[sp]); pc++; break; // iadd
      case 0x84: { // iinc
        int n = lb + code[pc + 1];
        values[n] = (int32_t)(values[n] + (int8_t)code[pc + 2]);
        pc += 3;
        break;
      }
      case 0x9e: pc += values[--sp] <= 0 ? (int16_t)((code[pc + 1] << 8) | code[pc + 2]) : 3; break; // ifle
      case 0xa7: pc += (int16_t)((code[pc + 1] << 8) | code[pc + 2]); break; // goto
      case 0xac: { // ireturn
        int64_t v = values[sp - 1];
        if (depth == 0) return v;
        const Frame *f = &frames[--depth];
        method = &methods[f->method];
        code = method->code;
        lb = f->base;
        sp = f->sp;
        values[sp++] = v;
        pc = f->nextPc;
        break;
      }
      case 0x100: { // quick getfield
        int64_t o = values[sp - 1];
        if (o == 0) abort();
        values[sp - 1] = heap[o + 1 + code[pc + 1]];
        pc += 3;
        break;
      }
      case 0x104: values[sp++] = statics[code[pc + 1]]; pc += 3; break; // quick getstatic
      case 0x106: case 0x108: { // quick invokevirtual, invokestatic
        int target = code[pc + 1];
        if (op == 0x106) {
          int64_t recv = values[sp - methods[target].argSlots];
          if (recv == 0) abort();
          target = vtables[heap[recv]][code[pc + 2]];
        }
        const Method *callee = &methods[target];
        int base = sp - callee->argSlots;
        frames[depth].sp = base;
        frames[depth].nextPc = pc + 3;
        if (++depth >= 4000) abort();
        frames[depth] = (Frame){target, base, 0, 0};
        method = callee;
        code = callee->code;
        lb = base;
        sp = base + callee->locals;
        pc = 0;
        break;
      }
      case 0x109: values[sp++] = newObject(code[pc + 1], code[pc + 2]); pc += 3; break; // quick new: class, field count
      default: abort();
    }
  }
}

// acc = 0; while (i > 0) { body; i--; } return acc;   locals: 0 = i, 1 = an object, 2 = acc
static const int32_t *loop(const int32_t *body, int n) {
  int32_t *c = malloc(sizeof(int32_t) * (14 + n));
  int out = 9 + n, back = (-(7 + n)) & 0xffff, k = 0;
  c[k++] = 0x03; c[k++] = 0x3d; c[k++] = 0x1a; c[k++] = 0x9e; c[k++] = out >> 8; c[k++] = out & 0xff;
  for (int i = 0; i < n; i++) c[k++] = body[i];
  c[k++] = 0x84; c[k++] = 0; c[k++] = 0xff; c[k++] = 0xa7; c[k++] = back >> 8; c[k++] = back & 0xff; c[k++] = 0x1c; c[k++] = 0xac;
  return c;
}

static const char *names[] = {"empty loop (4 instructions)", "iload iconst iadd istore", "static call of a 4-instruction method", "virtual call of a 4-instruction method", "getfield", "getstatic", "new Object"};
static int counts[] = {0, 4, 6, 7, 3, 2, 2};
static int programs[7];
static int64_t object;

/** Builds the seven programs; returns how many. */
int setup(void) {
  static const int32_t idCode[] = {0x1a, 0x04, 0x60, 0xac}, vidCode[] = {0x1b, 0x04, 0x60, 0xac};
  int id = add(idCode, 1, 1, 2), vid = add(vidCode, 2, 2, 2);
  vtables[1][0] = vid;
  object = newObject(1, 1);
  const int32_t b1[] = {0x1c, 0x04, 0x60, 0x3d}, b2[] = {0x1c, 0x108, id, 0, 0x3d}, b3[] = {0x2b, 0x1c, 0x106, vid, 0, 0x3d};
  const int32_t b4[] = {0x2b, 0x100, 0, 0, 0x3d}, b5[] = {0x104, 0, 0, 0x3d}, b6[] = {0x109, 1, 1, 0x57};
  const int32_t *bodies[] = {0, b1, b2, b3, b4, b5, b6};
  const int sizes[] = {0, 4, 5, 6, 5, 4, 4};
  for (int i = 0; i < 7; i++) programs[i] = add(loop(bodies[i], sizes[i]), 2, 4, 8);
  return 7;
}

/** Runs program `i` for `turns` turns of its loop. */
int64_t bench(int i, int turns) { return run(programs[i], turns, object, INT64_MAX); }

#ifndef __EMSCRIPTEN__
int main(void) {
  setup();
  const int turns = 20000000;
  double empty = 0;
  for (int i = 0; i < 7; i++) {
    double best = 1e30;
    for (int r = 0; r < 3; r++) {
      struct timespec a, b;
      clock_gettime(CLOCK_MONOTONIC, &a);
      bench(i, turns);
      clock_gettime(CLOCK_MONOTONIC, &b);
      double ns = ((b.tv_sec - a.tv_sec) * 1e9 + (b.tv_nsec - a.tv_nsec)) / turns;
      if (ns < best) best = ns;
    }
    if (i == 0) { empty = best; printf("%-40s %6.1f ns a turn, %.1f ns an instruction\n", names[i], best, best / 4); }
    else printf("%-40s %6.1f ns a turn, %.1f ns over the empty loop for %d instructions\n", names[i], best, best - empty, counts[i]);
  }
  return 0;
}
#endif
