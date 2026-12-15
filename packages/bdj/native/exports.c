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

#include "alloc.c"

uint32_t bdj_layout_version(void) {
  return BDJ_LAYOUT_VERSION;
}
