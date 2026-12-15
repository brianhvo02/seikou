/*
 * Original code for Seikou: the BD-J C module as one translation unit: the functions it exports to its host, and the
 * files that define them, included here so that the compiler sees them whole.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

#include "bdj.h"

/* The exports, by name; in a native build these are plain external functions. */
#ifdef __wasm__
#define BDJ_EXPORT(name) __attribute__((export_name(name)))
#else
#define BDJ_EXPORT(name)
#endif

BDJ_EXPORT("bdj_alloc") uint32_t bdj_alloc(uint32_t bytes);
BDJ_EXPORT("bdj_layout_version") uint32_t bdj_layout_version(void);
BDJ_EXPORT("bdj_selftest") uint32_t bdj_selftest(uint32_t x);
BDJ_EXPORT("bdj_class_record") uint32_t bdj_class_record(uint32_t id);
BDJ_EXPORT("bdj_method_record") uint32_t bdj_method_record(uint32_t id);

#include "alloc.c"
#include "tables.h"

uint32_t bdj_class_record(uint32_t id) {
  return bdj_class_at(id);
}

uint32_t bdj_method_record(uint32_t id) {
  return bdj_method_at(id);
}

uint32_t bdj_layout_version(void) {
  return BDJ_LAYOUT_VERSION;
}

#ifndef __wasm__
void bdj_attach(uint8_t *base) {
  bdj_base = base;
}
#endif

/* Twelve arbitrary words: the self-test's static data. */
static const uint32_t SELFTEST_TABLE[12] = {
  0x9e3779b9u, 0x7f4a7c15u, 0xf39cc060u, 0x5ced1b6fu, 0x1b873593u, 0xcc9e2d51u,
  0x85ebca6bu, 0xc2b2ae35u, 0x27d4eb2fu, 0x165667b1u, 0xd3a2646cu, 0xfd7046c5u,
};

uint32_t bdj_selftest(uint32_t x) {
  /* volatile, so the array cannot be kept in registers: it is in memory, on the stack, and read back from there */
  volatile uint32_t words[8];
  for (uint32_t i = 0; i < 8; i++) words[i] = SELFTEST_TABLE[(x + i) % 12] ^ i;
  uint32_t h = 0;
  for (uint32_t i = 0; i < 8; i++) h = (h ^ words[i]) * 0x01000193u;
  return h;
}
