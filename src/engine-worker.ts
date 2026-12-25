// SPDX-License-Identifier: LGPL-3.0-or-later
// The app's engine worker entry: the engine (@seikou/engine/worker-main) with BD-J as its provider.
import audioWasmUrl from '@seikou/engine/audio.wasm?url';
import videoWasmUrl from '@seikou/engine/video.wasm?url';
import freetypeWasmUrl from '@seikou/engine/freetype.wasm?url';
import mpeg2BenchUrl from '@seikou/engine/bench/mpeg2-1080i.m2v?url';
import vc1BenchUrl from '@seikou/engine/bench/vc1-1080i.vc1?url';
import mvcWasmUrl from '@seikou/engine/mvc.wasm?url';
import stereoBenchUrl from '@seikou/engine/bench/h264-1080p.264?url';
import defaultFontUrl from '@seikou/ass/default-font.ttf?url';
import { ASSET_FETCH_TIMEOUT_MS, engineWorkerTestFlags, startEngineWorker } from '@seikou/engine/worker-main';
import { CLASS_LIBRARY_URLS } from '@seikou/bdj-classlib';
import { bdjMissing, seikouBdjProvider } from '@seikou/bdj';

// Test-only flags (engineWorkerTestFlags): bdjfail makes the libbluray jar unreadable, nonestedworkers hides Worker.
const testFlags = engineWorkerTestFlags();
const brokenClassLibrary = testFlags.has('bdjfail');
const g = self as unknown as Record<string, unknown>;

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

startEngineWorker({
  audioWasmUrl,
  defaultFontUrl,
  videoWasmUrl,
  freetypeWasmUrl,
  videoBenchUrls: { mpeg2: mpeg2BenchUrl, vc1: vc1BenchUrl },
  mvcWasmUrl,
  stereoBenchUrl,
  bdj: seikouBdjProvider({
    /** What this browser lacks to run BD-J, seen from this worker (the one that starts the BD-J worker). */
    missing: bdjMissing(
      {
        SharedArrayBuffer: g.SharedArrayBuffer,
        crossOriginIsolated: g.crossOriginIsolated,
        Atomics: g.Atomics,
        Worker: testFlags.has('nonestedworkers') ? undefined : g.Worker,
        WebAssembly: g.WebAssembly,
        OffscreenCanvas: g.OffscreenCanvas,
      },
      { inWorker: true },
    ),
    loadClassLibrary: async () => {
      const { rt: rtUrl, libbluray: libblurayUrl, libblurayAwt: libblurayAwtUrl } = CLASS_LIBRARY_URLS;
      const [rt, libbluray, libblurayAwt] = await Promise.all([fetchBytes(rtUrl), fetchBytes(libblurayUrl), fetchBytes(libblurayAwtUrl)]);
      return { rt, libbluray: brokenClassLibrary ? new Uint8Array(0) : libbluray, libblurayAwt };
    },
    // BD-J background stills: the browser sniffs the format (PNG, JPEG, GIF) from the bytes
    decodeImage: (bytes) => createImageBitmap(new Blob([new Uint8Array(bytes)])),
  }),
});
