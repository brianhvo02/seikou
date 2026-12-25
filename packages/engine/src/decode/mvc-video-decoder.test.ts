// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import type { WorkerLike } from '../bdj-types';
import { stereoFrames, type VideoUnit } from './video-decoder';
import { VideoWorkerCore, videoDecoderOpener } from './video-worker-core';
import type { FromVideoWorker, ToVideoWorker } from './video-worker-protocol';
import { WasmVideoDecoder } from './wasm-video-decoder';
import { WasmVideoCodec, type DecodedPicture } from './wasm-video';

const ES = 'fixtures/synthetic/mvc-es';

/** The access units of an Annex B stream, each starting at a NAL unit of type `delimiter`. */
function accessUnits(bytes: Uint8Array, delimiter: number): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1 && (bytes[i + 4]! & 31) === delimiter) starts.push(i);
  }
  return starts.map((at, k) => bytes.subarray(at, starts[k + 1] ?? bytes.length));
}

const base = accessUnits(new Uint8Array(readFileSync(`${ES}/base.264`)), 9);
const dependent = accessUnits(new Uint8Array(readFileSync(`${ES}/dependent.264`)), 24);

class FakeWorker implements WorkerLike<ToVideoWorker, FromVideoWorker> {
  readonly sent: ToVideoWorker[] = [];
  onmessage: ((event: MessageEvent<FromVideoWorker>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage(message: ToVideoWorker): void {
    this.sent.push(message);
    if (message.type === 'open') this.reply({ type: 'opened' });
  }
  reply(message: FromVideoWorker): void {
    this.onmessage?.({ data: message } as MessageEvent<FromVideoWorker>);
  }
  terminate(): void {}
}

function picture(ptsUs: number, over: Partial<DecodedPicture> = {}): DecodedPicture {
  return { width: 8, height: 2, displayWidth: 8, displayHeight: 2, data: new Uint8Array(24), ptsUs, durationUs: 41_708, keyFrame: false, matrix: null, flags: { fieldOrder: null, progressive: true, repeatFirstField: false }, ...over };
}

function setup(): { worker: FakeWorker; decoder: WasmVideoDecoder; frames: VideoFrame[] } {
  const worker = new FakeWorker();
  const decoder = new WasmVideoDecoder({
    createWorker: () => worker,
    wasmUrl: 'https://example.test/video.wasm',
    mvcWasmUrl: 'https://example.test/mvc.wasm',
    makeFrame: (p) => ({ timestamp: p.ptsUs, close: () => undefined }) as unknown as VideoFrame,
  });
  const frames: VideoFrame[] = [];
  decoder.onOutput = (f) => frames.push(f);
  return { worker, decoder, frames };
}

const unit = (i: number, withDependent = true): VideoUnit => ({ data: base[i]!, dependent: withDependent ? dependent[i]! : null, ptsUs: i * 41_708, discard: false });

describe('WasmVideoDecoder for a 3D pair', () => {
  it('opens the MVC decoder from its own module, with the eye the base view is', async () => {
    const { worker, decoder } = setup();
    await decoder.configure({ codingType: CodingType.AVC, firstUnit: base[0]!, stereo: { baseViewIsRight: true } });
    expect(worker.sent[0]).toEqual({ type: 'open', wasmUrl: 'https://example.test/mvc.wasm', codec: WasmVideoCodec.MVC, timeoutMs: expect.any(Number), baseViewIsRight: true });
  });

  it('refuses a 3D stream when it was given no module for it', async () => {
    const worker = new FakeWorker();
    const decoder = new WasmVideoDecoder({ createWorker: () => worker, wasmUrl: 'https://example.test/video.wasm', makeFrame: () => ({}) as VideoFrame });
    await expect(decoder.configure({ codingType: CodingType.AVC, firstUnit: base[0]!, stereo: { baseViewIsRight: false } })).rejects.toThrow(/3D/);
    expect(worker.sent).toEqual([]);
  });

  it("sends a unit's dependent unit with it", async () => {
    const { worker, decoder } = setup();
    await decoder.configure({ codingType: CodingType.AVC, firstUnit: base[0]!, stereo: { baseViewIsRight: false } });
    decoder.decode(unit(0));
    decoder.decode(unit(1, false));
    const sent = worker.sent.filter((m) => m.type === 'decode');
    expect(sent[0]).toMatchObject({ data: base[0], dependent: dependent[0] });
    expect(sent[1]).toMatchObject({ data: base[1], dependent: null });
  });

  it('marks the frame of a pair, and no other', async () => {
    const { worker, decoder, frames } = setup();
    await decoder.configure({ codingType: CodingType.AVC, firstUnit: base[0]!, stereo: { baseViewIsRight: false } });
    decoder.decode(unit(0));
    decoder.decode(unit(1));
    worker.reply({ type: 'picture', picture: picture(0, { stereo: true }) });
    worker.reply({ type: 'picture', picture: picture(41_708, { width: 4, displayWidth: 4, data: new Uint8Array(12) }) });
    expect(frames).toHaveLength(2);
    expect(stereoFrames.has(frames[0]!)).toBe(true);
    expect(stereoFrames.has(frames[1]!)).toBe(false);
  });
});

describe('the video decoder worker with the MVC decoder', () => {
  it('decodes pairs from mvc.wasm, side by side, at their units times', async () => {
    const posted: FromVideoWorker[] = [];
    const wasm = readFileSync('packages/engine/wasm/mvc/mvc.wasm');
    const core = new VideoWorkerCore({
      post: (m) => posted.push(m),
      openDecoder: videoDecoderOpener(() => Promise.resolve(new Response(wasm, { headers: { 'content-type': 'application/wasm' } }))),
      now: () => 0,
    });
    await core.handle({ type: 'open', wasmUrl: 'https://example.test/mvc.wasm', codec: WasmVideoCodec.MVC, timeoutMs: null, baseViewIsRight: false });
    expect(posted).toEqual([{ type: 'opened' }]);
    for (let i = 0; i < 24; i++) await core.handle({ type: 'decode', id: i + 1, data: base[i]!, dependent: dependent[i]!, ptsUs: i * 41_708.33, discard: i < 4 });
    await core.handle({ type: 'flush', id: 99 });
    const pictures = posted.flatMap((m) => (m.type === 'picture' ? [m.picture] : []));
    expect(pictures).toHaveLength(20); // the four discard units' pictures are not sent
    expect(pictures[0]).toMatchObject({ stereo: true, width: 640, height: 176, displayWidth: 640, displayHeight: 176, ptsUs: Math.round(4 * 41_708.33), durationUs: 41_708 });
    expect(pictures.at(-1)!.ptsUs).toBe(Math.round(23 * 41_708.33));
    expect(posted.at(-1)).toEqual({ type: 'flushed', id: 99 });
  });

  it('gives single pictures for units with no dependent unit', async () => {
    const posted: FromVideoWorker[] = [];
    const wasm = readFileSync('packages/engine/wasm/mvc/mvc.wasm');
    const core = new VideoWorkerCore({ post: (m) => posted.push(m), openDecoder: videoDecoderOpener(() => Promise.resolve(new Response(wasm))), now: () => 0 });
    await core.handle({ type: 'open', wasmUrl: 'https://example.test/mvc.wasm', codec: WasmVideoCodec.MVC, timeoutMs: null });
    for (let i = 0; i < 6; i++) await core.handle({ type: 'decode', id: i + 1, data: base[i]!, ptsUs: i * 41_708, discard: false });
    await core.handle({ type: 'flush', id: 9 });
    const pictures = posted.flatMap((m) => (m.type === 'picture' ? [m.picture] : []));
    expect(pictures).toHaveLength(6);
    expect(pictures.every((p) => p.stereo === undefined && p.width === 320)).toBe(true);
  });
});
