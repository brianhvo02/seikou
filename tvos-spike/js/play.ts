// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: Seikou's Player plays a packed disc in real time, and the app's hardware decoder shows the video.
// The app calls frame() sixty times a second; vtDecode, vtFlush and vtClock are the app's (Sources/Video.swift).
import { createRing, renderQuantum, ringViews } from '../../packages/engine/src/audio/ring';
import { createAudioDecoderFactory } from '../../packages/engine/src/decode/audio-decoder';
import { Player } from '../../packages/engine/src/player';
import type { EngineEvent } from '../../packages/engine/src/protocol';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
declare const vtDecode: (data: Uint8Array, ptsUs: number, key: boolean) => void;
declare const vtFlush: () => void;
declare const vtClock: (us: number, playing: boolean) => void;
declare const vtStatus: () => string;

const g = globalThis as any;
interface Timer { id: number; due: number; fn: () => void }
let timers: Timer[] = []; let nextTimer = 1;
g.setTimeout = (fn: () => void, ms = 0): number => { timers.push({ id: nextTimer, due: now() + ms, fn }); return nextTimer++; };
g.clearTimeout = (id: number): void => { timers = timers.filter((t) => t.id !== id); };
g.setInterval = (fn: () => void, ms = 0): number => { const id = nextTimer++; const again = (): void => { timers.push({ id, due: now() + ms, fn: () => { again(); fn(); } }); }; again(); return id; };
g.clearInterval = g.clearTimeout;

function blob(bytes: Uint8Array, size: number): Blob {
  const make = (from: number, to: number): any => ({
    size: Math.max(0, to - from),
    slice: (a = 0, b?: number) => make(Math.min(to, from + a), Math.min(to, b === undefined ? to : from + b)),
    arrayBuffer: async () => { const out = new Uint8Array(Math.max(0, to - from)); out.set(bytes.subarray(Math.min(from, bytes.length), Math.min(to, bytes.length))); return out.buffer; },
    stream: () => { let sent = false; return { getReader: () => ({ read: async () => { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes.subarray(Math.min(from, bytes.length), Math.min(to, bytes.length)) }; }, cancel: async () => undefined }) }; },
  });
  return make(0, size);
}
function unpack(pack: Uint8Array): Array<readonly [string, Blob]> {
  let nl = 0; while (pack[nl] !== 10) nl++;
  const index: Array<{ path: string; size: number; kept: number }> = JSON.parse(new TextDecoder().decode(pack.subarray(0, nl)));
  let at = nl + 1;
  return index.map((f) => { const b = blob(pack.subarray(at, at + f.kept), f.size); at += f.kept; return [f.path, b] as const; });
}

const events: EngineEvent[] = [];
const sent = { units: 0, bytes: 0, keys: 0, flushes: 0 };
const player = new Player({
  emit: (e: EngineEvent) => { events.push(e); if ((e as any).type === 'chapters') say('playlist ' + (e as any).playlistId); if ((e as any).type === 'notice' || (e as any).type === 'error') say(JSON.stringify(e).slice(0, 200)); },
  videoCodecApi: {
    // the hardware decoder shows each picture itself at its time; the engine is told at once that it came out
    create: (init: any) => ({ state: 'unconfigured', decodeQueueSize: 0, configure() { this.state = 'configured'; },
      decode(chunk: any) { vtDecode(chunk.data, chunk.timestamp, chunk.type === 'key'); sent.units++; sent.bytes += chunk.data.length; if (chunk.type === 'key') sent.keys++; init.output({ timestamp: chunk.timestamp, displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080, close: () => undefined }); },
      async flush() {}, reset() { this.state = 'unconfigured'; vtFlush(); sent.flushes++; }, close() { this.state = 'closed'; } }),
    isConfigSupported: async (config: any) => ({ supported: true, config }),
    makeChunk: (init: any) => init,
  },
  nowMs: () => now(),
  requestFrame: () => undefined,
  createAudioDecoder: createAudioDecoderFactory(() => Promise.reject(new Error('no sound in this step'))),
  createCompositor: () => ({ resize: () => undefined, drawVideo: () => undefined }),
  setTimer: (ms: number, fn: () => void) => { const id = g.setTimeout(fn, ms); return () => g.clearTimeout(id); },
} as any);

const ring = createRing(48_000, 2); const views = ringViews(ring);
const left = new Float32Array(128); const right = new Float32Array(128);
let open = false; let lastUs = -1; let lastSay = 0; let worst = 0; let work = 0; let lastAt = now(); let owed = 0;
g.frame = (): void => {
  const a = now();
  const due = timers.filter((t) => t.due <= a);
  if (due.length) { timers = timers.filter((t) => t.due > a); for (const t of due) t.fn(); }
  if (!open) return;
  // the audio ring is drained as a sound card would (nothing is audible in this step)
  owed += ((a - lastAt) / 1000) * 48_000 / 128; lastAt = a;
  for (; owed >= 1; owed--) renderQuantum(views, left, right);
  player.tick();
  const us: number = (player as any).clock.nowUs();
  vtClock(us, us !== lastUs);
  lastUs = us;
  const took = now() - a; worst = Math.max(worst, took); work += took;
  if (a - lastSay >= 5000) {
    say(`clock ${(us / 1e6).toFixed(1)} s; sent ${sent.units} pictures (${sent.keys} key, ${(sent.bytes / 1e6).toFixed(0)} MB, ${sent.flushes} flushes); script ${(work / 50).toFixed(0)}% of a core, worst frame ${worst.toFixed(0)} ms; ${vtStatus()}`);
    lastSay = a; worst = 0; work = 0;
  }
};
(async () => {
  await player.handle({ type: 'attachAudio', ring } as any);
  await player.handle({ type: 'attachCanvas', canvas: {} as any } as any);
  const opening = player.handle({ type: 'open', disc: { kind: 'files', entries: unpack(readBin('real.pack')) } } as any);
  open = true; lastAt = now();
  await opening;
  say('disc open');
})().catch((e) => say('FAILED ' + (e?.stack ?? e)));
