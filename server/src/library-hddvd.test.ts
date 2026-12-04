// SPDX-License-Identifier: LGPL-3.0-or-later
import type { IncomingMessage } from 'node:http';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discKeyOf, hddvdContentHash } from '@seikou/nas/disc-key';
import type { DiscEntry } from '@seikou/nas/nas-api';
import { buildUdfImage } from '../../tests/helpers/udf-image';
import { hideUnannounced } from './hidden-formats';
import { json, type Handler } from './http';
import { IsoTrees } from './iso';
import { Library, SETTLE_MS } from './library';
import { buildIsoManifest, buildManifest, largestClip, largestIsoClip, resolveDiscFile, resolveIsoFile } from './manifest';
import { libraryRoute } from './routes/library';

const HD = join(import.meta.dirname, '../../fixtures/synthetic/disc-hddvd');
const FAST = { scanPauseMs: 0, now: () => Date.now() + SETTLE_MS + 1 };
let tmp: string;

/** The fixture's disc files as an image's files. */
const discFiles = (): { path: string; bytes: Uint8Array }[] =>
  ['HVDVD_TS', 'ADV_OBJ'].flatMap((dir) => readdirSync(join(HD, dir)).map((name) => ({ path: `${dir}/${name}`, bytes: readFileSync(join(HD, dir, name)) })));
const evoBytes = (): number => readdirSync(join(HD, 'HVDVD_TS')).filter((n) => n.endsWith('.EVO')).reduce((sum, n) => sum + statSync(join(HD, 'HVDVD_TS', n)).size, 0);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'library-hddvd-'));
  cpSync(HD, join(tmp, 'root/Starfall Wanderer HD DVD'), { recursive: true });
  writeFileSync(join(tmp, 'root/Lantern Road HD DVD.iso'), buildUdfImage(discFiles()));
  mkdirSync(join(tmp, 'root/Disc 1/BDMV'), { recursive: true });
  writeFileSync(join(tmp, 'root/Disc 1/BDMV/index.bdmv'), 'x');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const roots = () => [{ name: 'mediaA', dir: join(tmp, 'root') }];
const scanned = async (file = 'library.json'): Promise<Library> => {
  const lib = new Library(roots(), join(tmp, file), FAST);
  await lib.scan();
  return lib;
};
const named = (lib: Library, name: string): DiscEntry => lib.list('mediaA')!.discs.find((d) => d.name === name)!;

describe('HD DVDs in the library', () => {
  it('lists an HVDVD_TS folder and an HD DVD image, with their format and the size of their stream files', async () => {
    const lib = await scanned();
    expect(named(lib, 'Starfall Wanderer HD DVD')).toMatchObject({ kind: 'folder', format: 'hddvd', path: 'mediaA/Starfall Wanderer HD DVD', sizeBytes: evoBytes() });
    expect(named(lib, 'Lantern Road HD DVD.iso')).toMatchObject({ kind: 'iso', format: 'hddvd' });
    expect(named(lib, 'Disc 1').format).toBeUndefined();
  });

  it('gives the disc the same id on the next scan and after a restart, and one key for folder and image', async () => {
    const lib = await scanned();
    const first = named(lib, 'Starfall Wanderer HD DVD');
    await lib.scan();
    expect(named(lib, 'Starfall Wanderer HD DVD')).toEqual(first);
    const restarted = new Library(roots(), join(tmp, 'library.json'), FAST);
    expect(named(restarted, 'Starfall Wanderer HD DVD')).toEqual(first);

    const folder = await buildManifest(join(tmp, 'root/Starfall Wanderer HD DVD'), first);
    const iso = named(lib, 'Lantern Road HD DVD.iso');
    const abs = join(tmp, 'root/Lantern Road HD DVD.iso');
    const image = await buildIsoManifest(abs, await new IsoTrees().get(iso.id, abs), iso);
    const key = discKeyOf(first.id, folder.files);
    expect(key).toBe(`f.${hddvdContentHash(folder.files)}`);
    expect(discKeyOf(iso.id, image.files)).toBe(key);
  });

  it('does not list an HVDVD_TS beside a BDMV or a VIDEO_TS, nor one with no playlist (standard content)', async () => {
    cpSync(join(HD, 'HVDVD_TS'), join(tmp, 'root/Disc 1/HVDVD_TS'), { recursive: true });
    cpSync(join(HD, 'ADV_OBJ'), join(tmp, 'root/Disc 1/ADV_OBJ'), { recursive: true });
    cpSync(join(HD, 'HVDVD_TS'), join(tmp, 'root/Standard/HVDVD_TS'), { recursive: true });
    writeFileSync(join(tmp, 'root/Standard.iso'), buildUdfImage(discFiles().filter((f) => f.path.startsWith('HVDVD_TS/'))));
    const lib = await scanned();
    expect(named(lib, 'Disc 1').format).toBeUndefined();
    expect(lib.list('mediaA')!.discs.map((d) => d.name).sort()).toEqual(['Disc 1', 'Lantern Road HD DVD.iso', 'Starfall Wanderer HD DVD']);
  });

  it('sends the playlist and the time maps inline and the stream files by size, folder and image alike', async () => {
    const lib = await scanned();
    const folder = named(lib, 'Starfall Wanderer HD DVD');
    const iso = named(lib, 'Lantern Road HD DVD.iso');
    const abs = join(tmp, 'root/Lantern Road HD DVD.iso');
    const tree = await new IsoTrees().get(iso.id, abs);
    for (const manifest of [await buildManifest(join(tmp, 'root/Starfall Wanderer HD DVD'), folder), await buildIsoManifest(abs, tree, iso)]) {
      expect(manifest.files.map((f) => f.path)).toEqual(discFiles().map((f) => f.path).sort());
      expect(Object.keys(manifest.inline).sort()).toEqual(['ADV_OBJ/VPLST000.XPL', 'HVDVD_TS/EXTRA.MAP', 'HVDVD_TS/FEATURE_1.MAP', 'HVDVD_TS/FEATURE_2.MAP']);
      expect(Buffer.from(manifest.inline['ADV_OBJ/VPLST000.XPL']!, 'base64')).toEqual(readFileSync(join(HD, 'ADV_OBJ/VPLST000.XPL')));
      expect(manifest.files.find((f) => f.path === 'HVDVD_TS/FEATURE_1.EVO')!.size).toBe(statSync(join(HD, 'HVDVD_TS/FEATURE_1.EVO')).size);
    }
    // the files route reaches the disc's two folders and nothing else
    const dir = join(tmp, 'root/Starfall Wanderer HD DVD');
    expect(await resolveDiscFile(dir, 'HVDVD_TS/feature_1.evo', 'hddvd')).toBe(join(dir, 'HVDVD_TS/FEATURE_1.EVO'));
    expect(await resolveDiscFile(dir, 'ADV_OBJ/VPLST000.XPL', 'hddvd')).toBe(join(dir, 'ADV_OBJ/VPLST000.XPL'));
    expect(await resolveDiscFile(dir, 'README.md', 'hddvd')).toBeNull();
    expect(await resolveDiscFile(dir, 'HVDVD_TS/FEATURE_1.EVO', 'bdmv')).toBeNull();
    expect(resolveIsoFile(tree, 'HVDVD_TS/FEATURE_1.EVO', 'hddvd')?.size).toBe(statSync(join(HD, 'HVDVD_TS/FEATURE_1.EVO')).size);
    expect(resolveIsoFile(tree, 'HVDVD_TS/FEATURE_1.EVO')).toBeNull();
    // the speed probe reads the largest stream file
    const largest = Math.max(...readdirSync(join(HD, 'HVDVD_TS')).filter((n) => n.endsWith('.EVO')).map((n) => statSync(join(HD, 'HVDVD_TS', n)).size));
    expect((await largestClip(dir, 'hddvd'))?.size).toBe(largest);
    expect(largestIsoClip(tree, 'hddvd')?.size).toBe(largest);
  });

  it('reads the titles, their lengths and chapters and the main title’s languages as the disc’s evidence', async () => {
    const lib = await scanned();
    for (const name of ['Starfall Wanderer HD DVD', 'Lantern Road HD DVD.iso']) {
      const disc = named(lib, name);
      const evidence = lib.evidence().find((e) => e.discId === disc.id)!;
      expect(evidence).toMatchObject({
        format: 'hddvd',
        path: disc.path,
        dynamicRange: null,
        discTitles: [],
        playlists: [
          { id: 'T01', durationS: 8.008, chapters: 3, clips: ['FEATURE_1', 'FEATURE_2'] },
          { id: 'T02', durationS: 3.003, chapters: 0, clips: ['EXTRA'] },
        ],
        languages: { audio: ['eng', 'jpn'], subtitles: ['eng'] },
      });
      expect(evidence.fingerprint).toBe(hddvdContentHash(discFiles().map((f) => ({ path: f.path, size: f.bytes.length }))));
    }
  });

  it('lists a disc whose playlist is damaged, with no titles for evidence', async () => {
    writeFileSync(join(tmp, 'root/Starfall Wanderer HD DVD/ADV_OBJ/VPLST000.XPL'), '<Playlist');
    const lib = await scanned();
    const disc = named(lib, 'Starfall Wanderer HD DVD');
    expect(disc.format).toBe('hddvd');
    expect(lib.evidence().find((e) => e.discId === disc.id)).toMatchObject({ format: 'hddvd', playlists: [], languages: null });
  });
});

describe('a client that does not say it opens HD DVDs', () => {
  const ask = async (handler: Handler, path: string): Promise<{ status: number; body: unknown }> => {
    const url = new URL(`http://nas${path}`);
    const res = (await handler({ method: 'GET', headers: {} } as IncomingMessage, url))!;
    return { status: res.status, body: JSON.parse(res.body as string) };
  };

  it('is listed the library without them, and one that does is listed them', async () => {
    const lib = await scanned();
    const handler = hideUnannounced(lib, [libraryRoute(lib)]);
    const old = (await ask(handler, '/api/library?path=mediaA')).body as { discs: DiscEntry[]; scanning: boolean };
    expect(old.discs.map((d) => d.name)).toEqual(['Disc 1']);
    expect(old.scanning).toBe(false);
    const current = (await ask(handler, '/api/library?path=mediaA&formats=hddvd')).body as { discs: DiscEntry[] };
    expect(current.discs.map((d) => d.name)).toEqual(['Disc 1', 'Lantern Road HD DVD.iso', 'Starfall Wanderer HD DVD']);
  });

  it('gets every other answer without them: a disc by its id, a slot whose copies are all HD DVDs, and the rest untouched', async () => {
    const lib = await scanned();
    const hd = named(lib, 'Starfall Wanderer HD DVD').id;
    const bd = named(lib, 'Disc 1').id;
    const answer = {
      title: { id: 'x', name: 'Starfall Wanderer' },
      seasons: [{ id: 's1', discs: [{ label: 'Disc 1', copies: [{ discId: bd }, { discId: hd }] }, { label: 'Disc 2', copies: [{ discId: hd }] }], episodes: [{ number: 1, discId: hd, playlistId: 'T01' }, { number: 2, discId: bd, playlistId: '00001' }], extras: [] }],
      continue: [{ discId: hd, discKey: 'f.0' }, { discId: bd, discKey: 'f.1' }, { discId: '', encodeId: 'e' }],
    };
    const handler = hideUnannounced(lib, [async (_req, url) => (url.pathname === '/api/titles/x' ? json(200, answer) : null)]);
    expect((await ask(handler, '/api/titles/x')).body).toEqual({
      title: { id: 'x', name: 'Starfall Wanderer' },
      seasons: [{ id: 's1', discs: [{ label: 'Disc 1', copies: [{ discId: bd }] }], episodes: [{ number: 2, discId: bd, playlistId: '00001' }], extras: [] }],
      continue: [{ discId: bd, discKey: 'f.1' }, { discId: '', encodeId: 'e' }],
    });
    expect((await ask(handler, '/api/titles/x?formats=hddvd')).body).toEqual(answer);
    expect(await handler({ method: 'GET', headers: {} } as IncomingMessage, new URL('http://nas/api/other'))).toBeNull();
  });
});
