// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway measurement: Seikou's whole player (navigation, menus, subtitles, demux) on a packed disc, with a video
// decoder and a compositor that do nothing, as they would be native in an app. The player's clock is stepped as fast
// as the script runs, so "x real time" says how much room there is: 5x means a fifth of one core.
import { createRing, renderQuantum, ringViews } from '../../packages/engine/src/audio/ring';
import { createAudioDecoderFactory } from '../../packages/engine/src/decode/audio-decoder';
import { Player } from '../../packages/engine/src/player';
import type { EngineCommand, EngineEvent } from '../../packages/engine/src/protocol';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
declare const DISCS: string;

const STEP_MS = 640 / 48;
const clock = { ms: 1000 };

// timers on the player's clock, run by the loop below (a bare JavaScriptCore context has none)
interface Timer { id: number; due: number; fn: () => void }
let timers: Timer[] = []; let nextTimer = 1;
const g = globalThis as any;
g.setTimeout = (fn: () => void, ms = 0): number => { timers.push({ id: nextTimer, due: clock.ms + ms, fn }); return nextTimer++; };
g.clearTimeout = (id: number): void => { timers = timers.filter((t) => t.id !== id); };
g.setInterval = (fn: () => void, ms = 0): number => { const id = nextTimer++; const again = (): void => { timers.push({ id, due: clock.ms + ms, fn: () => { again(); fn(); } }); }; again(); return id; };
g.clearInterval = g.clearTimeout;
function runTimers(): void {
  const due = timers.filter((t) => t.due <= clock.ms);
  if (!due.length) return;
  timers = timers.filter((t) => t.due > clock.ms);
  for (const t of due) t.fn();
}
const turn = async (): Promise<void> => { runTimers(); for (let i = 0; i < 40; i++) await Promise.resolve(); };

/** Just enough of a Blob for FileSource, over bytes in memory. */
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

type Step = { at: number; cmd: EngineCommand } | { at: number; note: string };
interface Run { name: string; seconds: number; steps: Step[] }

async function run(r: Run): Promise<void> {
  clock.ms = 1000; timers = [];
  const events: EngineEvent[] = [];
  const drawn = { video: 0, pg: 0, pgPx: 0, ig: 0, igPx: 0 };
  // what the real compositor does with a plane before the upload: the changed rectangle as RGBA
  const take = (plane: any): number => { const d = plane.takeDirty(); if (!d || d.w <= 0 || d.h <= 0) return 0; plane.rgba(d); return d.w * d.h; };
  const player = new Player({
    emit: (e: EngineEvent) => { (e as any).atMs = clock.ms; events.push(e); },
    videoCodecApi: {
      create: (init: any) => ({ state: 'unconfigured', decodeQueueSize: 0, configure() { this.state = 'configured'; }, decode(chunk: any) { init.output({ timestamp: chunk.timestamp, displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080, close: () => undefined }); }, async flush() {}, reset() { this.state = 'unconfigured'; }, close() { this.state = 'closed'; } }),
      isConfigSupported: async (config: any) => ({ supported: true, config }),
      makeChunk: (init: any) => init,
    },
    nowMs: () => clock.ms,
    requestFrame: () => undefined,
    createAudioDecoder: createAudioDecoderFactory(() => Promise.reject(new Error('audio is native in an app'))),
    createCompositor: () => ({ resize: () => undefined, drawVideo: () => { drawn.video++; }, drawPg: (p: any) => { const n = take(p); if (n) { drawn.pg++; drawn.pgPx += n; } }, drawIg: (p: any) => { const n = take(p); if (n) { drawn.ig++; drawn.igPx += n; } } }),
    setTimer: (ms: number, fn: () => void) => { const id = g.setTimeout(fn, ms); return () => g.clearTimeout(id); },
  } as any);
  const ring = createRing(48_000, 2); const views = ringViews(ring);
  const left = new Float32Array(128); const right = new Float32Array(128);
  const t0 = now();
  await player.handle({ type: 'attachAudio', ring } as any);
  await player.handle({ type: 'attachCanvas', canvas: {} as any } as any);
  const opened = player.handle({ type: 'open', disc: { kind: 'files', entries: g.discEntries ? await g.discEntries(r.name) : unpack(readBin(r.name + '.pack')) } } as any);
  let isOpen = false; void opened.then(() => { isOpen = true; }, (e) => say('open failed ' + (e?.stack ?? e)));
  while (!isOpen) await turn();
  const openMs = now() - t0;
  const start = clock.ms; const t1 = now();
  let next = 0; const ticks: number[] = []; const big: Array<[number, number]> = []; const buckets: number[] = [];
  const pending: Promise<unknown>[] = [];
  while (clock.ms - start < r.seconds * 1000) {
    const a = now();
    while (next < r.steps.length && r.steps[next]!.at * 1000 <= clock.ms - start) {
      const s = r.steps[next++]!;
      if ('cmd' in s) pending.push(player.handle(s.cmd).catch((e) => say('command failed ' + e)));
    }
    clock.ms += STEP_MS;
    for (let q = 0; q < 5; q++) renderQuantum(views, left, right);
    player.tick();
    await turn();
    ticks.push(now() - a); big.push([now() - a, (clock.ms - start) / 1000]); const bk = Math.floor((clock.ms - start) / 4000); buckets[bk] = (buckets[bk] ?? 0) + (now() - a);
    if (events.some((e: any) => e.type === 'state' && e.state === 'error')) { say(r.name + ': the player failed: ' + JSON.stringify(events.filter((e: any) => e.type === 'error' || e.type === 'notice').slice(-3))); break; }
  }
  const wall = (now() - t1) / 1000;
  const played = (clock.ms - start) / 1000;
  ticks.sort((x, y) => x - y);
  const last = (type: string): any => { for (let i = events.length - 1; i >= 0; i--) if ((events[i] as any).type === type) return events[i]; return null; };
  const timeUs = (last('time') as any)?.timeUs ?? (last('clock') as any)?.timeUs;
  say(`${r.name}: open ${(openMs / 1000).toFixed(2)} s; ${played.toFixed(0)} s played in ${wall.toFixed(2)} s = ${(played / wall).toFixed(1)}x real time`);
  say(`${r.name}: tick median ${ticks[ticks.length >> 1]!.toFixed(2)} ms, 99th ${ticks[Math.floor(ticks.length * 0.99)]!.toFixed(1)} ms, worst ${ticks[ticks.length - 1]!.toFixed(1)} ms (budget ${STEP_MS.toFixed(1)} ms)`);
  say(`${r.name}: frames ${drawn.video}, subtitle updates ${drawn.pg} (${(drawn.pgPx / 1e6).toFixed(1)} Mpx), menu updates ${drawn.ig} (${(drawn.igPx / 1e6).toFixed(1)} Mpx), events ${events.length}, playlists ${events.filter((e: any) => e.type === 'chapters').map((e: any) => e.playlistId + '@' + ((e.atMs - start) / 1000).toFixed(1)).join(',')}, notices ${events.filter((e: any) => e.type === 'notice').map((e: any) => e.code + '@' + ((e.atMs - start) / 1000).toFixed(1)).join(',')}; menu ${events.filter((e: any) => e.type === 'menu' || e.type === 'menuState').map((e: any) => JSON.stringify(e).slice(0, 80)).slice(0, 6).join(' ')}${timeUs === undefined ? '' : ', at ' + (timeUs / 1e6).toFixed(1) + ' s'}`);
  say(`${r.name}: slowest ticks ` + big.sort((x, y) => y[0] - x[0]).slice(0, 8).map(([ms, at]) => `${ms.toFixed(0)} ms @${at.toFixed(1)}`).join(', '));
  say(`${r.name}: ms of work per 4 s of film: ` + buckets.map((b) => (b ?? 0).toFixed(0)).join(' '));
  await player.handle({ type: 'close' } as any).catch(() => undefined);
}

const key = (at: number, k: string): Step => ({ at, cmd: { type: 'menuKey', key: k } as any });
const RUNS: Record<string, Run> = {
  'disc-menu': { name: 'disc-menu', seconds: 30, steps: [key(3, 'down'), key(4, 'up'), key(5, 'right'), key(6, 'left'), key(8, 'ok'), key(15, 'popup'), key(17, 'down'), key(19, 'popup')] },
  'disc-subs': { name: 'disc-subs', seconds: 30, steps: [{ at: 0.5, cmd: { type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } } as any }] },
  'real': { name: 'real', seconds: 68, steps: [{ at: 34, cmd: { type: 'selectSubtitle', choice: { kind: 'pg', stream: 1 } } as any }, key(46, 'popup'), key(48, 'down'), key(50, 'up'), key(52, 'right'), key(54, 'left'), key(56, 'popup')] },
};
(async () => {
  say('WebAssembly: ' + typeof (globalThis as any).WebAssembly);
  for (const name of DISCS.split(',')) await run(RUNS[name]!);
  say('done');
})().catch((e) => say('FAILED ' + (e?.stack ?? e)));
