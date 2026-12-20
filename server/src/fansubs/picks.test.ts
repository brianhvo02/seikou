// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FansubPickRequest } from '@seikou/nas/nas-api';
import type { AudioDecoder } from '@seikou/fansubs/audio-decoder';
import type { FetchCache } from '@seikou/fansubs/fetch-cache';
import { NotFoundOnTosho } from '@seikou/fansubs/tosho';
import type { Tosho, ToshoRelease } from '@seikou/fansubs/tosho';
import type { LevelDiscSource } from '../levels/level-discs';
import type { FansubDiscs } from './disc-lookup';
import { FansubPicks, TooManyPicks } from './picks';

const TRACK_XZ = readFileSync(new URL('../../../packages/fansubs/src/__fixtures__/track.ass.xz', import.meta.url));
const trackUrl = (fileId: number, track: number): string => `https://tosho.example/attach/${fileId}-${track}.ass.xz`;
const RELEASE: ToshoRelease = {
  id: 900, title: '[grp] Lantern Road - 01 [1080p]', infoHash: 'a'.repeat(40), date: 0, files: [
    { id: 11, name: '[grp] Lantern Road - 01.mkv', size: 1000, tracks: [{ track: 0, language: 'eng', name: 'Full', format: 'ASS', url: trackUrl(11, 0), isDefault: true, forced: false }] },
    { id: 21, name: '[grp] Lantern Road - 02.mkv', size: 1000, tracks: [0, 1].map((track) => ({ track, language: 'eng', name: track ? 'Signs' : 'Full', format: 'ASS', url: trackUrl(21, track), isDefault: !track, forced: false })) },
    { id: 22, name: '[grp] Lantern Road - 03.mkv', size: 1000, tracks: [{ track: 0, language: 'eng', name: 'Full', format: 'ASS', url: trackUrl(22, 0), isDefault: true, forced: false }] },
  ],
} as unknown as ToshoRelease;
const req = (playlistId = '00001'): FansubPickRequest => ({ fileId: 11, track: 0, discKey: 'disc-a', playlistId });

/** A promise a test lets go of. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

let tmp: string;
let downloadGate: Promise<void> | null;
/** Per URL, held over `downloadGate`. */
let urlGates: Map<string, Promise<void>>;
let discsGate: Promise<void> | null;
let byId: ReturnType<typeof vi.fn>;
let downloads: { url: string; urgent: boolean | undefined }[];
let discsAsked: number;

function makePicks(): FansubPicks {
  byId = vi.fn(async () => RELEASE);
  const tosho = {
    byId,
    async download(url: string, opts?: { urgent?: boolean }) {
      downloads.push({ url, urgent: opts?.urgent });
      if (url.endsWith('/attachments')) throw new NotFoundOnTosho('no pack');
      await (urlGates.get(url) ?? downloadGate);
      return TRACK_XZ;
    },
    fontPackUrl: (fileId: number) => `https://tosho.example/file/${fileId}/attachments`,
  } as unknown as Tosho;
  const cache = { get: (_url: string, fn: () => Promise<Buffer>) => fn() } as unknown as FetchCache;
  const lookup = { discIds: () => ['d1'], durationMs: () => 1000 } as unknown as FansubDiscs;
  const discs = async (): Promise<LevelDiscSource | null> => {
    discsAsked++;
    await discsGate;
    return null;
  };
  const picks = new FansubPicks({ dataDir: tmp, tosho, cache, discs, lookup, decoder: {} as AudioDecoder, log: () => {} });
  picks.noteRelease(RELEASE);
  return picks;
}

/** The same request's pick, lined up, from a store of its own. */
async function makeLinedUp(): Promise<{ id: string }> {
  const dir = tmp;
  tmp = mkdtempSync(join(tmpdir(), 'fansub-picks-'));
  try {
    return await makePicks().pick('p2', req());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    tmp = dir;
  }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(check()).toBe(true);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fansub-picks-'));
  downloadGate = null;
  urlGates = new Map();
  discsGate = null;
  downloads = [];
  discsAsked = 0;
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('FansubPicks', () => {
  it('a pick with count false does not count', async () => {
    const picks = makePicks();
    const all = Array.from({ length: 21 }, (_, i) => picks.pick('p1', req(String(i).padStart(5, '0')), { count: false }));
    await expect(Promise.all(all)).resolves.toHaveLength(21);
    // the hourly allowance is still whole
    for (let i = 0; i < 20; i++) picks.countPick('p1');
    expect(() => picks.countPick('p1')).toThrow(TooManyPicks);
  });

  it('a joined build counts once', async () => {
    const picks = makePicks();
    const [a, b] = await Promise.all([picks.pick('p1', req()), picks.pick('p1', req())]);
    expect(a.id).toBe(b.id);
    expect(byId).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 19; i++) picks.countPick('p1');
    expect(() => picks.countPick('p1')).toThrow(TooManyPicks);
  });

  it('a given release skips the listing and paces as asked', async () => {
    const picks = makePicks();
    await picks.pick('p1', req(), { release: RELEASE, urgent: false });
    expect(byId).not.toHaveBeenCalled();
    expect(downloads.every((d) => d.urgent === false)).toBe(true);
  });

  it('status steps downloading, lining-up, ready', async () => {
    const picks = makePicks();
    const dl = gate();
    const disc = gate();
    downloadGate = dl.wait;
    discsGate = disc.wait;
    expect(picks.status(req())).toBe('none');
    const work = picks.pick('p1', req());
    await until(() => downloads.length > 0);
    expect(picks.status(req())).toBe('downloading');
    dl.open();
    await until(() => discsAsked > 0);
    expect(picks.status(req())).toBe('lining-up');
    disc.open();
    await work;
    expect(picks.status(req())).toBe('ready');
  });

  it("a pick on the release's own timing is never lined up, and carries its offset", async () => {
    const picks = makePicks();
    const stages = new Set<string>();
    const dl = gate();
    downloadGate = dl.wait;
    const work = picks.pick('p1', { ...req(), timing: { kind: 'own', offsetMs: -1500 } });
    await until(() => downloads.length > 0);
    stages.add(picks.status(req()));
    dl.open();
    const pick = await work;
    expect(discsAsked).toBe(0);
    expect(stages).toEqual(new Set(['downloading']));
    expect(pick.source.alignment).toEqual({ kind: 'original' });
    expect(pick.offsetMs).toBe(-1500);
    expect(pick.id).toBe((await makeLinedUp()).id);
  });

  it('a pick asked for with one timing while it is being made with another gets its own timing', async () => {
    const picks = makePicks();
    const [lined, own] = await Promise.all([
      picks.pick('p1', { ...req(), timing: { kind: 'line-up' } }),
      picks.pick('p2', { ...req(), timing: { kind: 'own', offsetMs: 250 } }),
    ]);
    expect(lined.source.alignment.kind).not.toBe('original');
    expect([own.source.alignment.kind, own.offsetMs]).toEqual(['original', 250]);
  });

  it('a kept pick is made again only when the viewer asks for another timing', async () => {
    const picks = makePicks();
    const own = await picks.pick('p1', { ...req(), timing: { kind: 'own', offsetMs: 0 } });
    const before = downloads.length;
    // no timing (Up next, a resume): the kept one, as it is
    expect(await picks.pick('p1', req())).toEqual(own);
    // the same timing: the kept one
    expect(await picks.pick('p1', { ...req(), timing: { kind: 'own', offsetMs: 0 } })).toEqual(own);
    expect(downloads.length).toBe(before);
    // another offset: made again, under the same id
    const moved = await picks.pick('p1', { ...req(), timing: { kind: 'own', offsetMs: 250 } });
    expect(moved.id).toBe(own.id);
    expect(moved.offsetMs).toBe(250);
    // lined up after all: made again, and the disc is asked for
    const lined = await picks.pick('p1', { ...req(), timing: { kind: 'line-up' } });
    expect(lined.id).toBe(own.id);
    expect(discsAsked).toBeGreaterThan(0);
    expect(lined.source.alignment.kind).not.toBe('original');
    expect(lined.offsetMs).toBe(0);
    // and a lined-up pick asked for lined up is kept
    const again = downloads.length;
    expect(await picks.pick('p1', { ...req(), timing: { kind: 'line-up' } })).toEqual(lined);
    expect(downloads.length).toBe(again);
  });

  it('whenNoInteractive waits for an urgent build and not for a non-urgent one', async () => {
    const picks = makePicks();
    await expect(picks.whenNoInteractive()).resolves.toBeUndefined();
    const dl = gate();
    downloadGate = dl.wait;
    const background = picks.pick('p1', req('00001'), { urgent: false, count: false });
    await until(() => downloads.length > 0);
    expect(picks.interactiveBuilding()).toBe(0);
    let free = false;
    void picks.whenNoInteractive().then(() => (free = true));
    await settle();
    expect(free).toBe(true);

    const urgent = picks.pick('p1', req('00002'));
    expect(picks.interactiveBuilding()).toBe(1);
    free = false;
    void picks.whenNoInteractive().then(() => (free = true));
    await settle();
    expect(free).toBe(false);
    dl.open();
    await Promise.all([background, urgent]);
    await settle();
    expect(free).toBe(true);
    expect(picks.interactiveBuilding()).toBe(0);
  });

  it('a background build sends nothing more while an interactive pick builds', async () => {
    const picks = makePicks();
    const first = gate();
    const urgentTrack = gate();
    urlGates.set(trackUrl(21, 0), first.wait);
    urlGates.set(trackUrl(22, 0), urgentTrack.wait);
    const background = picks.pick('p1', { fileId: 21, track: 0, discKey: 'disc-a', playlistId: '00002' }, { urgent: false, count: false });
    await until(() => downloads.some((d) => d.url === trackUrl(21, 0)));
    const urgent = picks.pick('p1', { fileId: 22, track: 0, discKey: 'disc-a', playlistId: '00003' });
    await until(() => downloads.some((d) => d.url === trackUrl(22, 0)));
    // the background build's first track lands while the urgent pick is still downloading
    first.open();
    for (let i = 0; i < 20; i++) await settle();
    expect(downloads.some((d) => d.url === trackUrl(21, 1))).toBe(false);
    urgentTrack.open();
    await urgent;
    await background;
    expect(downloads.some((d) => d.url === trackUrl(21, 1))).toBe(true);
    const order = downloads.map((d) => d.url);
    expect(order.indexOf(trackUrl(21, 1))).toBeGreaterThan(order.indexOf('https://tosho.example/file/22/attachments'));
  });

  it('a background build an interactive caller joins goes on at once', async () => {
    const picks = makePicks();
    const first = gate();
    const other = gate();
    urlGates.set(trackUrl(21, 0), first.wait);
    urlGates.set(trackUrl(22, 0), other.wait);
    const bgReq = { fileId: 21, track: 0, discKey: 'disc-a', playlistId: '00002' };
    const background = picks.pick('p1', bgReq, { urgent: false, count: false });
    await until(() => downloads.some((d) => d.url === trackUrl(21, 0)));
    const urgent = picks.pick('p1', { fileId: 22, track: 0, discKey: 'disc-a', playlistId: '00003' });
    first.open();
    for (let i = 0; i < 10; i++) await settle();
    expect(downloads.some((d) => d.url === trackUrl(21, 1))).toBe(false);
    // Up next asks for the held build: it is interactive now and doesn't wait on itself or the other pick
    const joined = picks.pick('p1', bgReq);
    await until(() => downloads.some((d) => d.url === trackUrl(21, 1)));
    await expect(Promise.all([background, joined])).resolves.toHaveLength(2);
    other.open();
    await urgent;
  });
});
