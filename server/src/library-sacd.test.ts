// SPDX-License-Identifier: LGPL-3.0-or-later
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discKeyOf, sacdContentHash } from '@seikou/nas/disc-key';
import type { DiscEntry, DiscManifest } from '@seikou/nas/nas-api';
import { SACD_TABLES_PATH, packedRead } from '@seikou/sacd/tables-pack';
import { ArtCache } from '@seikou/titles/art';
import type { MusicRelease, MusicSource } from '@seikou/titles/music-sources';
import { OwnerStore } from '@seikou/titles/owner-store';
import type { Entry, MetadataSource } from '@seikou/titles/sources';
import { hideUnannounced } from './hidden-formats';
import { createServer, json, type Handler } from './http';
import { Library, SETTLE_MS } from './library';
import type { Auth } from './auth';
import { discRoutes, type LevelRouteService } from './routes/discs';
import { libraryRoute } from './routes/library';
import { TitleService } from './titles/service';

// Every name here is made up; the fixture's album is `Starfall Wanderer`, its tracks `Lantern Road I` to `III`.
const IMAGE = join(import.meta.dirname, '../../fixtures/synthetic/disc-sacd/disc-sacd.iso');
const ALBUM_TEXT = ['Starfall Wanderer', 'Lantern Road'];
const CATALOGUE = 'LRSA-0001';
const SECTOR = 2048;
let tmp: string;
let imageReads: string[];
const options = (): ConstructorParameters<typeof Library>[2] => ({ scanPauseMs: 0, now: () => Date.now() + SETTLE_MS + 1, onImageRead: (abs) => imageReads.push(abs) });

/** The fixture image with a catalogue number written into its master table and the table's two copies. */
function withCatalogue(text: string): Buffer {
  const bytes = readFileSync(IMAGE);
  const field = Buffer.from(text.padEnd(16, ' '), 'latin1');
  for (const sector of [510, 520, 530]) field.copy(bytes, sector * SECTOR + 24);
  return bytes;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'library-sacd-'));
  imageReads = [];
  mkdirSync(join(tmp, 'root/Classics/Ember Hollow - Quiet Tides (2019)'), { recursive: true });
  copyFileSync(IMAGE, join(tmp, 'root/Classics/Ember Hollow - Quiet Tides (2019)/Quiet Tides.iso'));
  mkdirSync(join(tmp, 'root/Music/Harbor Bells'), { recursive: true });
  writeFileSync(join(tmp, 'root/Music/Harbor Bells/Harbor Bells.iso'), withCatalogue(CATALOGUE));
  // an image that is no disc at all, and a Blu-ray folder
  mkdirSync(join(tmp, 'root/Other'), { recursive: true });
  writeFileSync(join(tmp, 'root/Other/Blank.iso'), new Uint8Array(SECTOR * 600));
  mkdirSync(join(tmp, 'root/Disc 1/BDMV'), { recursive: true });
  writeFileSync(join(tmp, 'root/Disc 1/BDMV/index.bdmv'), 'x');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

const roots = () => [{ name: 'mediaA', dir: join(tmp, 'root') }];
const scanned = async (): Promise<Library> => {
  const lib = new Library(roots(), join(tmp, 'library.json'), options());
  await lib.scan();
  return lib;
};
const FOLDERS = ['mediaA', 'mediaA/Classics', 'mediaA/Classics/Ember Hollow - Quiet Tides (2019)', 'mediaA/Music', 'mediaA/Music/Harbor Bells', 'mediaA/Other'];
const all = (lib: Library): DiscEntry[] => FOLDERS.flatMap((path) => lib.list(path)?.discs ?? []);
const named = (lib: Library, name: string): DiscEntry => all(lib).find((d) => d.name === name)!;
const size = (): number => statSync(IMAGE).size;

describe('Super Audio CD images in the library', () => {
  it('lists an SACD image as an ISO disc of format sacd, and passes over an image that is no disc', async () => {
    const lib = await scanned();
    expect(named(lib, 'Quiet Tides.iso')).toMatchObject({ kind: 'iso', format: 'sacd', path: 'mediaA/Classics/Ember Hollow - Quiet Tides (2019)/Quiet Tides.iso', sizeBytes: size() });
    expect(named(lib, 'Harbor Bells.iso')).toMatchObject({ kind: 'iso', format: 'sacd' });
    expect(all(lib).map((d) => d.name).sort()).toEqual(['Disc 1', 'Harbor Bells.iso', 'Quiet Tides.iso']);
  });

  it('remembers an image that is no disc by its path, size and time, and does not open it again until it changes', async () => {
    const lib = await scanned();
    const blank = join(tmp, 'root/Other/Blank.iso');
    expect(imageReads.filter((abs) => abs === blank)).toHaveLength(1);
    imageReads = [];
    await lib.scan();
    expect(imageReads).toEqual([]);
    writeFileSync(blank, new Uint8Array(SECTOR * 601));
    await lib.scan();
    expect(imageReads).toEqual([blank]);
  });

  it('keeps the disc and its evidence on the next scan and after a restart, without reading it again', async () => {
    const lib = await scanned();
    const first = named(lib, 'Quiet Tides.iso');
    imageReads = [];
    await lib.scan();
    expect(named(lib, 'Quiet Tides.iso')).toEqual(first);
    expect(imageReads).toEqual([]);
    const restarted = new Library(roots(), join(tmp, 'library.json'), options());
    expect(named(restarted, 'Quiet Tides.iso')).toEqual(first);
    expect(restarted.evidence().find((e) => e.discId === first.id)?.format).toBe('sacd');
  });

  it('reads the folder, the master table\'s catalogue number and the album\'s length as its evidence, and never the disc\'s text', async () => {
    const lib = await scanned();
    const disc = named(lib, 'Quiet Tides.iso');
    const evidence = lib.evidence().find((e) => e.discId === disc.id)!;
    expect(evidence).toMatchObject({
      format: 'sacd',
      path: disc.path,
      segments: ['Classics', 'Ember Hollow - Quiet Tides (2019)', 'Quiet Tides.iso'],
      catalogueNumbers: [],
      discTitles: [],
      dynamicRange: null,
      languages: { audio: [], subtitles: [] },
      playlists: [{ id: 'A01', chapters: 3 }],
    });
    expect(evidence.playlists[0]!.durationS).toBeCloseTo(245 / 75, 2);
    expect(evidence.fingerprint).toBe(sacdContentHash([{ path: 'QUIET TIDES.ISO', size: size() }]));
    for (const text of ALBUM_TEXT) expect(JSON.stringify(evidence)).not.toContain(text);
    const catalogued = lib.evidence().find((e) => e.discId === named(lib, 'Harbor Bells.iso').id)!;
    expect(catalogued.catalogueNumbers).toEqual([CATALOGUE]);
  });

  it('merges the master table\'s catalogue number with the folder\'s, once each', async () => {
    rmSync(join(tmp, 'root/Music/Harbor Bells'), { recursive: true });
    mkdirSync(join(tmp, 'root/Music/Harbor Bells [LRSA-0001] [LRSA-0002]'), { recursive: true });
    writeFileSync(join(tmp, 'root/Music/Harbor Bells [LRSA-0001] [LRSA-0002]/Harbor Bells.iso'), withCatalogue('LRSA 0001'));
    const lib = await scanned();
    const disc = lib.list('mediaA/Music/Harbor Bells [LRSA-0001] [LRSA-0002]')!.discs[0]!;
    expect(lib.evidence().find((e) => e.discId === disc.id)!.catalogueNumbers).toEqual(['LRSA-0001', 'LRSA-0002']);
  });

  it('lists an image with no UDF structures, zeros but for its tables', async () => {
    const image = readFileSync(IMAGE);
    const bare = new Uint8Array(image.length);
    // the master table, its text and copies, and the two area tables (the fixture's README gives their sectors)
    for (const [from, to] of [[510, 540], [544, 552], [1778, 1788]]) bare.set(image.subarray(from! * SECTOR, to! * SECTOR), from! * SECTOR);
    mkdirSync(join(tmp, 'root/Other/Bare'), { recursive: true });
    writeFileSync(join(tmp, 'root/Other/Bare/Bare.iso'), bare);
    const lib = await scanned();
    const disc = lib.list('mediaA/Other/Bare')!.discs[0]!;
    expect(disc).toMatchObject({ kind: 'iso', format: 'sacd' });
    expect(lib.evidence().find((e) => e.discId === disc.id)!.playlists).toMatchObject([{ id: 'A01', chapters: 3 }]);
  });

  it('logs an image whose tables do not open once, not on every scan', async () => {
    const damaged = readFileSync(IMAGE);
    // no area in the master table or its copies
    for (const sector of [510, 520, 530]) damaged.fill(0, sector * SECTOR + 64, sector * SECTOR + 88);
    mkdirSync(join(tmp, 'root/Other/Damaged'), { recursive: true });
    writeFileSync(join(tmp, 'root/Other/Damaged/Damaged.iso'), damaged);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const lib = await scanned();
      const about = (): number => logged.mock.calls.filter((c) => String(c[0]).includes('Damaged.iso')).length;
      expect(lib.list('mediaA/Other/Damaged')!.discs[0]).toMatchObject({ format: 'sacd' });
      expect(about()).toBe(1);
      await lib.scan();
      await lib.scan();
      expect(about()).toBe(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('an SACD image\'s lookups', () => {
  const recording = (calls: string[]): MetadataSource => ({
    async search(query: string): Promise<Entry[]> {
      calls.push(`search:${query}`);
      return [];
    },
    async entry(id: string): Promise<Entry | null> {
      calls.push(`entry:${id}`);
      return null;
    },
  });
  const recordingMusic = (calls: string[]): MusicSource => ({
    async byCatalogue(catalogueNumber: string): Promise<MusicRelease | null> {
      calls.push(`catalogue:${catalogueNumber}`);
      return null;
    },
  });

  it('send neither the album\'s title nor its tracks\' titles to any source, and look the catalogue number up', async () => {
    const lib = await scanned();
    const calls: string[] = [];
    const data = join(tmp, 'data');
    mkdirSync(data);
    const service = new TitleService({
      tmdbSeasons: () => null,
      musicbrainz: recordingMusic(calls),
      discogs: recordingMusic(calls),
      folderCover: async () => null,
      locateRelease: () => null,
      library: { evidence: () => lib.evidence() },
      owner: new OwnerStore(data),
      dataDir: data,
      anilist: recording(calls),
      tmdb: recording(calls),
      discdb: {
        lookup: (key: string) => {
          calls.push(`discdb:${key}`);
          return null;
        },
      },
      art: new ArtCache(join(data, 'art'), vi.fn()),
      downloadRoots: new Set(),
      now: () => 1_000,
      setTimer: () => () => {},
    });
    await service.runNow();
    expect(calls).toContain(`catalogue:${CATALOGUE}`);
    for (const text of ALBUM_TEXT) expect(calls.filter((c) => c.includes(text))).toEqual([]);
    // both images are on the Music shelf
    const music = service.catalogue().titles.filter((t) => t.kind === 'music').map((t) => [t.music!.title, t.music!.artist.name]).sort();
    expect(music).toEqual([['Harbor Bells', 'Various artists'], ['Quiet Tides', 'Ember Hollow']]);
    service.close();
  });

  it('keeps a two-disc set in Disc folders as one release, its discs in order under their file names', async () => {
    const set = 'root/Classics/Ember Hollow - Night Songs';
    for (const [n, name] of [[1, 'Night Songs A'], [2, 'Night Songs B']] as const) {
      mkdirSync(join(tmp, `${set}/Disc ${n}`), { recursive: true });
      writeFileSync(join(tmp, `${set}/Disc ${n}/${name}.iso`), withCatalogue(`LRSA-000${n + 1}`));
    }
    const lib = await scanned();
    const data = join(tmp, 'data');
    mkdirSync(data);
    const service = new TitleService({
      tmdbSeasons: () => null, musicbrainz: null, discogs: null, folderCover: async () => null, locateRelease: () => null,
      library: { evidence: () => lib.evidence() }, owner: new OwnerStore(data), dataDir: data, anilist: recording([]), tmdb: null,
      discdb: { lookup: () => null }, art: new ArtCache(join(data, 'art'), vi.fn()), downloadRoots: new Set(), now: () => 1_000, setTimer: () => () => {},
    });
    await service.runNow();
    const release = service.catalogue().titles.filter((t) => t.kind === 'music' && t.music!.title === 'Night Songs');
    expect(release).toHaveLength(1);
    expect(release[0]!.music!.artist.name).toBe('Ember Hollow');
    const slots = service.titleDetail(release[0]!.id, {})!.seasons.flatMap((s) => s.discs);
    expect(slots.map((s) => [s.number, s.label, s.copies[0]!.folder])).toEqual([
      [null, 'Night Songs A.iso', 'Classics/Ember Hollow - Night Songs/Disc 1/Night Songs A.iso'],
      [null, 'Night Songs B.iso', 'Classics/Ember Hollow - Night Songs/Disc 2/Night Songs B.iso'],
    ]);
    service.close();
  });
});

describe('an SACD image over the disc routes', () => {
  const CAN = 'formats=hddvd,vcd,svcd,sacd';
  let server: http.Server;
  let base = '';
  let lib: Library;
  let id = '';
  beforeEach(async () => {
    lib = await scanned();
    id = named(lib, 'Quiet Tides.iso').id;
    // an SACD image never reaches the level service, so an empty one stands in
    server = createServer([hideUnannounced(lib, [libraryRoute(lib), discRoutes(lib, { service: {} as LevelRouteService, auth: {} as Auth })])]);
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });
  const manifestOf = async (disc = id): Promise<DiscManifest> => (await (await fetch(`${base}/discs/${disc}/manifest?${CAN}`)).json()) as DiscManifest;

  it('sends the tables pack inline and the image by size, under its own name at the root', async () => {
    const manifest = await manifestOf();
    expect(manifest.name).toBe('Quiet Tides.iso');
    expect(manifest.files.map((f) => f.path)).toEqual(['QUIET TIDES.ISO', SACD_TABLES_PATH]);
    expect(manifest.files[0]!.size).toBe(size());
    expect(Object.keys(manifest.inline)).toEqual([SACD_TABLES_PATH]);
    const pack = Buffer.from(manifest.inline[SACD_TABLES_PATH]!, 'base64');
    expect(manifest.files[1]!.size).toBe(pack.length);
    // the pack answers the master table's reads by itself
    const image = readFileSync(IMAGE);
    const fallback = vi.fn(async () => new Uint8Array(0));
    expect(Buffer.from(await packedRead(pack, fallback)(510 * SECTOR, SECTOR))).toEqual(image.subarray(510 * SECTOR, 511 * SECTOR));
    expect(fallback).not.toHaveBeenCalled();
    // and the disc's key is the one a picked copy of the image gets
    expect(discKeyOf(id, manifest.files)).toBe(`f.${lib.evidence().find((e) => e.discId === id)!.fingerprint}`);
    expect(discKeyOf('local', [{ path: 'quiet tides.iso', size: size() }])).toBe(discKeyOf(id, manifest.files));
  });

  it('serves ranges of the image and nothing else', async () => {
    const image = readFileSync(IMAGE);
    const res = await fetch(`${base}/discs/${id}/files/${encodeURIComponent('QUIET TIDES.ISO')}`, { headers: { Range: `bytes=${510 * SECTOR}-${510 * SECTOR + 7}` } });
    expect(res.status).toBe(206);
    expect(Buffer.from(await res.arrayBuffer()).toString('latin1')).toBe('SACDMTOC');
    const lower = await fetch(`${base}/discs/${id}/files/${encodeURIComponent('quiet tides.iso')}`, { headers: { Range: 'bytes=0-3' } });
    expect(Buffer.from(await lower.arrayBuffer())).toEqual(image.subarray(0, 4));
    for (const path of [encodeURIComponent(SACD_TABLES_PATH), 'BDMV/INDEX.BDMV', 'README.MD', '..%2FQuiet%20Tides.iso', '%00']) {
      const refused = await fetch(`${base}/discs/${id}/files/${path}`);
      expect(refused.status, path).toBe(404);
      await refused.arrayBuffer();
    }
  });

  it('offers it at Original only, to every client that opens it', async () => {
    const levels = (await (await fetch(`${base}/discs/${id}/levels?${CAN}`)).json()) as { levels: unknown[] };
    expect(levels.levels).toEqual([{ level: 'original', label: 'Original', budgetMbps: 0, available: true }]);
    const other = await fetch(`${base}/discs/${id}/manifest?level=h264-1080&${CAN}`);
    expect(other.status).toBe(404);
    await other.arrayBuffer();
  });

  it('answers disc-changed when the image can no longer be read', async () => {
    if (process.getuid?.() === 0) return; // root reads a file whatever its mode
    const abs = join(tmp, 'root/Classics/Ember Hollow - Quiet Tides (2019)/Quiet Tides.iso');
    chmodSync(abs, 0o000);
    try {
      const res = await fetch(`${base}/discs/${id}/manifest?${CAN}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'disc-changed' });
    } finally {
      chmodSync(abs, 0o644);
    }
  });

  it("probes the read speed on the first area's sound, not the lead-in before it", async () => {
    const image = readFileSync(IMAGE);
    const res = await fetch(`${base}/discs/${id}/probe`);
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    // the fixture's stereo sound starts at sector 552
    expect(body.length).toBe(Math.min(4_194_304, image.length - 552 * SECTOR));
    expect(body.subarray(0, 64)).toEqual(image.subarray(552 * SECTOR, 552 * SECTOR + 64));
  });

  it('answers disc-changed to a probe when the image is gone or can no longer be read', async () => {
    const abs = join(tmp, 'root/Classics/Ember Hollow - Quiet Tides (2019)/Quiet Tides.iso');
    if (process.getuid?.() !== 0) {
      chmodSync(abs, 0o000);
      try {
        const res = await fetch(`${base}/discs/${id}/probe`);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'disc-changed' });
      } finally {
        chmodSync(abs, 0o644);
      }
    }
    rmSync(abs);
    const gone = await fetch(`${base}/discs/${id}/probe`);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: 'disc-changed' });
  });

  it('answers disc-changed once the image is rewritten', async () => {
    writeFileSync(join(tmp, 'root/Classics/Ember Hollow - Quiet Tides (2019)/Quiet Tides.iso'), new Uint8Array(SECTOR));
    for (const path of ['manifest', `files/${encodeURIComponent('QUIET TIDES.ISO')}`]) {
      const res = await fetch(`${base}/discs/${id}/${path}?${CAN}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'disc-changed' });
    }
  });

  it('keeps it from a client that does not say it opens Super Audio CDs, in every answer', async () => {
    type Listing = { discs: DiscEntry[] };
    const list = async (path: string, query: string): Promise<string[]> => ((await (await fetch(`${base}/library?path=${encodeURIComponent(path)}${query}`)).json()) as Listing).discs.map((d) => d.name);
    const folder = 'mediaA/Classics/Ember Hollow - Quiet Tides (2019)';
    expect(await list(folder, '')).toEqual([]);
    expect(await list(folder, '&formats=hddvd,vcd,svcd')).toEqual([]);
    expect(await list(folder, `&${CAN}`)).toEqual(['Quiet Tides.iso']);
    for (const [formats, status] of [['hddvd,vcd,svcd', 404], ['sacd', 200]] as const) {
      for (const path of ['manifest', 'levels']) {
        const res = await fetch(`${base}/discs/${id}/${path}?formats=${formats}`);
        expect(res.status, `${path} ${formats}`).toBe(status);
        await res.arrayBuffer();
      }
    }
    const key = discKeyOf(id, (await manifestOf()).files);
    expect((await fetch(`${base}/discs/resolve/${key}?formats=hddvd,vcd,svcd`)).status).toBe(404);
    expect((await fetch(`${base}/discs/resolve/${key}?${CAN}`)).status).toBe(200);
  });

  it('is left out of titles, the Music shelf, search and places for such a client, and kept for one that opens it', async () => {
    const bd = named(lib, 'Disc 1').id;
    const answer = {
      titles: [{ id: 'm', kind: 'music', copies: [{ discId: id }] }, { id: 't', kind: 'film', copies: [{ discId: bd }] }],
      results: [{ discId: id, name: 'Quiet Tides' }, { discId: bd, name: 'Disc 1' }],
      continue: [{ discId: id, discKey: 'f.0' }, { discId: bd, discKey: 'f.1' }],
    };
    const handler: Handler = hideUnannounced(lib, [async (_req, url) => (url.pathname === '/api/answer' ? json(200, answer) : null)]);
    const ask = async (query: string): Promise<unknown> => JSON.parse((await handler({ method: 'GET', headers: {} } as http.IncomingMessage, new URL(`http://nas/api/answer${query}`)))!.body as string);
    expect(await ask('?formats=hddvd,vcd,svcd')).toEqual({
      titles: [{ id: 't', kind: 'film', copies: [{ discId: bd }] }],
      results: [{ discId: bd, name: 'Disc 1' }],
      continue: [{ discId: bd, discKey: 'f.1' }],
    });
    expect(await ask(`?${CAN}`)).toEqual(answer);
  });
});
