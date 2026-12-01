import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discKeyOf, dvdContentHash } from '@seikou/nas/disc-key';
import { buildUdfImage } from '../../tests/helpers/udf-image';
import { IsoTrees } from './iso';
import { Library, SETTLE_MS } from './library';
import { buildIsoManifest, buildManifest, resolveDiscFile, resolveIsoFile } from './manifest';

const DVD = join(import.meta.dirname, '../../fixtures/synthetic/disc-dvd');
const FAST = { scanPauseMs: 0, now: () => Date.now() + SETTLE_MS + 1 };
let tmp: string;

/** The fixture's VIDEO_TS files as an image's files. */
const videoTs = (): { path: string; bytes: Uint8Array }[] =>
  readdirSync(join(DVD, 'VIDEO_TS')).map((name) => ({ path: `VIDEO_TS/${name}`, bytes: readFileSync(join(DVD, 'VIDEO_TS', name)) }));
const vobBytes = (): number => readdirSync(join(DVD, 'VIDEO_TS')).filter((n) => n.endsWith('.VOB')).reduce((sum, n) => sum + statSync(join(DVD, 'VIDEO_TS', n)).size, 0);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'library-dvd-'));
  const box = join(tmp, 'root/[Box] Starfall Wanderer BD-BOX');
  cpSync(DVD, join(box, 'Bonus DVD'), { recursive: true });
  mkdirSync(join(box, 'Disc 1/BDMV'), { recursive: true });
  writeFileSync(join(box, 'Disc 1/BDMV/index.bdmv'), 'x');
  writeFileSync(join(tmp, 'root/Lantern Road DVD.iso'), buildUdfImage(videoTs()));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const roots = () => [{ name: 'mediaA', dir: join(tmp, 'root') }];

describe('DVDs in the library', () => {
  it('lists a VIDEO_TS folder and a DVD image, with their format', async () => {
    const lib = new Library(roots(), join(tmp, 'library.json'), FAST);
    await lib.scan();
    const box = lib.list('mediaA/[Box] Starfall Wanderer BD-BOX')!;
    const dvd = box.discs.find((d) => d.name === 'Bonus DVD')!;
    expect(dvd).toMatchObject({ kind: 'folder', format: 'dvd', path: 'mediaA/[Box] Starfall Wanderer BD-BOX/Bonus DVD', sizeBytes: vobBytes() });
    expect(box.discs.find((d) => d.name === 'Disc 1')!.format).toBeUndefined();
    const iso = lib.list('mediaA')!.discs.find((d) => d.name === 'Lantern Road DVD.iso')!;
    expect(iso).toMatchObject({ kind: 'iso', format: 'dvd' });
  });

  it('keeps walking a folder whose VIDEO_TS makes it a DVD: Blu-rays and images beside it are listed as before', async () => {
    const box = join(tmp, 'root/[Box] Brasswick Collection');
    cpSync(join(DVD, 'VIDEO_TS'), join(box, 'VIDEO_TS'), { recursive: true });
    mkdirSync(join(box, 'Disc 1/BDMV'), { recursive: true });
    writeFileSync(join(box, 'Disc 1/BDMV/index.bdmv'), 'x');
    mkdirSync(join(box, 'Extras/Disc 2/BDMV'), { recursive: true });
    writeFileSync(join(box, 'Extras/Disc 2/BDMV/index.bdmv'), 'x');
    writeFileSync(join(box, 'Disc 3.iso'), buildUdfImage([{ path: 'BDMV/INDEX.BDMV', bytes: new Uint8Array([1, 2, 3]) }]));
    const blurays = (lib: Library): Map<string, string> => {
      const out = new Map<string, string>();
      const walk = (path: string): void => {
        const node = lib.list(path)!;
        for (const d of node.discs) if (d.format === undefined) out.set(d.path, d.id);
        for (const f of node.folders) walk(f.path);
      };
      walk('mediaA');
      return out;
    };

    const mixed = new Library(roots(), join(tmp, 'mixed.json'), FAST);
    await mixed.scan();
    expect(mixed.list('mediaA')!.discs.find((d) => d.path === 'mediaA/[Box] Brasswick Collection')).toMatchObject({ format: 'dvd' });
    const withDvd = blurays(mixed);

    // The same tree without the VIDEO_TS is what the scan saw before DVDs: the Blu-rays keep their ids.
    rmSync(join(box, 'VIDEO_TS'), { recursive: true });
    const before = new Library(roots(), join(tmp, 'before.json'), FAST);
    await before.scan();
    const withoutDvd = blurays(before);
    for (const p of ['Disc 1', 'Extras/Disc 2', 'Disc 3.iso']) expect(withoutDvd.has(`mediaA/[Box] Brasswick Collection/${p}`)).toBe(true);
    expect(withDvd).toEqual(withoutDvd);
  });

  it('ignores a VIDEO_TS beside a BDMV, even while the Blu-ray is not yet listed', async () => {
    const hybrid = join(tmp, 'root/Hybrid Disc');
    cpSync(join(DVD, 'VIDEO_TS'), join(hybrid, 'VIDEO_TS'), { recursive: true });
    mkdirSync(join(hybrid, 'BDMV'), { recursive: true }); // no index.bdmv yet
    const lib = new Library(roots(), join(tmp, 'library.json'), FAST);
    await lib.scan();
    expect(lib.list('mediaA')!.discs.some((d) => d.path === 'mediaA/Hybrid Disc')).toBe(false);
  });

  it('keeps the format through the cache file', async () => {
    const file = join(tmp, 'library.json');
    await new Library(roots(), file, FAST).scan();
    const lib = new Library(roots(), file, FAST);
    expect(lib.list('mediaA/[Box] Starfall Wanderer BD-BOX')!.discs.find((d) => d.name === 'Bonus DVD')!.format).toBe('dvd');
    expect(lib.evidence().find((e) => e.path.endsWith('Bonus DVD'))!.format).toBe('dvd');
  });

  it('bases the id on VIDEO_TS.IFO: stable across scans, new when it changes', async () => {
    const lib = new Library(roots(), join(tmp, 'library.json'), FAST);
    await lib.scan();
    const id = (): string => lib.list('mediaA/[Box] Starfall Wanderer BD-BOX')!.discs.find((d) => d.name === 'Bonus DVD')!.id;
    const first = id();
    await lib.scan();
    expect(id()).toBe(first);
    const ifo = join(tmp, 'root/[Box] Starfall Wanderer BD-BOX/Bonus DVD/VIDEO_TS/VIDEO_TS.IFO');
    utimesSync(ifo, new Date(2001, 1, 1), new Date(2001, 1, 1));
    await lib.scan();
    expect(id()).not.toBe(first);
  });

  it('leaves out a DVD whose VOBs are still being written', async () => {
    const lib = new Library(roots(), join(tmp, 'library.json'), { scanPauseMs: 0, now: () => Date.now() + SETTLE_MS + 1 });
    const vob = join(tmp, 'root/[Box] Starfall Wanderer BD-BOX/Bonus DVD/VIDEO_TS/VTS_01_1.VOB');
    // everything else long settled, the VOB just now
    const old = new Date(Date.now() - 3 * SETTLE_MS);
    for (const n of readdirSync(join(vob, '..'))) utimesSync(join(vob, '..', n), old, old);
    const recent = new Date(Date.now() + SETTLE_MS);
    utimesSync(vob, recent, recent);
    await lib.scan();
    expect(lib.list('mediaA/[Box] Starfall Wanderer BD-BOX')!.discs.map((d) => d.name)).toEqual(['Disc 1']);
  });

  it('reads the evidence from the IFOs: the titles, their lengths and chapters, and the DVD fingerprint', async () => {
    const lib = new Library(roots(), join(tmp, 'library.json'), FAST);
    await lib.scan();
    const folder = lib.evidence().find((e) => e.path.endsWith('Bonus DVD'))!;
    const iso = lib.evidence().find((e) => e.path.endsWith('.iso'))!;
    for (const ev of [folder, iso]) {
      expect(ev.format).toBe('dvd');
      expect(ev.playlists.map((p) => [p.id, p.chapters])).toEqual([
        ['T01', 3],
        ['T02', 1],
      ]);
      expect(ev.playlists[0]!.durationS).toBeCloseTo(7.97, 1);
      expect(ev.playlists[1]!.durationS).toBeCloseTo(2.97, 1);
      expect(ev.dynamicRange).toBeNull();
      expect(ev.languages).toEqual({ audio: ['eng'], subtitles: ['eng'] });
      expect(ev.segments.at(-1)).toBe(ev.path.split('/').at(-1));
    }
    // two copies of one DVD share the fingerprint the app's disc key is made from
    const files = videoTs().map((f) => ({ path: f.path, size: f.bytes.length }));
    expect(folder.fingerprint).toBe(dvdContentHash(files));
    expect(iso.fingerprint).toBe(folder.fingerprint);
    expect(discKeyOf('x', files)).toBe(`f.${folder.fingerprint}`);
  });
});

describe('DVD manifests', () => {
  it('lists a VIDEO_TS folder and inlines its IFO and BUP files, not its VOBs', async () => {
    const dir = join(tmp, 'root/[Box] Starfall Wanderer BD-BOX/Bonus DVD');
    const manifest = await buildManifest(dir, { id: 'abc', name: 'Bonus DVD', format: 'dvd' });
    expect(manifest.files.map((f) => f.path).sort()).toEqual(videoTs().map((f) => f.path).sort());
    expect(Object.keys(manifest.inline).sort()).toEqual(videoTs().map((f) => f.path).filter((p) => !p.endsWith('.VOB')).sort());
    expect(Buffer.from(manifest.inline['VIDEO_TS/VTS_01_0.IFO']!, 'base64')).toEqual(readFileSync(join(DVD, 'VIDEO_TS/VTS_01_0.IFO')));
    expect(await resolveDiscFile(dir, 'VIDEO_TS/VTS_01_1.VOB', 'dvd')).toBe(join(dir, 'VIDEO_TS/VTS_01_1.VOB'));
    expect(await resolveDiscFile(dir, 'BDMV/INDEX.BDMV', 'dvd')).toBeNull();
    // a Blu-ray's manifest never reaches a VIDEO_TS beside it
    expect(await resolveDiscFile(dir, 'VIDEO_TS/VTS_01_1.VOB')).toBeNull();
  });

  it('lists a DVD image the same way', async () => {
    const abs = join(tmp, 'root/Lantern Road DVD.iso');
    const tree = await new IsoTrees().get('iso', abs);
    const manifest = await buildIsoManifest(abs, tree, { id: 'iso', name: 'Lantern Road DVD.iso', format: 'dvd' });
    expect(manifest.files).toEqual(videoTs().map((f) => ({ path: f.path, size: f.bytes.length })).sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect(Buffer.from(manifest.inline['VIDEO_TS/VIDEO_TS.BUP']!, 'base64')).toEqual(readFileSync(join(DVD, 'VIDEO_TS/VIDEO_TS.BUP')));
    expect(resolveIsoFile(tree, 'VIDEO_TS/VTS_02_1.VOB', 'dvd')?.size).toBe(statSync(join(DVD, 'VIDEO_TS/VTS_02_1.VOB')).size);
    expect(resolveIsoFile(tree, 'VIDEO_TS/VTS_02_1.VOB')).toBeNull();
  });
});
