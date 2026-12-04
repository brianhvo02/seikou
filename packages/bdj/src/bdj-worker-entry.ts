/*
 * Original code for Seikou: the BD-J worker's entry point. Like the engine worker's entry, which loads the class
 * library's jars, it brings in the class library's own intrinsics (packages/bdj-classlib/intrinsics, GPLv2 with the
 * Classpath Exception); the engine does not import from the class library. It also gives the worker
 * FreeType (packages/engine/wasm/freetype/freetype.wasm) and the fallback font (packages/ass/src/default-font.ttf), each fetched the
 * first time BD-J text needs it, and the browser's JPEG decoder for the JPEG files Java loads as images.
 *
 * Copyright (C) 2026  Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import freetypeWasmUrl from '@seikou/engine/freetype.wasm?url';
import defaultFontUrl from '@seikou/ass/default-font.ttf?url';
import { registerClassLibraryIntrinsics } from '@seikou/bdj-classlib/intrinsics';
import { runBdjWorker, type BdjPort } from './bdj-worker';
import { loadFreeType, type FreeType } from '@seikou/engine/fonts/freetype';
import { IdbBdjStore } from './store/idb-store';

/** As the engine worker's asset fetches (the audio wasm, the default font, the class library jars). */
const ASSET_FETCH_TIMEOUT_MS = 20_000;

let freeType: Promise<FreeType> | null = null;
let defaultFont: Promise<Uint8Array> | null = null;

const fetchBytes = async (url: string): Promise<Uint8Array> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

/** A JPEG file's pixels through the browser's decoder; rejects for bytes it cannot decode. */
const decodeJpeg = async (bytes: Uint8Array): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> => {
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
  try {
    const { width, height } = bitmap;
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no 2D canvas in this worker');
    ctx.drawImage(bitmap, 0, 0);
    return { width, height, rgba: ctx.getImageData(0, 0, width, height).data };
  } finally {
    bitmap.close();
  }
};

// Test-only: the page's ?jit=1 reaches this worker in its name (provider.ts) and turns the JIT on (it is off by
// default); ?jitthreshold=<n> turns it on with that heat for compiling a method.
const testFlags = new Set(((self as unknown as { name?: string }).name ?? '').split(':')[1]?.split(',') ?? []);
const jitThreshold = Number([...testFlags].find((f) => f.startsWith('jitthreshold='))?.slice('jitthreshold='.length));

runBdjWorker(globalThis as unknown as BdjPort, {
  extraIntrinsics: registerClassLibraryIntrinsics,
  jit: testFlags.has('jit') || (Number.isInteger(jitThreshold) && jitThreshold > 0) ? 'on' : 'off',
  ...(Number.isInteger(jitThreshold) && jitThreshold > 0 ? { jitThreshold } : {}),
  // a failed load is remembered for this worker's session (one BD-J entry): later fonts fail at once rather than each
  // waiting for the fetch's timeout again (natives/fonts.ts, fonts/system-fonts.ts)
  loadFreeType: () => (freeType ??= loadFreeType(fetch(freetypeWasmUrl, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) }))),
  loadDefaultFont: () => (defaultFont ??= fetchBytes(defaultFontUrl)),
  ...(typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function' ? { decodeJpeg } : {}),
  // what discs save lasts in this browser's IndexedDB (none where it is missing: it lasts until BD-J stops)
  createStore: (source) => (typeof indexedDB === 'undefined' ? null : new IdbBdjStore(source, indexedDB)),
  // a NAS disc's go to the person's store on the NAS, with a write-ahead copy in IndexedDB first, so a page closed
  // before the NAS has them keeps them on this device
  ...(typeof indexedDB === 'undefined' ? {} : { indexedDB }),
});
