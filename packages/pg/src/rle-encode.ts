/*
 * Ported from libbluray src/libbluray/decoders/rle.c and rle.h (the encoder: rle_begin, rle_add_bite,
 * rle_compress_chunk, rle_add_eol, rle_get, rle_end)
 * Copyright (C) 2013  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * Internal to @seikou/pg: not part of its public API; importable through the package's subpath for Seikou's own use.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { RleElem } from './segments';

interface MutableElem { len: number; color: number }

/**
 * libbluray's `RLE_ENC`: builds a run-length image one bite at a time. The element being built is the last of
 * `elems`; `get()` returns the ones before it, as `rle_get` returns the buffer whose current element is past the
 * count the consumer reads. Lengths and colours are 16-bit as in `BD_PG_RLE_ELEM`.
 * @internal
 */
export class RleEncoder {
  private readonly elems: MutableElem[] = [];

  /** rle_begin: one current element, length 0 and colour 0xffff (no colour yet). */
  constructor() {
    this.elems.push({ len: 0, color: 0xffff });
  }

  private get cur(): MutableElem {
    return this.elems[this.elems.length - 1]!;
  }

  /** _rle_grow: the next element becomes current, with length 0 (its colour is set by the caller). */
  private grow(): void {
    this.elems.push({ len: 0, color: this.cur.color });
  }

  /** rle_add_bite: `len` pixels of `color`, joined to the current run when the colour is the same. */
  addBite(color: number, len: number): void {
    color &= 0xff;
    if (color === this.cur.color) {
      this.cur.len = (this.cur.len + len) & 0xffff;
    } else {
      if (this.cur.len) this.grow();
      this.cur.color = color;
      this.cur.len = len & 0xffff;
    }
  }

  /** rle_compress_chunk: the first `width` pixels of `mem` from `offset`, one bite each. */
  compressChunk(mem: Uint8Array, offset: number, width: number): void {
    for (let i = 0; i < width; i++) this.addBite(mem[offset + i] ?? 0, 1);
  }

  /** rle_add_eol: closes the current run and adds the end-of-line marker (length 0, colour 0). */
  addEol(): void {
    if (this.cur.len) this.grow();
    this.cur.color = 0;
    this.grow();
    this.cur.color = 0xffff;
  }

  /** rle_get: the elements written so far, without the current one. */
  get(): RleElem[] {
    return this.elems.slice(0, -1).map((e) => ({ len: e.len, color: e.color }));
  }
}
