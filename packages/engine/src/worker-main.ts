/*
 * Original code for Seikou: the engine worker's body. startEngineWorker builds the Player with the browser's
 * decoders, compositor, shaders and ASS fonts and answers the page's commands. A host that brings BD-J passes a
 * BdjProvider (the app's src/engine-worker.ts); the package's own entry (worker.ts) passes none.
 *
 * Copyright (C) 2026  Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFontFile } from '@seikou/ass/font-tables';
import { createDeviceFontSource } from '@seikou/ass/device-fonts';
import { createFontFaceLoader } from '@seikou/ass/fonts';
import { createCanvasMeasurer } from '@seikou/ass/measure';
import { drawWarped } from '@seikou/ass/warp';
import { ASSET_FETCH_TIMEOUT_MS } from './asset-fetch';
import type { BdjProvider } from './bdj-provider';
import type { WorkerLike } from './bdj-types';
import type { FromVideoWorker, ToVideoWorker } from './decode/video-worker-protocol';
import { createAudioDecoderFactory } from './decode/audio-decoder';
import { loadAudioWasm } from './decode/wasm-audio';
import { browserVideoCodecApi } from './decode/video-decoder';
import { loadFreeType } from './fonts/freetype';
import { Player } from './player';
import type { EngineCommand, EngineEvent } from './protocol';
import { createWebGpuHdrPresenter, type HdrCanvasLike } from './render/hdr-presenter';
import { Compositor } from './render/compositor';
import { createWebGlAnaglyphStage } from './render/anaglyph';
import { createWebGlToneMapper } from './render/tone-mapper';
import { createWebGlBackend } from './shaders/webgl-backend';

/** The part of a worker's global scope the engine's messaging and frame pacing use; tests pass a stand-in. */
export interface WorkerScope {
  /** Sends an event to the page, transferring `transfer` when given. */
  postMessage(message: EngineEvent, transfer?: Transferable[]): void;
  /** Receives the page's commands. */
  onmessage: ((event: MessageEvent<EngineCommand>) => void) | null;
  /** Paces frames when the worker has one (a worker spawned by a visible page does). */
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
}

/**
 * Test-only (E2E) flags the page puts in the worker's name, 'bluray-engine:<flag>,<flag>' (the app's createController
 * call, from the page's query, like ?telemetry=1):
 * - bdjfail (?bdjfail=1): the libbluray jar is unreadable, so every BD-J boot fails and the fallback to the playlist
 *   picker can be seen in the browser (read by the app's worker entry);
 * - nonestedworkers (?nonestedworkers=1): the worker behaves as if it could not start workers, so the message and the
 *   picker a browser without nested workers gets can be seen in a browser that has them (read by the app's worker
 *   entry);
 * - nodecoder (?nodecoder=1): the browser supports no video decoder configuration, so a decoder that fails to configure
 *   (UnsupportedCodecError) can be seen in any browser;
 * - nomvc (?nomvc=1): the engine has no 3D decoder (PlayerDeps.videoWasm.mvcWasmUrl), so a 3D playlist plays in 2D.
 * - novideowasm (?novideowasm=1): the engine has no MPEG-1, MPEG-2 and VC-1 decoder (PlayerDeps.videoWasm), so those
 *   discs play without a picture, with the no-picture notice, as where no worker can be started (nonestedworkers, which
 *   leaves it out too);
 * - allcaps (?capabilities=all, not test-only): discs are told the player and display can do everything, as libbluray
 *   tells them (PlayerDeps.capabilities), for a disc that refuses to play on the real answers;
 * - telemetry (?telemetry=1): telemetry carries the BD-J plane's settled hash (PlayerDeps.planeHashTelemetry) and BD-J's
 *   memory (PlayerDeps.memoryTelemetry), and the captureVideo command is answered (PlayerDeps.videoCapture).
 */
export function engineWorkerTestFlags(): ReadonlySet<string> {
  return new Set(((self as unknown as { name?: string }).name ?? '').split(':')[1]?.split(',') ?? []);
}

/** The wait for an asset the worker fetches (asset-fetch.ts), re-exported for the hosts that import it from here. */
export { ASSET_FETCH_TIMEOUT_MS } from './asset-fetch';

/** What a host passes to startEngineWorker. */
export interface EngineWorkerOptions {
  /** BD-J; without it, BD-J discs and titles open to the playlist picker (bdj-provider.ts). */
  readonly bdj?: BdjProvider;
  /** audio.wasm's URL (`@seikou/engine/audio.wasm?url`). */
  readonly audioWasmUrl: string;
  /**
   * freetype.wasm's URL (`@seikou/engine/freetype.wasm?url`): text subtitle (TextST) streams are drawn with FreeType,
   * fetched the first time one is selected. Without it they draw nothing and are listed as not playable.
   */
  readonly freetypeWasmUrl?: string;
  /** The default ASS font's URL (`@seikou/ass/default-font.ttf?url`). */
  readonly defaultFontUrl: string;
  /**
   * video.wasm's URL (`@seikou/engine/video.wasm?url`): MPEG-1, MPEG-2 and VC-1 video is decoded in a worker of its own
   * that loads it. Without it those playlists play without a picture.
   */
  readonly videoWasmUrl?: string;
  /**
   * The decode speed probe's clips (`@seikou/engine/bench/mpeg2-1080i.m2v?url` and `@seikou/engine/bench/vc1-1080i.vc1?url`):
   * probeVideoDecoder decodes them to time the decoder. Without them it answers null.
   */
  readonly videoBenchUrls?: { readonly mpeg2: string; readonly vc1: string };
  /**
   * mvc.wasm's URL (`@seikou/engine/mvc.wasm?url`): a 3D Blu-ray's two views are decoded with it, in the video
   * decoder's worker (so it needs `videoWasmUrl` too). Without it a 3D playlist plays in 2D.
   */
  readonly mvcWasmUrl?: string;
  /** The 3D speed probe's clip (`@seikou/engine/bench/h264-1080p.264?url`): probeStereoDecoder decodes it. Without it that answers null. */
  readonly stereoBenchUrl?: string;
  /**
   * The worker's messaging and frame pacing (default: self): the Player's events go out through its postMessage, the
   * page's commands arrive on its onmessage, and its requestAnimationFrame paces frames (a 16 ms setTimeout without
   * one).
   * Everything else still reads the real worker global: the test flags in self.name (engineWorkerTestFlags), the ASS
   * fonts in self.fonts, the read-ahead cache's FileSystemFileHandle and navigator.storage, navigator.language,
   * fetch and OffscreenCanvas.
   */
  readonly scope?: WorkerScope;
}

/** Starts the engine in this worker: a Player that answers the page's commands. */
export function startEngineWorker(options: EngineWorkerOptions): Player {
  const { bdj, audioWasmUrl, defaultFontUrl, videoWasmUrl, videoBenchUrls, freetypeWasmUrl, mvcWasmUrl, stereoBenchUrl } = options;
  const scope = options.scope ?? (self as unknown as WorkerScope);
  const testFlags = engineWorkerTestFlags();
  // the MPEG-1, MPEG-2 and VC-1 decoder's worker, started by the first playlist that needs it (the literal URL is what
  // lets the bundler emit the worker's chunk)
  const nestedWorkers = typeof (self as unknown as { Worker?: unknown }).Worker === 'function' && !testFlags.has('nonestedworkers');
  const videoWasm =
    videoWasmUrl && nestedWorkers && !testFlags.has('novideowasm')
      ? {
          wasmUrl: videoWasmUrl,
          ...(videoBenchUrls ? { bench: { mpeg2Url: videoBenchUrls.mpeg2, vc1Url: videoBenchUrls.vc1 } } : {}),
          ...(mvcWasmUrl && !testFlags.has('nomvc') ? { mvcWasmUrl } : {}),
          ...(stereoBenchUrl ? { stereoBench: { h264Url: stereoBenchUrl } } : {}),
          createWorker: () => new Worker(new URL('./decode/video-worker.ts', import.meta.url), { type: 'module', name: 'seikou-video-decoder' }) as unknown as WorkerLike<ToVideoWorker, FromVideoWorker>,
        }
      : undefined;
  const player = new Player({
    emit: (event, transfer) => (transfer ? scope.postMessage(event, transfer) : scope.postMessage(event)),
    videoCodecApi: testFlags.has('nodecoder') ? { ...browserVideoCodecApi, isConfigSupported: async (config) => ({ supported: false, config }) } : browserVideoCodecApi,
    nowMs: () => performance.now(),
    requestFrame: (callback) => {
      if (scope.requestAnimationFrame) scope.requestAnimationFrame(() => callback());
      else setTimeout(callback, 16);
    },
    // PQ video drawn on the canvas is converted to SDR on WebGL2, on a canvas of its own made at the first HDR frame
    createCompositor: (canvas) => new Compositor(canvas, undefined, { toneMapper: createWebGlToneMapper((w, h) => new OffscreenCanvas(w, h)), anaglyph: createWebGlAnaglyphStage((w, h) => new OffscreenCanvas(w, h)) }),
    // overlays over HDR video at graphics white: WebGPU in extended range on the page's HDR overlay canvas
    createHdrPresenter: (canvas, onLost) => createWebGpuHdrPresenter(canvas as unknown as HdrCanvasLike, (navigator as Navigator & { gpu?: GPU }).gpu, onLost),
    // WebGL2 on its own OffscreenCanvas, created when the first shader set is chosen
    createShaderBackend: (events) => createWebGlBackend((w, h) => new OffscreenCanvas(w, h), events),
    // Commands run one at a time, so a stalled download would block every later one: give up and report it instead.
    createAudioDecoder: createAudioDecoderFactory(() => loadAudioWasm(fetch(audioWasmUrl, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) }))),
    ...(freetypeWasmUrl ? { loadFreeType: () => loadFreeType(fetch(freetypeWasmUrl, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) })) } : {}),
    ...(testFlags.has('allcaps') ? { capabilities: 'libbluray' as const } : {}),
    planeHashTelemetry: testFlags.has('telemetry'),
    memoryTelemetry: testFlags.has('telemetry'),
    videoCapture: testFlags.has('telemetry'),
    ...(bdj ? { bdj } : {}),
    ...(videoWasm ? { videoWasm } : {}),
    // buffer first: a NAS disc's on-disk read-ahead cache, written through sync access handles (dedicated workers only)
    ...(readAheadCacheSupported() ? { readAheadCacheRoot: () => navigator.storage.getDirectory() } : {}),
    bdjLog: (line, error) => (error ? console.warn : console.debug)(`[BD-J] ${line}`),
    log: (line) => console.info(`[engine] ${line}`),
    // ASS: fonts in the worker's FontFaceSet, then the device's installed fonts, DejaVu Sans as the default font (libass's fallback in our harness)
    createAssDeps: async () => {
      const response = await fetch(defaultFontUrl, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) });
      const defaultFont = await readFontFile('DejaVuSans.ttf', new Uint8Array(await response.arrayBuffer()));
      const fontSet = (self as unknown as { fonts: FontFaceSet }).fonts;
      return {
        loader: createFontFaceLoader(fontSet),
        defaultFont,
        // a family the subtitles name but nothing supplied: the device's installed font, when it has one
        deviceFonts: createDeviceFontSource(fontSet, new OffscreenCanvas(1, 1).getContext('2d')!),
        measurer: createCanvasMeasurer(new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!),
        createCanvas: (w, h) => new OffscreenCanvas(w, h),
        Path2D,
        canvasFilter: supportsCanvasFilter(),
        warp: drawWarped,
      };
    },
  });

  scope.onmessage = (event) => {
    void player.handle(event.data);
  };
  void player.startReadAheadCache();
  return player;
}

/** OPFS with sync access handles (dedicated workers), which the read-ahead cache writes through. */
function readAheadCacheSupported(): boolean {
  const fileHandle = (self as unknown as { FileSystemFileHandle?: { prototype: Record<string, unknown> } }).FileSystemFileHandle;
  return typeof navigator.storage?.getDirectory === 'function' && typeof fileHandle?.prototype.createSyncAccessHandle === 'function';
}

/** Whether a 2D canvas applies `ctx.filter` (Safari ignores it): a blurred dot must spread to its neighbour. */
function supportsCanvasFilter(): boolean {
  try {
    const canvas = new OffscreenCanvas(9, 9);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.filter = 'blur(2px)';
    ctx.fillStyle = '#fff';
    ctx.fillRect(4, 4, 1, 1);
    return ctx.getImageData(5, 4, 1, 1).data[3]! > 0;
  } catch {
    return false;
  }
}
