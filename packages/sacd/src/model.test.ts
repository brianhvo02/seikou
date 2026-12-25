// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildArea, buildImage, buildMaster, buildText, type AreaSpec } from '../../../tests/helpers/sacd-builders';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { CodingType } from '@seikou/bdmv/stream-types';
import { SacdParseError } from './error';
import { albumTimeToFrame, frameToAlbumTime, openSacd, sacdPlaylists } from './model';

const tracks = (shift = 0, titles = true): AreaSpec['tracks'] => [
  { startFrame: 150 + shift, frames: 3000, startSector: 700, title: titles ? 'Lantern Road' : null },
  { startFrame: 3300 + shift, frames: 4000, startSector: 3000, title: titles ? 'Starfall Wanderer' : null },
  { startFrame: 7500 + shift, frames: 1000, startSector: 6000, title: null },
];
const stereo = (patch: Partial<AreaSpec> = {}): AreaSpec => ({
  kind: 'stereo', frameFormat: 2, channels: 2, frames: 8600, soundStart: 552, soundEnd: 9000, tracks: tracks(), ...patch,
});
const multi = (patch: Partial<AreaSpec> = {}): AreaSpec => ({
  kind: 'multichannel', frameFormat: 0, channels: 6, frames: 8600, soundStart: 9100, soundEnd: 12000, tracks: tracks(), ...patch,
});

function image(areas: { stereo?: AreaSpec; multi?: AreaSpec }, sectors = 12100): { bytes: Uint8Array; source: ByteSource } {
  const parts = new Map<number, Uint8Array>([[511, buildText({ albumTitle: 'Lantern Road' })]]);
  const refs: { stereo?: { table: number; copy: number; sectors: number }; multichannel?: { table: number; copy: number; sectors: number } } = {};
  if (areas.stereo) {
    const t = buildArea(areas.stereo);
    parts.set(544, t);
    parts.set(9001, t);
    refs.stereo = { table: 544, copy: 9001, sectors: 8 };
  }
  if (areas.multi) {
    const t = buildArea(areas.multi);
    parts.set(560, t);
    parts.set(12001, t);
    refs.multichannel = { table: 560, copy: 12001, sectors: 8 };
  }
  parts.set(510, buildMaster(refs));
  const bytes = buildImage(sectors, parts);
  return {
    bytes,
    source: {
      exists: () => true,
      size: () => bytes.length,
      list: () => ['disc.iso'],
      read: async (_p, o, l) => bytes.subarray(o, Math.min(bytes.length, o + l)),
    },
  };
}

describe('openSacd', () => {
  it('reads the master, the title and the areas, stereo first', async () => {
    const disc = await openSacd(image({ stereo: stereo(), multi: multi() }).source, 'disc.iso');
    expect(disc.image).toBe('disc.iso');
    expect(disc.albumTitle).toBe('Lantern Road');
    expect(disc.areas.map((a) => a.kind)).toEqual(['stereo', 'multichannel']);
    expect(disc.master.stereo?.table).toBe(544);
    expect(disc.aligned).toBe(true);
    expect(disc.warnings).toEqual([]);
  });

  it('is not aligned with one area, or with a different track count or a start 76 frames off', async () => {
    expect((await openSacd(image({ stereo: stereo() }).source, 'd')).aligned).toBe(false);
    const fewer = multi({ tracks: tracks().slice(0, 2) });
    expect((await openSacd(image({ stereo: stereo(), multi: fewer }).source, 'd')).aligned).toBe(false);
    const off = multi({ tracks: tracks().map((t, i) => (i === 2 ? { ...t, startFrame: t.startFrame + 76 } : t)) });
    expect((await openSacd(image({ stereo: stereo(), multi: off }).source, 'd')).aligned).toBe(false);
    const near = multi({ tracks: tracks().map((t, i) => (i === 2 ? { ...t, startFrame: t.startFrame + 75 } : t)) });
    expect((await openSacd(image({ stereo: stereo(), multi: near }).source, 'd')).aligned).toBe(true);
  });

  it('compares starts relative to each area\'s first track', async () => {
    const shifted = multi({ tracks: tracks(75) });
    expect((await openSacd(image({ stereo: stereo(), multi: shifted }).source, 'd')).aligned).toBe(true);
  });

  it('says the image is cut short when an area\'s sound ends past the image', async () => {
    const { source } = image({ stereo: stereo({ soundEnd: 12500 }) });
    await expect(openSacd(source, 'd')).rejects.toMatchObject({ name: 'SacdParseError', code: 'cut-short' });
  });

  it('refuses an image with no area', async () => {
    await expect(openSacd(image({}).source, 'd')).rejects.toThrow(SacdParseError);
  });

  it('hides an area with no tracks, with a warning, and refuses an image whose only area has none', async () => {
    const disc = await openSacd(image({ stereo: stereo(), multi: multi({ tracks: [] }) }).source, 'd');
    expect(disc.areas.map((a) => a.kind)).toEqual(['stereo']);
    expect(disc.warnings).toEqual(['The multichannel area has no tracks, so it is not offered.']);
    expect(sacdPlaylists(disc).summaries.map((s) => s.audioNames)).toEqual([['Stereo']]);
    await expect(openSacd(image({ stereo: stereo({ tracks: [] }) }).source, 'd')).rejects.toMatchObject({ name: 'SacdParseError', code: 'unreadable' });
  });
});

describe('sacdPlaylists', () => {
  it('gives one stereo area one playlist: a mark a track, the time from the first track', async () => {
    const disc = await openSacd(image({ stereo: stereo() }).source, 'd');
    const { playlists, summaries } = sacdPlaylists(disc);
    expect([...playlists.keys()]).toEqual(['A01']);
    const mpls = playlists.get('A01')!;
    expect(mpls.playItems).toHaveLength(1);
    expect(mpls.marks.map((m) => m.time)).toEqual([0, 3150, 7350].map((f) => Math.round((f / 75) * 45000)));
    expect(mpls.playItems[0].outTime).toBe(Math.round(((7500 + 1000 - 150) / 75) * 45000));
    expect(mpls.playItems[0].stn.audio.map((a) => [a.codingType, a.format])).toEqual([[CodingType.SACD_DSD, 3]]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ id: 'A01', durationUs: Math.round(((7500 + 1000 - 150) * 1e6) / 75), chapterCount: 3, playable: true, looped: false });
    expect(summaries[0].chapterNames).toEqual(['Lantern Road', 'Starfall Wanderer', 'Track 3']);
    expect(summaries[0].audioNames).toEqual(['Stereo']);
  });

  it('puts two aligned areas in one playlist with an audio stream each', async () => {
    const disc = await openSacd(image({ stereo: stereo(), multi: multi() }).source, 'd');
    const { playlists, summaries } = sacdPlaylists(disc);
    expect([...playlists.keys()]).toEqual(['A01']);
    const audio = playlists.get('A01')!.playItems[0].stn.audio;
    expect(audio.map((a) => [a.codingType, a.format])).toEqual([[CodingType.SACD_DSD, 3], [CodingType.SACD_DST, 6]]);
    expect(new Set(audio.map((a) => a.pid)).size).toBe(2);
    expect(summaries[0].audioNames).toEqual(['Stereo', '5.1 surround']);
  });

  it('lasts as long as the longer of two aligned areas, so neither is cut short', async () => {
    const longer = multi({ tracks: tracks().map((t, i) => (i === 2 ? { ...t, frames: 1040 } : t)) });
    for (const [a, b] of [[stereo(), longer], [stereo({ tracks: longer.tracks }), multi()]] as const) {
      const disc = await openSacd(image({ stereo: a, multi: b }).source, 'd');
      expect(disc.aligned).toBe(true);
      const { playlists, summaries } = sacdPlaylists(disc);
      expect(summaries[0].durationUs).toBe(Math.round(((7500 + 1040 - 150) * 1e6) / 75));
      expect(playlists.get('A01')!.playItems[0].outTime).toBe(Math.round(((7500 + 1040 - 150) / 75) * 45000));
    }
  });

  it('gives areas that do not align a playlist each, stereo first', async () => {
    const disc = await openSacd(image({ stereo: stereo(), multi: multi({ tracks: tracks().slice(0, 2) }) }).source, 'd');
    const { playlists, summaries } = sacdPlaylists(disc);
    expect([...playlists.keys()]).toEqual(['A01', 'A02']);
    expect(summaries.map((s) => s.name)).toEqual(['Stereo', '5.1 surround']);
    expect(playlists.get('A02')!.marks).toHaveLength(2);
    expect(playlists.get('A02')!.playItems[0].stn.audio).toHaveLength(1);
  });

  it('names untitled tracks Track n', async () => {
    const disc = await openSacd(image({ stereo: stereo({ tracks: tracks(0, false) }) }).source, 'd');
    expect(sacdPlaylists(disc).summaries[0].chapterNames).toEqual(['Track 1', 'Track 2', 'Track 3']);
  });
});

describe('album time', () => {
  it('counts from the first track\'s start at 75 frames a second', async () => {
    const disc = await openSacd(image({ stereo: stereo() }).source, 'd');
    const a = disc.areas[0];
    expect(albumTimeToFrame(a, 0)).toBe(150);
    expect(frameToAlbumTime(a, 150)).toBe(0);
    expect(albumTimeToFrame(a, 2_000_000)).toBe(300);
    expect(frameToAlbumTime(a, 300)).toBe(2_000_000);
    const end = Math.round(((7500 + 1000 - 150) * 1e6) / 75);
    expect(frameToAlbumTime(a, 8500)).toBe(end);
    expect(albumTimeToFrame(a, end)).toBe(8500);
  });
});
