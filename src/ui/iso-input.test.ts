// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeDiscPaths } from '@seikou/engine/disc/paths';
import { entriesFromImageFiles, entriesFromIso, isImageFile, isIsoFile, isoDiscKind, IsoError } from './iso-input';

const ISO = 'fixtures/synthetic/disc1.iso';
const FOLDER = 'fixtures/synthetic/disc1';
const SACD = 'fixtures/synthetic/disc-sacd/disc-sacd.iso';

/** Every file under `dir` as an upper-case path relative to it, with its bytes. */
function walk(dir: string, prefix = ''): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(abs).isDirectory()) for (const [k, v] of walk(abs, rel)) out.set(k, v);
    else out.set(rel.toUpperCase(), readFileSync(abs));
  }
  return out;
}

describe('entriesFromIso', () => {
  it("gives disc1.iso's files under the image's name, byte for byte the folder's", async () => {
    const image = new File([readFileSync(ISO)], 'disc1.iso');
    const entries = await entriesFromIso(image);
    const folder = walk(FOLDER);
    expect(entries.every(([path]) => path.startsWith('disc1/BDMV/'))).toBe(true);
    const bdmv = [...folder.keys()].filter((k) => k.startsWith('BDMV/')).sort();
    expect(entries.map(([path]) => path.slice('disc1/'.length)).sort()).toEqual(bdmv);
    for (const [path, file] of entries) {
      expect(Buffer.from(await file.arrayBuffer()).equals(folder.get(path.slice('disc1/'.length))!)).toBe(true);
    }
  });

  it('gives a Super Audio CD image as one file under its own name, without reading it as UDF', async () => {
    const image = new File([readFileSync(SACD)], 'Lantern Road I.iso');
    const entries = await entriesFromIso(image);
    expect(entries.map(([path]) => path)).toEqual(['Lantern Road I/Lantern Road I.iso']);
    expect(entries[0]![1].size).toBe(image.size);
    // the page's own path rules root it at that folder, where the engine finds one image
    expect([...normalizeDiscPaths(entries).keys()]).toEqual(['LANTERN ROAD I.ISO']);
  });

  it('refuses an image that is not UDF', async () => {
    await expect(entriesFromIso(new File([new Uint8Array(1 << 20)], 'blank.iso'))).rejects.toBeInstanceOf(IsoError);
  });

  it('refuses an image cut short', async () => {
    const bytes = readFileSync(ISO);
    await expect(entriesFromIso(new File([bytes.subarray(0, Math.floor(bytes.length * 0.6))], 'cut.iso'))).rejects.toBeInstanceOf(IsoError);
  });
});

it('tells an image by its name', () => {
  expect(isIsoFile({ name: 'Disc.ISO' })).toBe(true);
  expect(isIsoFile({ name: 'disc.iso.part' })).toBe(false);
});

it('tells a Blu-ray image from a DVD image by the file that marks its root', async () => {
  const holding = (...paths: string[]) => async (path: string): Promise<object | null> => (paths.includes(path) ? {} : null);
  expect(await isoDiscKind(holding('BDMV/INDEX.BDMV'))).toBe('bdmv');
  expect(await isoDiscKind(holding('VIDEO_TS/VIDEO_TS.IFO', 'VIDEO_TS/VTS_01_0.IFO'))).toBe('dvd');
  expect(await isoDiscKind(holding('VIDEO_TS/VIDEO_TS.BUP'))).toBe('dvd');
  expect(await isoDiscKind(holding('BDMV/INDEX.BDMV', 'VIDEO_TS/VIDEO_TS.IFO'))).toBe('bdmv');
  // an HD DVD has no file of a fixed name: any file under HVDVD_TS marks it
  const paths = async (): Promise<string[]> => ['ADV_OBJ/VPLST000.XPL', 'hvdvd_ts/FEATURE_1.EVO'];
  expect(await isoDiscKind(holding(), paths)).toBe('hddvd');
  expect(await isoDiscKind(holding('VIDEO_TS/VIDEO_TS.IFO'), paths)).toBe('dvd');
  expect(await isoDiscKind(holding(), async () => ['README.TXT'])).toBeNull();
  expect(await isoDiscKind(holding('AUDIO_TS/x'))).toBeNull();
});

describe('entriesFromImageFiles', () => {
  const VCD = 'fixtures/synthetic/disc-vcd';
  const vcdFiles = (): File[] => readdirSync(VCD).filter((name) => /\.(cue|bin)$/.test(name)).map((name) => new File([readFileSync(join(VCD, name))], name));

  it('opens one .iso as entriesFromIso does', async () => {
    const entries = await entriesFromImageFiles([new File([readFileSync(ISO)], 'disc1.iso')]);
    expect(entries.some(([path]) => /^disc1\/BDMV\/index\.bdmv$/i.test(path))).toBe(true);
  });

  it("gives a cue sheet and its track files under the cue sheet's name, which open as a disc", async () => {
    const entries = await entriesFromImageFiles(vcdFiles());
    expect(entries.map(([path]) => path).sort()).toEqual([
      'Starfall Wanderer/Starfall Wanderer (Track 1).bin',
      'Starfall Wanderer/Starfall Wanderer (Track 2).bin',
      'Starfall Wanderer/Starfall Wanderer (Track 3).bin',
      'Starfall Wanderer/Starfall Wanderer.cue',
    ]);
    expect([...normalizeDiscPaths(entries).keys()]).toContain('STARFALL WANDERER.CUE');
  });

  it('leaves out picked files the cue sheet does not name, and finds its files whatever their case', async () => {
    const files = vcdFiles().map((f) => (f.name.endsWith('.bin') ? new File([f], f.name.toUpperCase()) : f));
    const entries = await entriesFromImageFiles([...files, new File(['x'], 'notes.txt'), new File(['y'], 'other.bin')]);
    expect(entries).toHaveLength(4);
    expect(entries.some(([path]) => /notes|other/.test(path))).toBe(false);
  });

  it('names the track files a cue sheet was picked without', async () => {
    const files = vcdFiles().filter((f) => !f.name.includes('Track 2'));
    await expect(entriesFromImageFiles(files)).rejects.toThrow('"Starfall Wanderer.cue" was picked without all of its track files. Pick it together with "Starfall Wanderer (Track 2).bin".');
    await expect(entriesFromImageFiles(files.filter((f) => f.name.endsWith('.cue')))).rejects.toBeInstanceOf(IsoError);
  });

  it('takes the one .bin picked for a cue sheet that names one file under another name (a renamed image)', async () => {
    const cue = new File(['FILE "old name.bin" BINARY\n  TRACK 01 MODE2/2352\n    INDEX 01 00:00:00\n  TRACK 02 MODE2/2352\n    INDEX 01 00:10:00\n'], 'Lantern Road.cue');
    const entries = await entriesFromImageFiles([cue, new File(['x'], 'Lantern Road.bin')]);
    expect(entries.map(([path]) => path).sort()).toEqual(['Lantern Road/Lantern Road.bin', 'Lantern Road/Lantern Road.cue']);
    // two .bin files leave it unsaid which one is meant
    await expect(entriesFromImageFiles([cue, new File(['x'], 'a.bin'), new File(['y'], 'b.bin')])).rejects.toThrow('Pick it together with "old name.bin".');
  });

  it('asks for the cue sheet when only .bin files were picked', async () => {
    await expect(entriesFromImageFiles(vcdFiles().filter((f) => f.name.endsWith('.bin')))).rejects.toThrow('A .bin disc image needs its cue sheet: pick the .cue file together with every .bin file.');
  });

  it('refuses two cue sheets, two images, other files and a cue sheet that does not parse', async () => {
    const cue = vcdFiles().find((f) => f.name.endsWith('.cue'))!;
    await expect(entriesFromImageFiles([cue, new File([cue], 'Second.cue')])).rejects.toThrow('Pick one disc image at a time');
    await expect(entriesFromImageFiles([new File(['a'], 'a.iso'), new File(['b'], 'b.iso')])).rejects.toThrow('Pick one disc image at a time');
    await expect(entriesFromImageFiles([new File(['a'], 'a.txt')])).rejects.toThrow('Pick an .iso image, or a .cue file together with its .bin files.');
    await expect(entriesFromImageFiles([new File(['FILE "a.bin" BINARY\n'], 'bad.cue')])).rejects.toBeInstanceOf(IsoError);
  });

  it('tells an image file by its name', () => {
    expect(['a.iso', 'a.CUE', 'a.bin', 'a.mkv'].map((name) => isImageFile({ name }))).toEqual([true, true, true, false]);
  });
});
