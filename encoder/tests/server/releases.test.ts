// SPDX-License-Identifier: LGPL-3.0-or-later
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discKeyOfFolder } from '../../src/disc/disc-key';
import { loadPlaylist } from '../../src/disc/playlist';
import { EpisodeInfoStore, type EpisodeInfo } from '../../src/plan/episode-info';
import { baseForDisc, rememberForDisc, releasesOf, showKeyOf, showKeysOf } from '../../src/server/releases';
import { NasClient } from '../../src/nas/client';
import { pairWithNas } from '../../src/nas/pairing';
import { startNasTestServer } from '../nas/nas-test-server';
import { fx } from '../paths';
import { jsonOf, startRouteFixture } from './route-fixture';

const OWN = { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 } as const;
const info = (titles: EpisodeInfo['titles']): EpisodeInfo => ({ chapterNames: {}, titles, savedAt: '2026-12-08T00:00:00Z' });

describe('the release store', () => {
  it('remembers a base per show', async () => {
    const store = releasesOf({ dataDir: mkdtempSync(join(tmpdir(), 'releases-')) });
    expect(await store.baseFor('anilist:101')).toBeNull();
    await store.remember('anilist:101', 'Lantern.Road.S01');
    await store.remember('anilist:202', 'Starfall.Wanderer.S02');
    await store.remember('anilist:101', 'Lantern.Road.S02');
    expect(await store.baseFor('anilist:101')).toBe('Lantern.Road.S02');
    expect(await store.baseFor('anilist:202')).toBe('Starfall.Wanderer.S02');
    expect(await store.baseFor('disc:x')).toBeNull();
  });

  it('keys a show by its AniList id, else by the disc', () => {
    const withAniList = info({
      '1': { title: OWN, episode: 1, name: null },
      '3': { title: { source: 'anilist', anilistId: 4242 }, episode: 2, name: null },
    });
    expect(showKeyOf('disc-key', withAniList)).toBe('anilist:4242');
    expect(showKeyOf('disc-key', info({ '1': { title: OWN, episode: 1, name: null } }))).toBe('disc:disc-key');
    expect(showKeyOf('disc-key', null)).toBe('disc:disc-key');
  });

  it('keys a show with several AniList entries by the entry of its first chapter', () => {
    const two = info({
      '5': { title: { source: 'anilist', anilistId: 202 }, episode: 1, name: null },
      '10': { title: { source: 'anilist', anilistId: 303 }, episode: 1, name: null },
      '1': { title: { source: 'anilist', anilistId: 101 }, episode: 1, name: null },
    });
    // by chapter number, not by the order the keys were written in or by text ('10' before '5')
    expect(showKeyOf('disc-key', two)).toBe('anilist:101');
    expect(showKeyOf('disc-key', info({ '10': two.titles['10']!, '5': two.titles['5']! }))).toBe('anilist:202');
  });

  it("keys a disc by its show and by itself, so its other playlists find the base", () => {
    expect(showKeysOf('disc-key', info({ '1': { title: { source: 'anilist', anilistId: 4242 }, episode: 1, name: null } }))).toEqual(['anilist:4242', 'disc:disc-key']);
    expect(showKeysOf('disc-key', null)).toEqual(['disc:disc-key']);
  });

  it("offers an episodes playlist's base to the same disc's extras playlist, and the show's before the disc's", async () => {
    const store = releasesOf({ dataDir: mkdtempSync(join(tmpdir(), 'releases-')) });
    const episodes = info({ '1': { title: { source: 'anilist', anilistId: 4242 }, episode: 1, name: null } });
    const extras: EpisodeInfo = { ...info({}), extras: { '1': 'NCOP1' } };
    await rememberForDisc(store, 'disc-a', episodes, 'Lantern.Road.S01');
    expect(await baseForDisc(store, 'disc-a', extras)).toBe('Lantern.Road.S01');
    expect(await baseForDisc(store, 'disc-b', extras)).toBeNull();
    // the season's next disc: its episodes take the show's base, its extras the disc's own once it has one
    await rememberForDisc(store, 'disc-b', episodes, 'Lantern.Road.S01.Part2');
    await store.remember('disc:disc-a', 'Lantern.Road.S01.Extras');
    expect(await baseForDisc(store, 'disc-a', episodes)).toBe('Lantern.Road.S01.Part2');
    expect(await baseForDisc(store, 'disc-a', extras)).toBe('Lantern.Road.S01.Extras');
  });

  it('survives a restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'releases-'));
    // Two app contexts over one data folder: the second is the app after a restart.
    await releasesOf({ dataDir }).remember('disc:k', 'Lantern.Road.S01');
    expect(await releasesOf({ dataDir }).baseFor('disc:k')).toBe('Lantern.Road.S01');
  });
});

describe('GET /api/discs/<key>/playlists/<id>/remux-preview', () => {
  it('answers the preview with the remembered base', async () => {
    const f = await startRouteFixture();
    try {
      const disc = fx('../fixtures/synthetic/disc-remux-hd');
      await f.server.sessions.create({ discDir: disc, playlistId: '00000', episodeSpec: '1-2,3-4' });
      const key = (await discKeyOfFolder(disc)).key;
      const titles = { '1': { title: { source: 'anilist', anilistId: 4242 }, episode: 1, name: null }, '3': { title: { source: 'anilist', anilistId: 4242 }, episode: 2, name: null } } as const;
      await new EpisodeInfoStore(f.dataDir).save(key, '00000', { chapterNames: {}, titles });
      const out = mkdtempSync(join(tmpdir(), 'preview-out-'));
      const path = (q: Record<string, string>): string => `/api/discs/${encodeURIComponent(key)}/playlists/00000/remux-preview?${new URLSearchParams(q).toString()}`;
      const q = { episodes: '1-2,3-4', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', out };

      // Nothing remembered and no base: no names yet.
      const none = await f.send(path({ ...q, base: '' }));
      expect(none.status).toBe(200);
      // The disc has no release label, so no episode has a second disc.
      const unpaired = [1, 2].map((episode) => ({ episode, candidates: [], chosen: null }));
      expect(jsonOf(none)).toEqual({ folder: null, folderExists: false, files: [], unfilled: [], rememberedBase: null, sources: unpaired });

      await releasesOf(f.app).remember('anilist:4242', 'Lantern.Road.S01');
      const remembered = await f.send(path({ ...q, base: '' }));
      expect(remembered.status).toBe(200);
      const body = jsonOf<{ folder: string; files: { episode: number; path: string; extra: string | null }[]; rememberedBase: string }>(remembered);
      expect(body.rememberedBase).toBe('Lantern.Road.S01');
      expect(body.folder).toBe(join(out, 'Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp'));
      expect(body.files.map((x) => x.path)).toEqual([
        join(body.folder, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
        join(body.folder, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
      ]);

      // A base given wins over the remembered one.
      const given = jsonOf<{ folder: string; rememberedBase: string }>(await f.send(path({ ...q, base: 'Lantern.Road.S02' })));
      expect(given.folder).toBe(join(out, 'Lantern.Road.S02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp'));
      expect(given.rememberedBase).toBe('Lantern.Road.S01');

      const badBase = await f.send(path({ ...q, base: 'Lantern/Road' }));
      expect(badBase.status).toBe(400);
      expect(jsonOf(badBase)).toMatchObject({ error: 'bad-release', field: 'base' });
      const badTail = await f.send(path({ ...q, base: 'Lantern.Road.S01', tail: '{res}.{group}' }));
      expect(badTail.status).toBe(400);
      expect(jsonOf(badTail)).toMatchObject({ error: 'bad-release', field: 'tail' });
      // No folder yet: only the remembered base, so the dialog can fill in the release; a relative folder is refused.
      const noOut = await f.send(path({ ...q, base: 'Lantern.Road.S02', out: '' }));
      expect(noOut.status).toBe(200);
      expect(jsonOf(noOut)).toEqual({ folder: null, folderExists: false, files: [], unfilled: [], rememberedBase: 'Lantern.Road.S01', sources: unpaired });
      const relative = await f.send(path({ ...q, base: 'Lantern.Road.S01', out: 'out' }));
      expect(relative.status).toBe(400);
      expect(jsonOf(relative)).toMatchObject({ error: 'bad-request', field: 'out' });

      // The same disc's extras playlist has no AniList title, and is offered the base remembered for the disc.
      await new EpisodeInfoStore(f.dataDir).save(key, '00001', { chapterNames: {}, titles: {}, extras: { '1': 'NCOP1' } });
      await rememberForDisc(releasesOf(f.app), key, info(titles), 'Lantern.Road.S01');
      const extrasPath = `/api/discs/${encodeURIComponent(key)}/playlists/00001/remux-preview?${new URLSearchParams({ ...q, episodes: '1-2', base: '', out: '' }).toString()}`;
      expect(jsonOf<{ rememberedBase: string | null }>(await f.send(extrasPath)).rememberedBase).toBe('Lantern.Road.S01');

      const badSpec = await f.send(path({ ...q, base: 'Lantern.Road.S01', episodes: '9-12' }));
      expect(badSpec.status).toBe(400);
      expect(jsonOf(badSpec)).toMatchObject({ error: 'bad-episodes' });
    } finally {
      await f.stop();
    }
  }, 60_000);

  it("lists where each episode's English tracks come from, and names the files Dual-Audio", async () => {
    const f = await startRouteFixture();
    try {
      const jp = fx('../fixtures/synthetic/disc-pair-jp');
      const us = fx('../fixtures/synthetic/disc-pair-us');
      const jpKey = (await f.server.sessions.create({ discDir: jp, playlistId: '00000', episodeSpec: '1-2,3-4' })).discKey;
      const usKey = (await f.server.sessions.create({ discDir: us, playlistId: '00000', episodeSpec: '1-2,3-4' })).discKey;
      const show = (episode: number) => ({ title: { source: 'anilist', anilistId: 990_125 }, episode, name: null }) as const;
      const infos = new EpisodeInfoStore(f.dataDir);
      for (const key of [jpKey, usKey]) await infos.save(key, '00000', { chapterNames: {}, titles: { '1': show(1), '3': show(2) }, groups: '1-2,3-4' });
      const label = (key: string, l: string) => f.send(`/api/discs/${encodeURIComponent(key)}/label`, { method: 'PUT', body: JSON.stringify({ label: l }) });
      await label(jpKey, 'JPBD');
      await label(usKey, 'USBD');
      const out = mkdtempSync(join(tmpdir(), 'preview-pair-'));
      const preview = async (extra: Record<string, string> = {}) =>
        jsonOf<{ files: { path: string }[]; sources: unknown }>(
          await f.send(
            `/api/discs/${encodeURIComponent(jpKey)}/playlists/00000/remux-preview?${new URLSearchParams({ episodes: '1-2,3-4', base: 'Lantern.Road.S01', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', out, ...extra }).toString()}`,
          ),
        );
      const body = await preview();
      const candidate = (episodeSpec: string) => ({ discKey: usKey, playlistId: '00000', label: 'USBD', discLabel: 'disc-pair-us', episodeSpec });
      expect(body.sources).toEqual([
        { episode: 1, candidates: [candidate('1-2')], chosen: 0 },
        { episode: 2, candidates: [candidate('3-4')], chosen: 0 },
      ]);
      expect(body.files.map((x) => x.path)[0]).toMatch(/Lantern\.Road\.S01\.1080p\.BluRay\.Remux\.Dual-Audio\.DD2\.0\.H\.264-grp\/Lantern\.Road\.S01E01\.1080p\.BluRay\.Remux\.Dual-Audio\.DD2\.0\.H\.264-grp\.mkv$/);
      // A profile that adds no second release's tracks: no sources, no Dual-Audio.
      const off = await preview({ second: '0' });
      expect(off.sources).toEqual([1, 2].map((episode) => ({ episode, candidates: [], chosen: null })));
      expect(off.files.map((x) => x.path)[0]).not.toContain('Dual-Audio');
    } finally {
      await f.stop();
    }
  }, 60_000);

  it("previews a job of some episodes only (only=) with their pairing alone, as the job's run names them", async () => {
    const f = await startRouteFixture();
    try {
      const jp = fx('../fixtures/synthetic/disc-pair-jp');
      const us = fx('../fixtures/synthetic/disc-pair-us');
      const jpKey = (await f.server.sessions.create({ discDir: jp, playlistId: '00000', episodeSpec: '1-2,3-4' })).discKey;
      const usKey = (await f.server.sessions.create({ discDir: us, playlistId: '00000', episodeSpec: '1-2,3-4' })).discKey;
      const show = (episode: number) => ({ title: { source: 'anilist', anilistId: 990_126 }, episode, name: null }) as const;
      const infos = new EpisodeInfoStore(f.dataDir);
      await infos.save(jpKey, '00000', { chapterNames: {}, titles: { '1': show(1), '3': show(2) }, groups: '1-2,3-4' });
      // The US disc holds episode 2 only.
      await infos.save(usKey, '00000', { chapterNames: {}, titles: { '3': show(2) }, groups: '1-2,3-4' });
      const label = (key: string, l: string) => f.send(`/api/discs/${encodeURIComponent(key)}/label`, { method: 'PUT', body: JSON.stringify({ label: l }) });
      await label(jpKey, 'JPBD');
      await label(usKey, 'USBD');
      const out = mkdtempSync(join(tmpdir(), 'preview-only-'));
      const preview = async (extra: Record<string, string>) =>
        f.send(
          `/api/discs/${encodeURIComponent(jpKey)}/playlists/00000/remux-preview?${new URLSearchParams({ episodes: '1-2,3-4', base: 'Lantern.Road.S01', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', out, ...extra }).toString()}`,
        );
      const one = jsonOf<{ files: { episode: number; path: string }[]; sources: { episode: number; candidates: unknown[] }[] }>(await preview({ only: '1' }));
      expect(one.sources.map((x) => [x.episode, x.candidates.length])).toEqual([[1, 0]]);
      expect(one.files.map((x) => x.episode)).toEqual([1]);
      expect(one.files[0]!.path).not.toContain('Dual-Audio');
      const two = jsonOf<{ files: { episode: number; path: string }[]; sources: { episode: number; candidates: unknown[] }[] }>(await preview({ only: '2' }));
      expect(two.sources.map((x) => [x.episode, x.candidates.length])).toEqual([[2, 1]]);
      expect(two.files.map((x) => x.episode)).toEqual([2]);
      expect(two.files[0]!.path).toContain('Dual-Audio');
      const bad = await preview({ only: '3' });
      expect(bad.status).toBe(400);
      expect(jsonOf<{ error: string }>(bad).error).toBe('bad-episodes');
    } finally {
      await f.stop();
    }
  }, 60_000);

  it("lists the first disc's PG streams and the paired disc's streams with each episode of a session", async () => {
    const f = await startRouteFixture();
    try {
      const jp = fx('../fixtures/synthetic/disc-pair-jp');
      const us = fx('../fixtures/synthetic/disc-pair-us');
      const jpSession = await f.server.sessions.create({ discDir: jp, playlistId: '00000', episodeSpec: '1-2,3-4' });
      const usKey = (await f.server.sessions.create({ discDir: us, playlistId: '00000', episodeSpec: '1-2,3-4' })).discKey;
      const jpKey = jpSession.discKey;
      const show = (episode: number) => ({ title: { source: 'anilist', anilistId: 990_125 }, episode, name: null }) as const;
      const infos = new EpisodeInfoStore(f.dataDir);
      for (const key of [jpKey, usKey]) await infos.save(key, '00000', { chapterNames: {}, titles: { '1': show(1), '3': show(2) }, groups: '1-2,3-4' });
      const label = (key: string, l: string) => f.send(`/api/discs/${encodeURIComponent(key)}/label`, { method: 'PUT', body: JSON.stringify({ label: l }) });
      type Answer = { releaseLabel: string | null; episodes: { index: number; pgs: { pid: number; language: string }[]; second: null | { label: string; discLabel: string; audio: { language: string; nth: number; codingType: number; channels: number }[]; pgs: { language: string; nth: number }[] } }[] };
      const episodes = async () => jsonOf<Answer>(await f.send(`/api/sessions/${jpSession.id}/episodes`));

      // No labels: the PG streams are listed, and no episode has a second disc.
      const bare = await episodes();
      expect(bare.episodes.map((e) => e.pgs.map((g) => g.language))).toEqual([['jpn'], ['jpn']]);
      expect(bare.episodes.every((e) => e.second === null)).toBe(true);
      expect(bare.releaseLabel).toBeNull();

      await label(jpKey, 'JPBD');
      await label(usKey, 'USBD');
      const paired = await episodes();
      expect(paired.releaseLabel).toBe('JPBD');
      for (const e of paired.episodes) {
        expect(e.second).toEqual({
          label: 'USBD',
          discLabel: 'disc-pair-us',
          audio: [
            { language: 'eng', nth: 1, codingType: 0x81, channels: 2 },
            { language: 'jpn', nth: 1, codingType: 0x81, channels: 2 },
          ],
          pgs: [
            { language: 'eng', nth: 1 },
            { language: 'eng', nth: 2 },
          ],
        });
      }

      // The paired disc is gone from this computer: its episodes are listed without a second disc, and the page still loads.
      await infos.save(`f.${'9'.repeat(32)}`, '00000', { chapterNames: {}, titles: { '1': show(1), '3': show(2) }, groups: '1-2,3-4' });
      await label(`f.${'9'.repeat(32)}`, 'GONE').catch(() => undefined);
      const stillLoads = await f.send(`/api/sessions/${jpSession.id}/episodes`);
      expect(stillLoads.status).toBe(200);
    } finally {
      await f.stop();
    }
  }, 60_000);

  it("answers the run's refusals: a stream it does not copy, and an episode that does not start on a key frame", async () => {
    const f = await startRouteFixture();
    try {
      const out = mkdtempSync(join(tmpdir(), 'preview-out-'));
      const preview = (key: string, episodes: string) =>
        f.send(`/api/discs/${encodeURIComponent(key)}/playlists/00000/remux-preview?${new URLSearchParams({ episodes, base: 'Lantern.Road.S01', tail: '{res}.{audio}.{video}', out }).toString()}`);

      const mpeg2 = await f.server.sessions.create({ discDir: fx('../fixtures/synthetic/disc-mpeg2'), playlistId: '00000', episodeSpec: '1-' });
      const unsupported = await preview(mpeg2.discKey, '1-');
      expect(unsupported.status).toBe(400);
      expect(jsonOf(unsupported)).toEqual({ error: 'remux-unsupported', message: "Remux doesn't support MPEG-2 video yet." });

      // disc-remux-hd with chapter 3 (the start of clip 00002, an IDR) moved one frame later, onto a picture that is not a key frame.
      const disc = join(mkdtempSync(join(tmpdir(), 'preview-cut-')), 'disc');
      cpSync(fx('../fixtures/synthetic/disc-remux-hd'), disc, { recursive: true, dereference: true });
      const chapter = (await loadPlaylist(disc, '00000')).chapters[2]!;
      const mpls = join(disc, 'BDMV/PLAYLIST/00000.mpls');
      const bytes = readFileSync(mpls);
      // A mark: reserved, mark_type 1 (entry mark), play_item_ref, mark_time_stamp.
      const mark = Buffer.alloc(7);
      mark.writeUInt8(1, 0);
      mark.writeUInt16BE(chapter.itemIndex, 1);
      mark.writeUInt32BE(chapter.time45, 3);
      const at = bytes.indexOf(mark);
      expect(at).toBeGreaterThan(0);
      bytes.writeUInt32BE(chapter.time45 + 45000 / 24, at + 3);
      writeFileSync(mpls, bytes);
      const cut = await f.server.sessions.create({ discDir: disc, playlistId: '00000', episodeSpec: '1-2,3-4' });
      const own = { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 } as const;
      await new EpisodeInfoStore(f.dataDir).save(cut.discKey, '00000', { chapterNames: {}, titles: { '1': { title: own, episode: 1, name: null }, '3': { title: own, episode: 2, name: null } } });
      const refused = await preview(cut.discKey, '1-2,3-4');
      expect(refused.status).toBe(400);
      expect(jsonOf(refused)).toEqual({ error: 'remux-cut', message: "Chapter 3 at 0:00:02.042 does not start on a key frame, so it can't be cut without re-encoding." });
    } finally {
      await f.stop();
    }
  }, 60_000);
});

describe('the remux preview for the NAS', () => {
  it("names against the NAS's remux folder, marks the files it has, and says when it can't take a remux", async () => {
    const nas = await startNasTestServer({ discs: false, remuxes: true });
    const f = await startRouteFixture();
    try {
      const disc = fx('../fixtures/synthetic/disc-remux-hd');
      await f.server.sessions.create({ discDir: disc, playlistId: '00000', episodeSpec: '1-2,3-4' });
      const key = (await discKeyOfFolder(disc)).key;
      const titles = { '1': { title: { source: 'anilist', anilistId: 4242 }, episode: 1, name: null }, '3': { title: { source: 'anilist', anilistId: 4242 }, episode: 2, name: null } } as const;
      await new EpisodeInfoStore(f.dataDir).save(key, '00000', { chapterNames: {}, titles });
      const path = `/api/discs/${encodeURIComponent(key)}/playlists/00000/remux-preview?${new URLSearchParams({ episodes: '1-2,3-4', base: 'Lantern.Road.S01', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', out: '', destination: 'nas' }).toString()}`;

      // not paired
      const unpaired = await f.send(path);
      expect(unpaired.status).toBe(409);
      expect(jsonOf(unpaired)).toMatchObject({ error: 'nas-remux-off', message: expect.stringContaining('not paired') });

      await pairWithNas(f.dataDir, { code: await nas.ownerCode(), base: nas.base }, 'Seikou encoder on test');
      f.app.nas.client = await NasClient.load(f.dataDir);
      const folder = 'Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp';
      const e01 = 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv';
      mkdirSync(join(nas.remuxDir!, folder));
      writeFileSync(join(nas.remuxDir!, folder, e01), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      const answer = await f.send(path);
      expect(answer.status).toBe(200);
      const body = jsonOf<{ folder: string; folderExists: boolean; files: { path: string; exists: boolean }[] }>(answer);
      expect(body.folder).toBe(folder);
      expect(body.folderExists).toBe(true);
      expect(body.files.map((x) => [x.path, x.exists])).toEqual([
        [`${folder}/${e01}`, true],
        [`${folder}/Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv`, false],
      ]);
    } finally {
      await f.stop();
      await nas.close();
    }
    // a NAS without a remux folder
    const bare = await startNasTestServer({ discs: false });
    const g = await startRouteFixture();
    try {
      const disc = fx('../fixtures/synthetic/disc-remux-hd');
      await g.server.sessions.create({ discDir: disc, playlistId: '00000', episodeSpec: '1-2,3-4' });
      const key = (await discKeyOfFolder(disc)).key;
      await pairWithNas(g.dataDir, { code: await bare.ownerCode(), base: bare.base }, 'Seikou encoder on test');
      g.app.nas.client = await NasClient.load(g.dataDir);
      const off = await g.send(`/api/discs/${encodeURIComponent(key)}/playlists/00000/remux-preview?${new URLSearchParams({ episodes: '1-2,3-4', base: 'Lantern.Road.S01', tail: '{res}', out: '', destination: 'nas' }).toString()}`);
      expect(off.status).toBe(409);
      expect(jsonOf(off)).toMatchObject({ error: 'nas-remux-off', message: expect.stringContaining('REMUX_MOUNT') });
    } finally {
      await g.stop();
      await bare.close();
    }
  }, 60_000);
});
