// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LineUpError, normaliseFingerprint, type Fingerprints } from '@seikou/lineup';
import type { EditionSummary, EpisodeRef, ReleasePair, ReleaseSide, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import type { Catalogue, SeasonEdition } from '@seikou/titles/catalogue';
import { OtherReleaseService, type OtherReleaseOptions, type SideReader } from './service';
import { LineUpStore } from './store';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lineup-service-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Two titles, each a season of a Japanese and a US edition: "Starfall Wanderer" (t1, 2 episodes) and "Lantern Road" (t2, 1).

const edition = (key: string, audio: string[], preferred: boolean): EditionSummary => ({
  key, label: key, region: key.toUpperCase(), publisher: null, catalogueNumbers: [], languages: { audio, subtitles: [] }, discCount: 1, preferred, shown: preferred,
});
const eps = (discId: string, count: number): EpisodeRef[] => Array.from({ length: count }, (_, i) => ({ number: i + 1, name: null, runtimeMin: 24, discId, playlistId: String(i + 1).padStart(5, '0') }));
const part = (e: EpisodeRef[]): SeasonEdition => ({ discs: [], episodes: e, extras: [] });

function catalogue(): Catalogue {
  const parts: Record<string, SeasonEdition> = { 't1/jp': part(eps('a-jp', 2)), 't1/us': part(eps('a-us', 2)), 't2/jp': part(eps('b-jp', 1)), 't2/us': part(eps('b-us', 1)) };
  const season = { id: 's1', editions: [edition('jp', ['jpn'], true), edition('us', ['eng', 'jpn'], false)] } as unknown as SeasonDetail;
  return {
    titles: [{ id: 't1' }, { id: 't2' }],
    detail: (id: string) => (id === 't1' || id === 't2' ? ({ seasons: [season] } as unknown as TitleDetail) : null),
    seasonEdition: (titleId: string, _s: string, key: string) => parts[`${titleId}/${key}`] ?? null,
  } as unknown as Catalogue;
}

function rng(seed: number): () => number {
  let a = seed;
  return () => (a = (a * 1103515245 + 12345) % 2147483648) / 2147483648;
}
/** About six minutes of made-up scenes, as raw pictures of 64 values. */
function pictures(seed: number): Float32Array[] {
  const r = rng(seed);
  const out: Float32Array[] = [];
  while (out.length < 8640) {
    const scene = Float32Array.from({ length: 64 }, () => 16 + r() * 220);
    const length = 12 + Math.floor(r() * 40);
    for (let i = 0; i < length && out.length < 8640; i++) out.push(scene.map((v) => v + r() - 0.5));
  }
  return out;
}
const card = Float32Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 40 : 200));
const prints = (raw: Float32Array[]): Fingerprints => ({ fpsNum: 24, fpsDen: 1, frames: raw.map(normaliseFingerprint) });
const base = pictures(3);
const OWN = prints(base);
const OTHER = prints([...Array.from({ length: 7 }, () => card), ...base]);

interface Harness {
  svc: OtherReleaseService;
  store: LineUpStore;
  decoded: string[];
  /** Each `plan` call, and the most decodes that ran at one time. */
  plans: string[];
  running: { now: number; peak: number };
  clock: { t: number };
  busy: { disc: boolean; other: boolean };
  sleeps: number[];
  pair: (titleId: string, number: number) => ReleasePair;
}

function setup(over: Partial<Omit<OtherReleaseOptions, 'watched'>> & { fail?: (side: ReleaseSide) => Error | null; lengths?: (side: ReleaseSide) => number; watched?: Record<string, number>; stayBusy?: boolean; stamps?: (side: ReleaseSide) => string; planFail?: (side: ReleaseSide) => Error | null; decodeMs?: number } = {}): Harness {
  const store = new LineUpStore(dir, 1 << 30);
  const decoded: string[] = [];
  const plans: string[] = [];
  const running = { now: 0, peak: 0 };
  const clock = { t: new Date(2026, 0, 10, 23, 0).getTime() };
  const busy = { disc: false, other: false };
  const sleeps: number[] = [];
  const sides: SideReader = {
    plan: async (side) => {
      plans.push(`${side.discId}/${side.playlistId}`);
      const err = over.planFail?.(side);
      if (err) throw err;
      return { stamp: `stamp-${side.discId}-${side.playlistId}-${over.stamps?.(side) ?? ''}`, durationS: over.lengths?.(side) ?? 1440 };
    },
    fingerprint: async (side, signal) => {
      decoded.push(`${side.discId}/${side.playlistId}`);
      running.peak = Math.max(running.peak, ++running.now);
      await new Promise((r) => setTimeout(r, over.decodeMs ?? 1));
      running.now--;
      signal.throwIfAborted();
      const err = over.fail?.(side);
      if (err) throw err;
      return side.discId.endsWith('-us') ? OTHER : OWN;
    },
  };
  const svc = new OtherReleaseService({
    store, sides,
    titles: over.titles ?? { catalogue: (() => { const c = catalogue(); return () => c; })() },
    watched: () => new Map(Object.entries(over.watched ?? {})),
    activity: { busy: () => busy.disc },
    busy: () => busy.other,
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
      if (!over.stayBusy) busy.disc = busy.other = false;
    },
    ...(over.windowEnd ? { windowEnd: over.windowEnd } : {}),
  });
  const pair = (titleId: string, number: number): ReleasePair => svc.pairsFor(titleId === 't1' ? 'a-jp' : 'b-jp', String(number).padStart(5, '0'))[0]!;
  return { svc, store, decoded, plans, running, clock, busy, sleeps, pair };
}

describe('OtherReleaseService', () => {
  it('finds a playing playlist its pair, and none for a playlist that has none', () => {
    const { svc } = setup();
    expect(svc.pairsFor('a-jp', '00002').map((p) => [p.titleId, p.number, p.other.discId, p.other.playlistId, p.otherLabel])).toEqual([['t1', 2, 'a-us', '00002', 'USBD']]);
    expect(svc.pairsFor('a-us', '00001')).toEqual([]); // the Japanese edition adds nothing to the US one
    expect(svc.pairsFor('nope', '00001')).toEqual([]);
  });

  it('is pending until asked, then ready with the offset, and decodes nothing again', async () => {
    const { svc, decoded, pair } = setup();
    const p = pair('t1', 1);
    expect(await svc.state(p)).toEqual({ state: 'pending' });
    expect(decoded).toEqual([]);
    svc.ask(p);
    svc.ask(p);
    await svc.idle();
    expect(await svc.state(p)).toEqual({ state: 'ready', offsetFrames: 7, fpsNum: 24, fpsDen: 1 });
    expect(decoded).toEqual(['a-jp/00001', 'a-us/00001']);
    svc.ask(p);
    await svc.idle();
    expect(decoded).toHaveLength(2);
  });

  it('runs an asked pair while a disc is being read, and makes the nightly pass wait', async () => {
    const h = setup();
    h.busy.disc = true;
    h.svc.ask(h.pair('t1', 1));
    await h.svc.idle();
    expect(h.sleeps).toEqual([]);
    expect(await h.svc.state(h.pair('t1', 1))).toMatchObject({ state: 'ready' });
    h.busy.other = true;
    await h.svc.startNightly();
    expect(h.sleeps[0]).toBe(30_000);
    expect(await h.svc.state(h.pair('t1', 2))).toMatchObject({ state: 'ready' });
  });

  it('lines the library up at night, the title watched last first', async () => {
    const h = setup({ watched: { 'b-us': 50, 'a-jp': 10 } });
    await h.svc.startNightly();
    expect(h.decoded.filter((d) => d.includes('-jp/'))).toEqual(['b-jp/00001', 'a-jp/00001', 'a-jp/00002']);
    expect(await h.svc.counts('t1', 's1')).toEqual({ ready: 2, pending: 0, refused: 0 });
  });

  it('stops waiting when the window ends', async () => {
    const late = setup({ windowEnd: { hour: 23, minute: 30 }, stayBusy: true });
    late.busy.other = true; // and stays so: the window closes first
    await late.svc.startNightly();
    expect(late.decoded).toEqual([]);
    expect(late.sleeps).toHaveLength(60);
  });

  it('starts nothing by day', async () => {
    const h = setup();
    h.clock.t = new Date(2026, 0, 10, 12, 0).getTime();
    await h.svc.startNightly();
    expect(h.decoded).toEqual([]);
  });

  it('keeps a failed decode as failed, goes on to the next pair, and tries it again on a later night only', async () => {
    let failing = true;
    const h = setup({ fail: (side) => (failing && side.discId === 'a-us' && side.playlistId === '00001' ? new Error('ffmpeg ended with 1') : null) });
    await h.svc.startNightly();
    expect(await h.svc.state(h.pair('t1', 1))).toEqual({ state: 'refused', code: 'failed' });
    expect(await h.svc.state(h.pair('t1', 2))).toMatchObject({ state: 'ready' });
    expect(await h.svc.counts('t1', 's1')).toEqual({ ready: 1, pending: 0, refused: 1 });
    const before = h.decoded.length;
    await h.svc.startNightly(); // the same night: not again
    expect(h.decoded).toHaveLength(before);
    failing = false;
    h.clock.t += 24 * 3_600_000;
    await h.svc.startNightly();
    expect(await h.svc.state(h.pair('t1', 1))).toMatchObject({ state: 'ready' });
  });

  it('keeps what the matcher refuses, with the time for pictures that part, and never tries it again', async () => {
    const h = setup({ fail: (side) => (side.discId === 'a-us' ? new LineUpError('differs', 'differs', 61_000) : null) });
    await h.svc.startNightly();
    expect(await h.svc.state(h.pair('t1', 1))).toEqual({ state: 'refused', code: 'differs', atMs: 61_000 });
    const before = h.decoded.length;
    h.clock.t += 24 * 3_600_000;
    await h.svc.startNightly();
    expect(h.decoded).toHaveLength(before);
  });

  it('refuses a pair whose lengths are over five minutes apart, or over three hours, without decoding', async () => {
    const h = setup({ lengths: (side) => (side.discId === 'a-us' ? 1440 + 301 : side.discId === 'b-jp' ? 3 * 3600 + 1 : 1440) });
    h.svc.ask(h.pair('t1', 1));
    h.svc.ask(h.pair('t2', 1));
    await h.svc.idle();
    expect(await h.svc.state(h.pair('t1', 1))).toEqual({ state: 'refused', code: 'no-match' });
    expect(await h.svc.state(h.pair('t2', 1))).toEqual({ state: 'refused', code: 'too-long' });
    expect(h.decoded).toEqual([]);
  });

  it('writes nothing for a job stopped by close, and the pair is pending for the next service', async () => {
    const h = setup();
    const p = h.pair('t1', 1);
    h.svc.ask(p);
    await new Promise((r) => setTimeout(r, 0));
    h.svc.close();
    await h.svc.idle();
    const again = setup();
    expect(await again.svc.state(p)).toEqual({ state: 'pending' });
  });

  it('keeps the sides it decoded, so a pair whose answer is lost is lined up again without a decode', async () => {
    const h = setup();
    const p = h.pair('t1', 1);
    h.svc.ask(p);
    await h.svc.idle();
    for (const name of readdirSync(dir)) if (name.endsWith('.json')) rmSync(join(dir, name));
    const again = setup({ fail: () => new Error('must not decode') });
    expect(await again.svc.state(p)).toEqual({ state: 'pending' });
    again.svc.ask(p);
    await again.svc.idle();
    expect(again.decoded).toEqual([]);
    expect(await again.svc.state(p)).toEqual({ state: 'ready', offsetFrames: 7, fpsNum: 24, fpsDen: 1 });
  });

  it('runs one decode at a time, an asked pair after the night job in flight', async () => {
    const h = setup({ decodeMs: 15 });
    const night = h.svc.startNightly();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.running.now).toBe(1);
    const manual: ReleasePair = { ...h.pair('t1', 1), own: { discId: 'c-jp', playlistId: '00001' }, other: { discId: 'c-us', playlistId: '00001' } };
    h.svc.ask(manual);
    await night;
    await h.svc.idle();
    expect(h.running.peak).toBe(1);
    expect((await h.svc.state(manual)).state).toBe('ready');
    // the asked pair ran before the rest of the night's
    expect(h.decoded.indexOf('c-jp/00001')).toBeLessThan(h.decoded.length - 2);
  });

  it('asks again for a side that could not be read once', async () => {
    let fail = true;
    const h = setup({ planFail: () => (fail ? new Error('drive asleep') : null) });
    const p = h.pair('t1', 1);
    expect(await h.svc.state(p)).toEqual({ state: 'refused', code: 'failed' });
    fail = false;
    expect(await h.svc.state(p)).toEqual({ state: 'pending' });
  });

  it('keeps the newest sixteen asked pairs waiting; the rest stay pending for the night', async () => {
    const h = setup();
    const made = Array.from({ length: 20 }, (_, i): ReleasePair => ({ ...h.pair('t1', 1), own: { discId: `m${i}-jp`, playlistId: '00001' }, other: { discId: `m${i}-us`, playlistId: '00001' } }));
    for (const p of made) h.svc.ask(p);
    await h.svc.idle();
    const states = await Promise.all(made.map(async (p) => (await h.svc.state(p)).state));
    // the first started at once; of the nineteen after it the oldest three were let go
    expect(states).toEqual(['ready', 'pending', 'pending', 'pending', ...Array.from({ length: 16 }, () => 'ready')]);
  }, 60_000);

  it('counts a season from the keys it holds for ten minutes, across catalogue rebuilds', async () => {
    const h = setup({ titles: { catalogue: () => catalogue() } });
    await h.svc.counts('t1', 's1');
    await h.svc.counts('t1', 's1');
    expect(h.plans.filter((x) => x === 'a-jp/00001')).toHaveLength(1);
    h.clock.t += 11 * 60_000;
    await h.svc.counts('t1', 's1');
    expect(h.plans.filter((x) => x === 'a-jp/00001')).toHaveLength(2);
  });

  it('never answers a playing episode from a held key: a disc replaced a moment ago is pending, not its old offset', async () => {
    let replaced = false;
    const h = setup({ stamps: (side) => (replaced && side.discId === 'a-us' ? 'new' : 'old') });
    const p = h.pair('t1', 1);
    h.svc.ask(p);
    await h.svc.idle();
    expect(await h.svc.state(p)).toMatchObject({ state: 'ready', offsetFrames: 7 });
    replaced = true;
    h.clock.t += 1000;
    expect(await h.svc.state(p)).toEqual({ state: 'pending' });
  });
});
