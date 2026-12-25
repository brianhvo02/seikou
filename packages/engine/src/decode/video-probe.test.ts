// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { WorkerLike } from '../bdj-types';
import { readFileSync } from 'node:fs';
import { PROBE_DEADLINE_MS, probeStereoDecoderSpeed, probeVideoDecoderSpeed, splitPictures } from './video-probe';
import { VideoWorkerCore, videoDecoderOpener } from './video-worker-core';
import type { FromVideoWorker, ToVideoWorker } from './video-worker-protocol';

describe('probeVideoDecoderSpeed', () => {
  it('a probe that never answers settles null at the deadline, and stops its worker', async () => {
    const timers: Array<{ ms: number; fn: () => void; live: boolean }> = [];
    const workers: Array<{ terminated: boolean }> = [];
    const result = probeVideoDecoderSpeed({
      nowMs: () => 0,
      setTimer: (ms, fn) => {
        const t = { ms, fn, live: true };
        timers.push(t);
        return () => {
          t.live = false;
        };
      },
      videoWasm: {
        wasmUrl: 'video.wasm',
        // a worker that is started and never says it opened
        createWorker: () => {
          const w = { terminated: false };
          workers.push(w);
          const worker: WorkerLike<ToVideoWorker, FromVideoWorker> = { onmessage: null, onerror: null, postMessage: () => undefined, terminate: () => void (w.terminated = true) };
          return worker;
        },
        bench: { mpeg2Url: 'a', vc1Url: 'b', fetchBytes: async () => Uint8Array.of(0, 0, 1, 0, 1, 2) },
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(workers).toHaveLength(1);
    const deadline = timers.find((t) => t.ms === PROBE_DEADLINE_MS && t.live);
    expect(deadline, 'a timer for the overall deadline').toBeDefined();
    expect(PROBE_DEADLINE_MS).toBe(20_000);
    deadline!.fn();
    await expect(result).resolves.toBeNull();
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('a probe past its deadline starts no decoder when its clip arrives late', async () => {
    const timers: Array<{ ms: number; fn: () => void; live: boolean }> = [];
    let workers = 0;
    let arrive!: (bytes: Uint8Array) => void;
    const late = new Promise<Uint8Array>((resolve) => (arrive = resolve));
    const result = probeVideoDecoderSpeed({
      nowMs: () => 0,
      setTimer: (ms, fn) => {
        const t = { ms, fn, live: true };
        timers.push(t);
        return () => {
          t.live = false;
        };
      },
      videoWasm: {
        wasmUrl: 'video.wasm',
        createWorker: () => {
          workers++;
          return { onmessage: null, onerror: null, postMessage: () => undefined, terminate: () => undefined } as WorkerLike<ToVideoWorker, FromVideoWorker>;
        },
        bench: { mpeg2Url: 'a', vc1Url: 'b', fetchBytes: () => late },
      },
    });
    timers.find((t) => t.ms === PROBE_DEADLINE_MS)!.fn();
    await expect(result).resolves.toBeNull();
    arrive(Uint8Array.of(0, 0, 1, 0, 1, 2));
    await new Promise((r) => setTimeout(r, 20));
    expect(workers).toBe(0);
  });

  it('splits a stream at its picture start codes', () => {
    const data = Uint8Array.of(9, 9, 0, 0, 1, 0xb3, 1, 0, 0, 1, 0, 5, 0, 0, 1, 0xb8, 0, 0, 1, 0, 6);
    // the headers before the first picture go with it, and a header between pictures with the picture before
    expect(splitPictures(data, 0).map((u) => u.length)).toEqual([16, 5]);
    expect(splitPictures(new Uint8Array(0), 0)).toEqual([]);
    expect(splitPictures(Uint8Array.of(1, 2, 3), 0)).toHaveLength(1);
  });
});

describe('probeStereoDecoderSpeed', () => {
  /** A decoder worker run in this thread over the committed mvc.wasm, on a clock that moves `msPerUnit` a unit decoded. */
  function inProcess(msPerUnit: number) {
    let now = 0;
    const opened: string[] = [];
    const wasm = readFileSync('packages/engine/wasm/mvc/mvc.wasm');
    const createWorker = (): WorkerLike<ToVideoWorker, FromVideoWorker> => {
      const worker: WorkerLike<ToVideoWorker, FromVideoWorker> = {
        onmessage: null,
        onerror: null,
        postMessage: (message) => {
          if (message.type === 'open') opened.push(message.wasmUrl);
          if (message.type === 'decode') now += msPerUnit;
          core.enqueue(message);
        },
        terminate: () => undefined,
      };
      const core = new VideoWorkerCore({
        post: (message) => queueMicrotask(() => worker.onmessage?.({ data: message } as MessageEvent<FromVideoWorker>)),
        openDecoder: videoDecoderOpener(() => Promise.resolve(new Response(wasm))),
        now: () => now,
      });
      return worker;
    };
    return { createWorker, opened, nowMs: () => now };
  }
  const clip = (): Uint8Array => new Uint8Array(readFileSync('fixtures/synthetic/mvc-es/base.264'));

  it('answers the pictures a second the MVC decoder gives the clip, from its own module', async () => {
    const w = inProcess(10);
    const fps = await probeStereoDecoderSpeed({ nowMs: w.nowMs, videoWasm: { createWorker: w.createWorker, wasmUrl: 'video.wasm', mvcWasmUrl: 'mvc.wasm', stereoBench: { h264Url: 'clip', fetchBytes: async () => clip() } } });
    expect(fps).toBeCloseTo(100, 0); // 96 units at 10 ms each
    expect(w.opened).toEqual(['mvc.wasm']);
  });

  it('answers null without the module, without a clip, and for a clip that decodes to nothing', async () => {
    const w = inProcess(10);
    const base = { createWorker: w.createWorker, wasmUrl: 'video.wasm' };
    await expect(probeStereoDecoderSpeed({ nowMs: w.nowMs, videoWasm: { ...base, stereoBench: { h264Url: 'clip', fetchBytes: async () => clip() } } })).resolves.toBeNull();
    await expect(probeStereoDecoderSpeed({ nowMs: w.nowMs, videoWasm: { ...base, mvcWasmUrl: 'mvc.wasm' } })).resolves.toBeNull();
    await expect(probeStereoDecoderSpeed({ nowMs: w.nowMs, videoWasm: { ...base, mvcWasmUrl: 'mvc.wasm', stereoBench: { h264Url: 'clip', fetchBytes: async () => Uint8Array.of(0, 0, 1, 9, 0x10, 1, 2, 3) } } })).resolves.toBeNull();
    await expect(probeStereoDecoderSpeed({ nowMs: w.nowMs, videoWasm: { ...base, mvcWasmUrl: 'mvc.wasm', stereoBench: { h264Url: 'clip', fetchBytes: async () => { throw new Error('offline'); } } } })).resolves.toBeNull();
  });
});
