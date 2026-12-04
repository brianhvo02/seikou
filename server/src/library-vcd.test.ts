// SPDX-License-Identifier: LGPL-3.0-or-later
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discKeyOf, vcdContentHash } from '@seikou/nas/disc-key';
import type { DiscEntry, DiscManifest } from '@seikou/nas/nas-api';
import { openVcd } from '@seikou/vcd/open-vcd';
import { VCD_TABLE_PATH, parseVcdTable } from '@seikou/vcd/table';
import { memorySource } from '../../tests/helpers/vcd-builders';
import { hideUnannounced } from './hidden-formats';
import { createServer } from './http';
import { Library, SETTLE_MS } from './library';
import type { Auth } from './auth';
import { discRoutes, type LevelRouteService } from './routes/discs';
import { libraryRoute } from './routes/library';

const SYNTHETIC = join(import.meta.dirname, '../../fixtures/synthetic');
const VCD = join(SYNTHETIC, 'disc-vcd');
const SVCD = join(SYNTHETIC, 'disc-svcd');
let tmp: string;
let cueReads: string[];
const options = (): ConstructorParameters<typeof Library>[2] => ({ scanPauseMs: 0, now: () => Date.now() + SETTLE_MS + 1, onCueRead: (abs) => cueReads.push(abs) });

const bins = (dir: string): { name: string; size: number }[] => readdirSync(dir).filter((n) => n.endsWith('.bin')).map((name) => ({ name, size: statSync(join(dir, name)).size }));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'library-vcd-'));
  cueReads = [];
  cpSync(VCD, join(tmp, 'root/films/Starfall Wanderer'), { recursive: true });
  cpSync(SVCD, join(tmp, 'root/films/Lantern Road'), { recursive: true });
  mkdirSync(join(tmp, 'root/Disc 1/BDMV'), { recursive: true });
  writeFileSync(join(tmp, 'root/Disc 1/BDMV/index.bdmv'), 'x');
  // a music rip's cue sheet, and an image of a disc that is no Video CD
  mkdirSync(join(tmp, 'root/music/Ember Songs'), { recursive: true });
  writeFileSync(join(tmp, 'root/music/Ember Songs/Ember Songs.cue'), 'FILE "Ember Songs.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 03:10:00\n');
  writeFileSync(join(tmp, 'root/music/Ember Songs/Ember Songs.wav'), new Uint8Array(4096));
  mkdirSync(join(tmp, 'root/games/Harbor Lights'), { recursive: true });
  writeFileSync(join(tmp, 'root/games/Harbor Lights/Harbor Lights.cue'), 'FILE "Harbor Lights.bin" BINARY\n  TRACK 01 MODE2/2352\n    INDEX 01 00:00:00\n');
  writeFileSync(join(tmp, 'root/games/Harbor Lights/Harbor Lights.bin'), new Uint8Array(2352 * 40));
  writeFileSync(join(tmp, 'root/games/broken.cue'), new Uint8Array([0xff, 0xfe, 0, 1, 2, 3]));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

const roots = () => [{ name: 'mediaA', dir: join(tmp, 'root') }];
const scanned = async (): Promise<Library> => {
  const lib = new Library(roots(), join(tmp, 'library.json'), options());
  await lib.scan();
  return lib;
};
const all = (lib: Library): DiscEntry[] => ['mediaA', 'mediaA/films', 'mediaA/films/Starfall Wanderer', 'mediaA/films/Lantern Road', 'mediaA/music', 'mediaA/music/Ember Songs', 'mediaA/games', 'mediaA/games/Harbor Lights'].flatMap((path) => lib.list(path)?.discs ?? []);
const named = (lib: Library, name: string): DiscEntry => all(lib).find((d) => d.name === name)!;

describe('Video CDs in the library', () => {
  it('lists a cue sheet\'s image as one disc of its format, named after its folder, with the size of its track files', async () => {
    const lib = await scanned();
    expect(named(lib, 'Starfall Wanderer')).toMatchObject({ kind: 'cue', format: 'vcd', path: 'mediaA/films/Starfall Wanderer', sizeBytes: bins(VCD).reduce((sum, b) => sum + b.size, 0) });
    expect(named(lib, 'Lantern Road')).toMatchObject({ kind: 'cue', format: 'svcd', path: 'mediaA/films/Lantern Road' });
    expect(all(lib).map((d) => d.name).sort()).toEqual(['Disc 1', 'Lantern Road', 'Starfall Wanderer']);
  });

  it('gives the disc the same id on the next scan and after a restart, without reading it again', async () => {
    const lib = await scanned();
    const first = named(lib, 'Starfall Wanderer');
    const reads = cueReads.length;
    await lib.scan();
    expect(named(lib, 'Starfall Wanderer')).toEqual(first);
    expect(cueReads.length).toBe(reads);
    const restarted = new Library(roots(), join(tmp, 'library.json'), options());
    expect(named(restarted, 'Starfall Wanderer')).toEqual(first);
    expect(restarted.evidence().find((e) => e.discId === first.id)?.format).toBe('vcd');
  });

  it('passes over a music cue sheet, an image of another kind of disc and a damaged cue sheet, and does not read them on the next scan', async () => {
    const lib = await scanned();
    expect(cueReads.filter((abs) => /Ember Songs|Harbor Lights|broken/.test(abs))).toHaveLength(3);
    cueReads = [];
    await lib.scan();
    expect(cueReads).toEqual([]);
    expect(all(lib).map((d) => d.name).sort()).toEqual(['Disc 1', 'Lantern Road', 'Starfall Wanderer']);
  });

  it('names two images in one folder after their cue sheets', async () => {
    for (const name of readdirSync(SVCD)) cpSync(join(SVCD, name), join(tmp, 'root/films/Starfall Wanderer', name));
    const lib = await scanned();
    expect(lib.list('mediaA/films/Starfall Wanderer')!.discs.map((d) => [d.name, d.format, d.path]).sort()).toEqual([
      ['Lantern Road', 'svcd', 'mediaA/films/Starfall Wanderer/Lantern Road.cue'],
      ['Starfall Wanderer', 'vcd', 'mediaA/films/Starfall Wanderer/Starfall Wanderer.cue'],
    ]);
    const evidence = lib.evidence().find((e) => e.path.endsWith('Lantern Road.cue'))!;
    expect(evidence.segments).toEqual(['films', 'Starfall Wanderer', 'Lantern Road']);
    // and an image in the root itself is listed there under its cue sheet's name
    for (const name of readdirSync(VCD)) cpSync(join(VCD, name), join(tmp, 'root', name));
    await lib.scan();
    expect(lib.list('mediaA')!.discs.map((d) => [d.name, d.path]).sort()).toEqual([['Disc 1', 'mediaA/Disc 1'], ['Starfall Wanderer', 'mediaA/Starfall Wanderer.cue']]);
  });

  it('leaves out an image still being copied (a track file changed lately, or its first track not there yet), and lists it once it has settled', async () => {
    const bin = join(tmp, 'root/films/Starfall Wanderer/Starfall Wanderer (Track 3).bin');
    const soon = new Date(Date.now() + SETTLE_MS);
    utimesSync(bin, soon, soon);
    const kept = readFileSync(join(tmp, 'root/films/Lantern Road/Lantern Road (Track 1).bin'));
    rmSync(join(tmp, 'root/films/Lantern Road/Lantern Road (Track 1).bin'));
    const lib = await scanned();
    expect(all(lib).map((d) => d.name).sort()).toEqual(['Disc 1']);
    const old = new Date(Date.now() - 1000);
    utimesSync(bin, old, old);
    writeFileSync(join(tmp, 'root/films/Lantern Road/Lantern Road (Track 1).bin'), kept);
    utimesSync(join(tmp, 'root/films/Lantern Road/Lantern Road (Track 1).bin'), old, old);
    await lib.scan();
    expect(all(lib).map((d) => d.name).sort()).toEqual(['Disc 1', 'Lantern Road', 'Starfall Wanderer']);
  });

  it('lists an image that lacks a later track\'s file once it has settled, and serves the files it has', async () => {
    rmSync(join(tmp, 'root/films/Starfall Wanderer/Starfall Wanderer (Track 2).bin'));
    const lib = await scanned();
    const disc = named(lib, 'Starfall Wanderer');
    expect(disc).toMatchObject({ kind: 'cue', format: 'vcd' });
    expect(disc.sizeBytes).toBe(bins(VCD).filter((b) => !b.name.includes('Track 2')).reduce((sum, b) => sum + b.size, 0));
  });

  it('never lists an image whose first track\'s file is not there', async () => {
    rmSync(join(tmp, 'root/films/Starfall Wanderer/Starfall Wanderer (Track 1).bin'));
    const lib = await scanned();
    expect(all(lib).map((d) => d.name).sort()).toEqual(['Disc 1', 'Lantern Road']);
  });

  it('reads the tracks and their lengths as the disc\'s evidence, with the image\'s fingerprint and its folder for a name', async () => {
    const lib = await scanned();
    const disc = named(lib, 'Starfall Wanderer');
    const evidence = lib.evidence().find((e) => e.discId === disc.id)!;
    expect(evidence).toMatchObject({
      format: 'vcd',
      path: disc.path,
      segments: ['films', 'Starfall Wanderer'],
      dynamicRange: null,
      discTitles: [],
      playlists: [
        { id: 'T02', durationS: 4, chapters: 1, clips: ['TRACK02'] },
        { id: 'T03', durationS: 6, chapters: 3, clips: ['TRACK03'] },
      ],
      languages: { audio: [], subtitles: [] },
    });
    expect(evidence.fingerprint).toBe(vcdContentHash([{ path: 'A.CUE', size: 1 }, ...bins(VCD).map((b) => ({ path: b.name, size: b.size }))]));
    expect(lib.evidence().find((e) => e.discId === named(lib, 'Lantern Road').id)).toMatchObject({ format: 'svcd', playlists: [{ id: 'T02' }] });
  });
});

describe('a Video CD over the disc routes', () => {
  const CAN = 'formats=hddvd,vcd,svcd';
  let server: http.Server;
  let base = '';
  let lib: Library;
  let id = '';
  beforeEach(async () => {
    lib = await scanned();
    id = named(lib, 'Starfall Wanderer').id;
    // a Video CD never reaches the level service, so an empty one stands in
    server = createServer([hideUnannounced(lib, [libraryRoute(lib), discRoutes(lib, { service: {} as LevelRouteService, auth: {} as Auth })])]);
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });
  const manifestOf = async (disc = id): Promise<DiscManifest> => (await (await fetch(`${base}/discs/${disc}/manifest?${CAN}`)).json()) as DiscManifest;

  it('sends the cue sheet and the track table inline and the track files by size, so the tracks are listed with no read', async () => {
    const manifest = await manifestOf();
    expect(manifest.name).toBe('Starfall Wanderer');
    expect(manifest.files.map((f) => f.path)).toEqual(['STARFALL WANDERER (TRACK 1).BIN', 'STARFALL WANDERER (TRACK 2).BIN', 'STARFALL WANDERER (TRACK 3).BIN', 'STARFALL WANDERER.CUE', VCD_TABLE_PATH]);
    expect(manifest.files.find((f) => f.path === 'STARFALL WANDERER (TRACK 2).BIN')!.size).toBe(statSync(join(VCD, 'Starfall Wanderer (Track 2).bin')).size);
    expect(Object.keys(manifest.inline).sort()).toEqual(['STARFALL WANDERER.CUE', VCD_TABLE_PATH]);
    expect(Buffer.from(manifest.inline['STARFALL WANDERER.CUE']!, 'base64')).toEqual(readFileSync(join(VCD, 'Starfall Wanderer.cue')));
    const table = Buffer.from(manifest.inline[VCD_TABLE_PATH]!, 'base64');
    expect(parseVcdTable(table)!.tracks.map((t) => [t.number, t.sectors])).toEqual([[2, 300], [3, 450]]);
    // a client opens it from the manifest: the track files are there by size only
    const files = new Map<string, Uint8Array>(manifest.files.map((f) => [f.path, f.path in manifest.inline ? Buffer.from(manifest.inline[f.path]!, 'base64') : new Uint8Array(f.size)]));
    const source = memorySource(files);
    const disc = await openVcd(source, table);
    expect(source.reads).toBe(1);
    expect(disc.tracks.map((t) => t.durationUs)).toEqual([4_000_000, 6_000_000]);
    expect(discKeyOf(id, manifest.files)).toBe(`f.${lib.evidence().find((e) => e.discId === id)!.fingerprint}`);
  });

  it('serves ranges of the files the cue sheet names, and no other file', async () => {
    const bin = readFileSync(join(VCD, 'Starfall Wanderer (Track 2).bin'));
    const res = await fetch(`${base}/discs/${id}/files/${encodeURIComponent('STARFALL WANDERER (TRACK 2).BIN')}`, { headers: { Range: 'bytes=2352-4703' } });
    expect(res.status).toBe(206);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bin.subarray(2352, 4704));
    const cue = await fetch(`${base}/discs/${id}/files/${encodeURIComponent('starfall wanderer.cue')}`);
    expect(Buffer.from(await cue.arrayBuffer())).toEqual(readFileSync(join(VCD, 'Starfall Wanderer.cue')));
    for (const path of ['README.MD', '../Lantern%20Road/LANTERN%20ROAD.CUE', '..%2FLantern%20Road%2FLANTERN%20ROAD.CUE', 'VCD/TRACKS.JSON', 'BDMV/INDEX.BDMV', '%00']) {
      const refused = await fetch(`${base}/discs/${id}/files/${path}`);
      expect(refused.status, path).toBe(404);
      await refused.arrayBuffer();
    }
    const probe = await fetch(`${base}/discs/${id}/probe`);
    expect(probe.status).toBe(200);
    expect((await probe.arrayBuffer()).byteLength).toBe(statSync(join(VCD, 'Starfall Wanderer (Track 3).bin')).size);
  });

  it('offers it at Original only, to a client whose own decoder plays MPEG video', async () => {
    type Levels = { levels: { level: string; available: boolean; reason?: string }[] };
    const can = (await (await fetch(`${base}/discs/${id}/levels?mpeg2=1&${CAN}`)).json()) as Levels;
    expect(can.levels).toEqual([{ level: 'original', label: 'Original', budgetMbps: 0, available: true }]);
    const cannot = (await (await fetch(`${base}/discs/${id}/levels?${CAN}`)).json()) as Levels;
    expect(cannot.levels).toEqual([{ level: 'original', label: 'Original', budgetMbps: 0, available: false, reason: 'unplayable' }]);
  });

  it('answers disc-changed once the cue sheet is rewritten', async () => {
    writeFileSync(join(tmp, 'root/films/Starfall Wanderer/Starfall Wanderer.cue'), 'FILE "x.bin" BINARY\n');
    for (const path of ['manifest', `files/${encodeURIComponent('STARFALL WANDERER (TRACK 2).BIN')}`]) {
      const res = await fetch(`${base}/discs/${id}/${path}?${CAN}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'disc-changed' });
    }
  });

  it('keeps it from a client that does not say it opens Video CDs, in every answer', async () => {
    type Listing = { discs: DiscEntry[] };
    const list = async (query: string): Promise<string[]> => ((await (await fetch(`${base}/library?path=${encodeURIComponent('mediaA/films')}${query}`)).json()) as Listing).discs.map((d) => d.name);
    expect(await list('')).toEqual([]);
    expect(await list('&formats=hddvd')).toEqual([]);
    expect(await list('&formats=hddvd,vcd')).toEqual(['Starfall Wanderer']);
    expect((await list('&formats=hddvd,vcd,svcd')).sort()).toEqual(['Lantern Road', 'Starfall Wanderer']);
    const svcd = named(lib, 'Lantern Road').id;
    for (const [disc, formats, status] of [[id, 'hddvd', 404], [id, 'vcd', 200], [svcd, 'vcd', 404], [svcd, 'svcd', 200]] as const) {
      for (const path of ['manifest', 'levels']) {
        const res = await fetch(`${base}/discs/${disc}/${path}?formats=${formats}`);
        expect(res.status, `${path} ${formats}`).toBe(status);
        await res.arrayBuffer();
      }
    }
    const key = discKeyOf(id, (await manifestOf()).files);
    expect((await fetch(`${base}/discs/resolve/${key}?formats=hddvd`)).status).toBe(404);
    expect((await fetch(`${base}/discs/resolve/${key}?${CAN}`)).status).toBe(200);
  });
});
