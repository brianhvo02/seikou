// SPDX-License-Identifier: LGPL-3.0-or-later
// The owner's DVD IFO samples (gitignored), each checked against the facts its README.json records.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dvdPlaylists, openDvd } from '@seikou/dvd';

const ROOT = fileURLToPath(new URL('../../fixtures/local/dvd-ifo', import.meta.url));
const README = join(ROOT, 'README.json');

interface SampleVts {
  coding: string;
  system: string;
  aspect: string;
  res: string;
  audio: string[];
  subs: number;
  pgcs: number;
  vts_menu: boolean;
}
interface Sample {
  titles: number;
  max_angles: number;
  max_chapters: number;
  vmg_menu: boolean;
  nvts: number;
  vts: SampleVts[];
}

const samples: Record<string, Sample> = existsSync(README) ? (JSON.parse(readFileSync(README, 'utf8')) as Record<string, Sample>) : {};
const AUDIO_NAMES: Record<string, string> = { ac3: 'AC3', lpcm: 'LPCM', dts: 'DTS', mpeg1: 'MPEG-1', mpeg2ext: 'MPEG-2', sdds: 'SDDS' };

describe.skipIf(!existsSync(README))('local DVD IFO samples', () => {
  for (const [name, facts] of Object.entries(samples)) {
    it(name, async () => {
      const dvd = await openDvd(async (path) => new Uint8Array(readFileSync(join(ROOT, name, path.replace(/^VIDEO_TS\//, '')))));
      expect(dvd.vmg.titleSetCount).toBe(facts.nvts);
      expect(dvd.vmg.titles).toHaveLength(facts.titles);
      expect(Math.max(...dvd.vmg.titles.map((t) => t.angleCount))).toBe(facts.max_angles);
      expect(Math.max(...dvd.vmg.titles.map((t) => t.chapterCount))).toBe(facts.max_chapters);
      expect(dvd.vmg.menuUnits.length > 0).toBe(facts.vmg_menu);
      expect(dvd.titleSets).toHaveLength(facts.nvts);
      expect(dvd.warnings ?? [], 'damaged title sets').toEqual([]);
      // Every title is a playlist with a chapter per PTT, the longest listed first; the menus and first play are
      // playlists too, under ids of their own, and the summaries list the titles only.
      const { playlists, summaries } = dvdPlaylists(dvd);
      const titles = [...playlists.keys()].filter((id) => /^T\d{2,}$/.test(id));
      expect(titles, 'title playlists').toHaveLength(facts.titles);
      expect(summaries.map((s) => s.id).sort()).toEqual(titles.sort());
      expect(summaries.every((s) => s.playable && s.durationUs > 0)).toBe(true);
      dvd.vmg.titles.forEach((title, t) => {
        const id = `T${String(t + 1).padStart(2, '0')}`;
        expect(playlists.get(id)?.marks.length, `${id} chapters`).toBe(dvd.titleSets[title.vtsNumber - 1]!.titles[title.vtsTitleNumber - 1]!.length);
      });
      expect(summaries.map((s) => s.durationUs)).toEqual(summaries.map((s) => s.durationUs).sort((a, b) => b - a));
      dvd.titleSets.forEach((vts, i) => {
        const want = facts.vts[i]!;
        if (!vts) throw new Error(`VTS ${i + 1} is missing`);
        const video = vts.attributes.video;
        expect(video.coding === 'mpeg2' ? 'MPEG-2' : 'MPEG-1', `VTS ${i + 1} coding`).toBe(want.coding);
        expect(video.system.toUpperCase(), `VTS ${i + 1} system`).toBe(want.system);
        expect(video.aspect, `VTS ${i + 1} aspect`).toBe(want.aspect);
        expect(String(video.width), `VTS ${i + 1} width`).toBe(want.res);
        expect(vts.attributes.audio.map((a) => AUDIO_NAMES[a.coding] ?? a.coding), `VTS ${i + 1} audio`).toEqual(want.audio);
        expect(vts.attributes.subpictures, `VTS ${i + 1} subpictures`).toHaveLength(want.subs);
        expect(vts.pgcs, `VTS ${i + 1} PGCs`).toHaveLength(want.pgcs);
        expect(vts.menuUnits.length > 0, `VTS ${i + 1} menu`).toBe(want.vts_menu);
        // Every title's chapters point at PGCs and programs that exist.
        for (const ptts of vts.titles) {
          for (const { pgcn, pgn } of ptts) {
            const pgc = vts.pgcs[pgcn - 1]?.pgc;
            expect(pgc, `VTS ${i + 1} PGC ${pgcn}`).toBeDefined();
            expect(pgn).toBeLessThanOrEqual(pgc!.programs.length);
          }
        }
      });
    });
  }
});
