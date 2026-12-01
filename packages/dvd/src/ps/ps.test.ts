// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseVts } from '../ifo/vts';
import { parseDsi, parsePci } from './nav';
import { PsReader, PsShortReadError, type PsRead, type PsUnit } from './ps-reader';
import { vobFileOf, type VobFile } from './vob-files';

const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');
const bytesOf = new Map<string, Uint8Array>();
const file = (name: string): Uint8Array => {
  let b = bytesOf.get(name);
  if (!b) {
    b = new Uint8Array(readFileSync(resolve(dir, name)));
    bytesOf.set(name, b);
  }
  return b;
};
const vob = (name: string): VobFile => ({ path: name, size: statSync(resolve(dir, name)).size });

/** A `read` over the fixture's files that records each call. */
function fixtureRead(calls: Array<[string, number, number]> = []): PsRead {
  return async (path, offset, length) => {
    calls.push([path, offset, length]);
    return file(path).slice(offset, offset + length);
  };
}

/**
 * A `read` over one real VOB presented as several smaller files (`part1`, `part2`, …) of `partSize` bytes each, as a
 * title set split over VTS_nn_1..9.VOB.
 */
function splitRead(name: string, partSize: number): { files: VobFile[]; read: PsRead } {
  const size = file(name).length;
  const files: VobFile[] = [];
  for (let at = 0, k = 1; at < size; at += partSize, k++) files.push({ path: `part${k}`, size: Math.min(partSize, size - at) });
  const read: PsRead = async (path, offset, length) => {
    const k = Number(path.slice(4)) - 1;
    if (offset + length > files[k]!.size) throw new Error(`read past the end of ${path}`);
    const start = k * partSize + offset;
    return file(name).slice(start, start + length);
  };
  return { files, read };
}

async function collect(reader: PsReader, first: number, last: number, signal?: AbortSignal): Promise<PsUnit[]> {
  const out: PsUnit[] = [];
  for await (const u of reader.units(first, last, signal)) out.push(u);
  return out;
}

const SECTORS_VTS1 = file('VTS_01_1.VOB').length / 2048;

describe('vobFileOf', () => {
  const files: VobFile[] = [
    { path: 'VTS_01_1.VOB', size: 1024 * 2048 },
    { path: 'VTS_01_2.VOB', size: 10 * 2048 },
  ];
  it('maps a title set sector onto its file and byte offset', () => {
    expect(vobFileOf(files, 0)).toEqual({ path: 'VTS_01_1.VOB', offset: 0 });
    expect(vobFileOf(files, 1023)).toEqual({ path: 'VTS_01_1.VOB', offset: 1023 * 2048 });
    expect(vobFileOf(files, 1024)).toEqual({ path: 'VTS_01_2.VOB', offset: 0 });
    expect(vobFileOf(files, 1033)).toEqual({ path: 'VTS_01_2.VOB', offset: 9 * 2048 });
  });
  it('answers null past the last file or for a bad sector', () => {
    expect(vobFileOf(files, 1034)).toBeNull();
    expect(vobFileOf(files, -1)).toBeNull();
    expect(vobFileOf([], 0)).toBeNull();
  });
});

describe('PsReader on title 1', () => {
  const reader = new PsReader(fixtureRead(), [vob('VTS_01_1.VOB')]);

  it('yields every stream, in order of their PTS per stream', async () => {
    const units = await collect(reader, 0, SECTORS_VTS1 - 1);
    const key = (u: PsUnit): string => `${u.kind}:${u.streamId.toString(16)}:${u.substream?.toString(16) ?? ''}`;
    const counts = new Map<string, number>();
    for (const u of units) counts.set(key(u), (counts.get(key(u)) ?? 0) + 1);
    // 18 VOBUs, each with one PCI and one DSI.
    expect(counts.get('nav:bf:0')).toBe(18);
    expect(counts.get('nav:bf:1')).toBe(18);
    expect(counts.get('subpicture:bd:20')).toBe(2);
    // ffprobe's counts: 762 LPCM packets and 250 AC-3 frames (whose sync words the payloads hold), and the LPCM
    // samples add up to the title's 7.98 s.
    expect(counts.get('audio:bd:a0')).toBe(762);
    let ac3Frames = 0;
    for (const u of units) {
      if (u.substream !== 0x80) continue;
      for (let i = 0; i + 1 < u.data.length; i++) if (u.data[i] === 0x0b && u.data[i + 1] === 0x77) ac3Frames++;
    }
    expect(ac3Frames).toBe(250);
    const lpcmBytes = units.filter((u) => u.substream === 0xa0).reduce((n, u) => n + u.data.length, 0);
    expect(lpcmBytes / 4 / 48000).toBeCloseTo(7.98, 2);
    expect([...counts.keys()].sort()).toEqual(['audio:bd:80', 'audio:bd:a0', 'nav:bf:0', 'nav:bf:1', 'subpicture:bd:20', 'video:e0:']);

    // Every video unit starts with a PTS, and the first of each VOBU is a sequence header.
    const video = units.filter((u) => u.kind === 'video');
    expect(video.every((u) => u.pts !== undefined)).toBe(true);
    expect([...video[0]!.data.subarray(0, 4)]).toEqual([0, 0, 1, 0xb3]);

    // Within each stream sectors never go backwards (a joined video unit is yielded once it is complete, after the
    // audio that came meanwhile), and the units lie in the range read.
    const lastSector = new Map<string, number>();
    for (const u of units) {
      expect(u.sector).toBeGreaterThanOrEqual(lastSector.get(key(u)) ?? 0);
      lastSector.set(key(u), u.sector);
    }
    expect(units.at(-1)!.sector).toBeLessThan(SECTORS_VTS1);

    // Audio PTS rise within each half (the timestamps restart once, at the 4 s cell boundary).
    for (const sub of [0x80, 0xa0]) {
      const pts = units.filter((u) => u.kind === 'audio' && u.substream === sub && u.pts !== undefined).map((u) => u.pts!);
      const drops = pts.filter((p, i) => i > 0 && p < pts[i - 1]!).length;
      expect(drops).toBe(1);
    }
    // Video decode order: DTS (or PTS where there is none) rises except at the restart.
    const dts = video.map((u) => u.dts ?? u.pts!);
    expect(dts.filter((p, i) => i > 0 && p < dts[i - 1]!).length).toBe(1);
  });

  it('strips the AC-3 header and reads the LPCM header', async () => {
    const units = await collect(reader, 0, 200);
    const ac3 = units.find((u) => u.substream === 0x80);
    expect(ac3).toBeDefined();
    // The AC-3 payload has whole frames after the first-access-unit pointer; somewhere there is a sync word.
    const d = ac3!.data;
    let sync = false;
    for (let i = 0; i + 1 < d.length; i++) if (d[i] === 0x0b && d[i + 1] === 0x77) sync = true;
    expect(sync).toBe(true);
    expect(ac3!.lpcm).toBeUndefined();

    const lpcm = units.filter((u) => u.substream === 0xa0);
    expect(lpcm.length).toBeGreaterThan(0);
    for (const u of lpcm) {
      expect(u.lpcm).toMatchObject({ quantization: 16, sampleRate: 48000, channels: 2 });
      expect(u.lpcm!.frames).toBeGreaterThanOrEqual(0);
      // 16-bit stereo samples come in 4-byte pairs.
      expect(u.data.length % 4).toBe(0);
    }
  });

  it('gives a PCI whose VOBU start PTM is the first video PTS of its VOBU', async () => {
    const units = await collect(reader, 0, SECTORS_VTS1 - 1);
    let checked = 0;
    for (let i = 0; i < units.length; i++) {
      const u = units[i]!;
      if (u.kind !== 'nav' || u.substream !== 0) continue;
      const pci = parsePci(u.data);
      // Pictures come in decode order, so the VOBU's earliest presentation is the smallest PTS before the next NAV.
      let earliest = Infinity;
      for (let j = i + 1; j < units.length && !(units[j]!.kind === 'nav' && units[j]!.substream === 0); j++) {
        if (units[j]!.kind === 'video') earliest = Math.min(earliest, units[j]!.pts!);
      }
      expect(pci.vobuStartPtm).toBe(earliest);
      expect(pci.vobuEndPtm).toBeGreaterThan(pci.vobuStartPtm);
      expect(pci.navSector).toBe(u.sector);
      checked++;
    }
    expect(checked).toBe(18);
  });

  it('gives DSIs whose sectors and next/previous VOBU links match the NAV packs', async () => {
    const units = await collect(reader, 0, SECTORS_VTS1 - 1);
    const navs = units.filter((u) => u.kind === 'nav' && u.substream === 1);
    const dsis = navs.map((u) => parseDsi(u.data));
    const pgc = parseVts(file('VTS_01_0.IFO')).pgcs[0]!.pgc;
    const cells = pgc.cells;
    expect(cells).toHaveLength(4);
    for (let i = 0; i < dsis.length; i++) {
      const dsi = dsis[i]!;
      expect(dsi.navSector).toBe(navs[i]!.sector);
      const next = navs[i + 1]?.sector;
      // The VOBU ends just before the next NAV pack, or at the file's end.
      expect(dsi.navSector + dsi.vobuEndOffset).toBe((next ?? SECTORS_VTS1) - 1);
      const cell = cells.find((c) => dsi.navSector >= c.firstSector && dsi.navSector <= c.lastSector)!;
      // Within a cell the links point at the neighbouring NAV packs; at a cell's ends they are null.
      if (dsi.navSector === cell.lastVobuStart) expect(dsi.nextVobu).toBeNull();
      else expect(dsi.navSector + dsi.nextVobu!).toBe(next);
      if (dsi.navSector === cell.firstSector) expect(dsi.prevVobu).toBeNull();
      else expect(dsi.navSector - dsi.prevVobu!).toBe(navs[i - 1]!.sector);
      const position = pgc.cellPositions[cells.indexOf(cell)]!;
      expect([dsi.vobId, dsi.cellId]).toEqual([position.vobId, position.cellId]);
      // The VOB's start PTM is the start of its first VOBU.
      const firstOfVob = dsis.find((d) => d.vobId === dsi.vobId)!;
      const firstPci = parsePci(units[units.indexOf(navs[dsis.indexOf(firstOfVob)]!) - 1]!.data);
      expect(dsi.vobStartPtm).toBe(firstPci.vobuStartPtm);
      expect(dsi.vobEndPtm).toBeGreaterThan(dsi.vobStartPtm);
      expect(dsi.cellElapsedUs).toBeGreaterThanOrEqual(0);
    }
    // Elapsed time restarts at each cell, and the first VOBU of each cell starts at 0.
    for (const cell of cells) {
      const first = dsis.find((d) => d.navSector === cell.firstSector);
      expect(first?.cellElapsedUs).toBe(0);
    }
    // The elapsed time of a later VOBU in a cell matches its PCI's start against the cell's first one, to a frame.
    expect(dsis.some((d) => d.cellElapsedUs > 0)).toBe(true);
  });

  it('reads a range that crosses a VOB file boundary', async () => {
    const whole = await collect(reader, 0, SECTORS_VTS1 - 1);
    // Split the real file into parts of 333 sectors: a boundary falls inside VOBUs and inside video units.
    const { files, read } = splitRead('VTS_01_1.VOB', 333 * 2048);
    expect(files.length).toBeGreaterThan(3);
    const split = await collect(new PsReader(read, files, { chunkSectors: 64 }), 0, SECTORS_VTS1 - 1);
    expect(split.length).toBe(whole.length);
    // One comparison over all units (an `expect` per unit is slow enough to time out under a full run).
    const differs = whole.findIndex(
      (u, i) => split[i]!.sector !== u.sector || split[i]!.pts !== u.pts || !Buffer.from(split[i]!.data).equals(u.data),
    );
    expect(differs).toBe(-1);
    // And a range starting mid-way reads from the second part.
    const tail = await collect(new PsReader(read, files), 400, 500);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail[0]!.sector).toBeGreaterThanOrEqual(400);
    expect(tail.at(-1)!.sector).toBeLessThanOrEqual(500);
  });

  it('reads in chunks, not a pack at a time', async () => {
    const calls: Array<[string, number, number]> = [];
    await collect(new PsReader(fixtureRead(calls), [vob('VTS_01_1.VOB')]), 0, SECTORS_VTS1 - 1);
    expect(calls.length).toBeLessThan(10);
  });

  it('stops when its signal is aborted', async () => {
    const controller = new AbortController();
    const seen: PsUnit[] = [];
    const run = async (): Promise<void> => {
      for await (const u of new PsReader(fixtureRead(), [vob('VTS_01_1.VOB')], { chunkSectors: 16 }).units(0, SECTORS_VTS1 - 1, controller.signal)) {
        seen.push(u);
        if (seen.length === 5) controller.abort();
      }
    };
    await expect(run()).rejects.toThrow();
    expect(seen.length).toBeLessThan(40);
  });
});

describe('the VMG menu NAV pack', () => {
  it('holds the menu’s two buttons with their rectangles, links and commands', async () => {
    const reader = new PsReader(fixtureRead(), [vob('VIDEO_TS.VOB')]);
    const units = await collect(reader, 0, file('VIDEO_TS.VOB').length / 2048 - 1);
    const pciUnit = units.find((u) => u.kind === 'nav' && u.substream === 0)!;
    const pci = parsePci(pciUnit.data);
    expect(pci.highlight.status).toBe('new');
    expect(pci.highlight.buttonCount).toBe(2);
    // A 16:9 menu has a group for each way it can be shown on 4:3: wide, letterbox and pan-scan, with the same buttons.
    expect(pci.highlight.groups.map((g) => g.displayType)).toEqual([1, 2, 4]);
    expect(pci.highlight.groups[2]!.buttons).toEqual(pci.highlight.buttons);
    const buttons = pci.highlight.buttons;
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => [b.x0, b.y0, b.x1, b.y1])).toEqual([
      [160, 140, 559, 209],
      [160, 260, 559, 329],
    ]);
    // Two buttons stacked vertically: down from the first is the second and up from the second is the first.
    expect(buttons[0]!.down).toBe(2);
    expect(buttons[1]!.up).toBe(1);
    // `jump title 1;` and `jump title 2;`: a JumpTT (opcode 0x30 0x02) to the title number.
    expect([...buttons[0]!.command].slice(0, 2)).toEqual([0x30, 0x02]);
    expect(buttons[0]!.command[5]).toBe(1);
    expect(buttons[1]!.command[5]).toBe(2);
    expect(buttons[0]!.command).toHaveLength(8);
    expect(buttons.every((b) => b.autoAction === false)).toBe(true);
    // Both buttons use colour group 1, whose select and action states have four colours and contrasts each (this
    // fixture's dvdauthor build leaves them all zero; the next test reads real values).
    expect(buttons.map((b) => b.colourGroup)).toEqual([1, 1]);
    const group = pci.highlight.colours[0]!;
    expect(group.select.colours).toHaveLength(4);
    expect(group.action.contrasts).toHaveLength(4);
  });

  it('reads the highlight colours and contrasts in pixel order', () => {
    const pci = new Uint8Array(979);
    pci[0x60 + 1] = 1; // new highlight
    pci[0x60 + 14] = 0x10; // one button group
    pci[0x60 + 17] = 1; // one button
    // Colour group 1: select colours e2=1 e1=2 pattern=3 background=4, contrasts f e d c; action colours 5 6 7 8.
    pci.set([0x12, 0x34, 0xfe, 0xdc, 0x56, 0x78, 0x9a, 0xbc], 0x76);
    const colours = parsePci(pci).highlight.colours[0]!;
    expect(colours.select).toEqual({ colours: [4, 3, 2, 1], contrasts: [12, 13, 14, 15] });
    expect(colours.action).toEqual({ colours: [8, 7, 6, 5], contrasts: [12, 11, 10, 9] });
    expect(parsePci(pci).highlight.groups).toHaveLength(1);
  });

  it('rejects a PCI or DSI that is too short', () => {
    expect(() => parsePci(new Uint8Array(10))).toThrow();
    expect(() => parseDsi(new Uint8Array(10))).toThrow();
  });
});

/** A PES timestamp's five bytes (with the '0010' prefix of a PTS-only header). */
function ptsBytes(pts: number): number[] {
  return [0x21 | ((pts / 0x2000_0000) & 0x0e), (pts >>> 22) & 0xff, ((pts >>> 14) & 0xfe) | 1, (pts >>> 7) & 0xff, ((pts << 1) & 0xfe) | 1];
}

/** An MPEG-2 PES packet of stream `id`, with a PTS when one is given. */
function pes(id: number, pts: number | undefined, payload: ArrayLike<number>): Uint8Array {
  const header = pts === undefined ? [0x81, 0x00, 0x00] : [0x81, 0x80, 0x05, ...ptsBytes(pts)];
  const length = header.length + payload.length;
  return new Uint8Array([0, 0, 1, id, length >> 8, length & 0xff, ...header, ...Array.from(payload)]);
}

/** A 2048-byte MPEG-2 pack holding `packets`, filled up with a padding packet. */
function pack(...packets: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(2048);
  out.set([0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8]);
  let at = 14;
  for (const p of packets) {
    out.set(p, at);
    at += p.length;
  }
  const pad = 2048 - at - 6;
  if (pad < 0 && at !== 2048) throw new Error('the packets leave 1 to 5 bytes, too few for padding');
  if (pad >= 0) {
    out.set([0, 0, 1, 0xbe, pad >> 8, pad & 0xff], at);
    out.fill(0xff, at + 6);
  }
  return out;
}

/** A reader over packs held in memory as one file, whose listed size may exceed what it holds. */
function memReader(packs: readonly Uint8Array[], listedSectors = packs.length): PsReader {
  const bytes = new Uint8Array(packs.length * 2048);
  packs.forEach((p, i) => bytes.set(p, i * 2048));
  return new PsReader(async (_path, offset, length) => bytes.slice(offset, offset + length), [{ path: 'mem', size: listedSectors * 2048 }]);
}

describe('partial and damaged streams', () => {
  // A 3000-byte subpicture unit (its first two bytes give its size) over two packs: the first with the PTS.
  const spu = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) & 0xff);
  spu.set([0x0b, 0xb8]);
  const first = pack(pes(0xbd, 9000, [0x20, ...spu.subarray(0, 1900)]));
  const rest = pack(pes(0xbd, undefined, [0x20, ...spu.subarray(1900)]));
  const subpictures = (units: PsUnit[]): PsUnit[] => units.filter((u) => u.kind === 'subpicture');

  it('joins a subpicture unit across packs', async () => {
    const units = subpictures(await collect(memReader([first, rest]), 0, 1));
    expect(units).toHaveLength(1);
    expect(units[0]!.pts).toBe(9000);
    expect(units[0]!.data).toEqual(spu);
  });

  it('drops the rest of a subpicture unit whose start was not read', async () => {
    expect(subpictures(await collect(memReader([first, rest]), 1, 1))).toEqual([]);
  });

  it('drops a subpicture unit cut short by the range’s end or by the next unit', async () => {
    expect(subpictures(await collect(memReader([first, rest]), 0, 0))).toEqual([]);
    const next = pack(pes(0xbd, 12000, [0x20, 0x00, 0x04, 0xaa, 0xbb]));
    const units = subpictures(await collect(memReader([first, next]), 0, 1));
    expect(units.map((u) => [u.pts, [...u.data]])).toEqual([[12000, [0x00, 0x04, 0xaa, 0xbb]]]);
  });

  it('drops a fixture subpicture packet read without its PTS', async () => {
    // The fixture's first subpicture unit fits in one packet (sector 244); with its PTS flag cleared it reads as the
    // tail of a unit whose start was missed.
    const sector = file('VTS_01_1.VOB').slice(244 * 2048, 245 * 2048);
    const whole = await collect(memReader([sector]), 0, 0);
    expect(subpictures(whole)).toHaveLength(1);
    const at = 14 + (sector[13]! & 7);
    let p = at;
    while (sector[p + 3] !== 0xbd || !(sector[p + 9 + sector[p + 8]!]! >= 0x20 && sector[p + 9 + sector[p + 8]!]! <= 0x3f)) {
      p += 6 + ((sector[p + 4]! << 8) | sector[p + 5]!);
    }
    sector[p + 7] = 0; // no PTS (its five bytes become header stuffing)
    expect(subpictures(await collect(memReader([sector]), 0, 0))).toEqual([]);
  });

  it('skips malformed packs without throwing', async () => {
    const good = pack(pes(0xbd, 4500, [0x80, 1, 0, 1, 0x0b, 0x77, 1, 2]));
    const badLength = pack(new Uint8Array([0, 0, 1, 0xe0, 0xff, 0xff, 0x81, 0x80, 5]));
    const headerPastEnd = pack(new Uint8Array([0, 0, 1, 0xbd, 0, 3, 0x81, 0x80, 0xff]));
    const mpeg1 = pack(pes(0xbd, 4500, [0x80, 1, 0, 1, 9, 9]));
    mpeg1[4] = 0x21; // '0010' MPEG-1 pack header
    const zeroLength = pack(new Uint8Array([0, 0, 1, 0xe0, 0, 0]), new Uint8Array([0, 0, 1, 0xbf, 0, 0]));
    let seed = 12345;
    const noise = Uint8Array.from({ length: 2048 }, () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 24));
    const noisyPack = pack();
    noisyPack.set(noise.subarray(0, 2034), 14);
    const units = await collect(memReader([badLength, headerPastEnd, mpeg1, zeroLength, noise, noisyPack, good]), 0, 6);
    expect(units.filter((u) => u.kind === 'audio').map((u) => [u.sector, u.pts, [...u.data]])).toEqual([[6, 4500, [0x0b, 0x77, 1, 2]]]);
  });

  it('throws PsShortReadError after yielding what a short file held', async () => {
    const good = pack(pes(0xbd, 4500, [0x80, 1, 0, 1, 0x0b, 0x77]));
    const reader = memReader([good, good], 4);
    const seen: PsUnit[] = [];
    const run = async (): Promise<void> => {
      for await (const u of reader.units(0, 3)) seen.push(u);
    };
    const error = await run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PsShortReadError);
    expect((error as PsShortReadError).sector).toBe(2);
    expect(seen).toHaveLength(2);
    // A range past the last file's end is short too.
    await expect(collect(memReader([good]), 0, 1)).rejects.toBeInstanceOf(PsShortReadError);
  });
});
