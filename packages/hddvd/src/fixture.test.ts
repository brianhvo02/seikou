// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { H264AccessUnitSplitter } from '@seikou/bdmv/codecs/h264-access-units';
import { fixtureDiscFiles } from '../../../tests/helpers/fixture-disc';
import { syntheticSource } from '../../../tests/helpers/synthetic-disc';
import { EvoReader, type EvoPacket } from './evo';
import { hddvdNames, hddvdPlaylists } from './model';
import { openHdDvd } from './open-hddvd';
import { decodeSubpicture, SubpictureAssembler } from './subpicture';
import { unitAt } from './tmap';

describe('the synthetic HD DVD (fixtures/synthetic/disc-hddvd)', async () => {
  const files = fixtureDiscFiles('disc-hddvd');
  const disc = await openHdDvd(syntheticSource(files));
  const packets = (name: string): EvoPacket[] => new EvoReader().push(files.get(`HVDVD_TS/${name}.EVO`)!, 0);

  it('opens with both titles playable and nothing to warn about', () => {
    expect(disc.warnings).toEqual([]);
    const { summaries } = hddvdPlaylists(disc);
    expect(summaries.map((s) => [s.id, s.playable, Math.round(s.durationUs / 1000)])).toEqual([
      ['T01', true, 8008],
      ['T02', true, 3003],
    ]);
    expect(hddvdNames(disc, 'T01')).toMatchObject({ title: 'Starfall Wanderer', chapters: ['Departure', 'The Long Dark', 'Landfall'], audio: ['Stereo', 'Surround'], subtitles: ['Captions'] });
    expect(hddvdNames(disc, 'T02')?.title).toBe('Lantern Road');
  });

  it('joins the feature seamlessly: the second clip starts where the first ends', () => {
    const [first, second] = [disc.clips.get('FEATURE_1')!, disc.clips.get('FEATURE_2')!];
    expect(second.startPts - first.startPts).toBe(120 * 3003);
    expect(first.timeMap.durationUs).toBe(4_004_000);
  });

  it('starts every unit of every clip with a navigation pack where the time map says', () => {
    for (const clip of disc.clips.values()) {
      const navs = packets(clip.id).filter((p) => p.kind === 'nav');
      expect(navs.map((n) => n.pack)).toEqual(clip.timeMap.units.map((u) => u.pack));
      for (const nav of navs) {
        if (nav.kind !== 'nav') continue;
        const unit = clip.timeMap.units[unitAt(clip.timeMap, nav.pack)]!;
        expect(nav.packs).toBe(unit.packs);
        expect(nav.startPts - clip.startPts).toBe((unit.startUs * 9) / 100);
      }
    }
  });

  it('carries 120 AVC pictures a clip, a key picture every 15, and 90 MPEG-2 pictures in the extra', () => {
    const splitter = new H264AccessUnitSplitter();
    const units = packets('FEATURE_1').flatMap((p) => (p.kind === 'video' ? splitter.push(p.data, p.pts, p.dts) : []));
    units.push(...splitter.flush());
    expect(units).toHaveLength(120);
    expect(units.flatMap((u, i) => (u.key ? [i] : []))).toEqual([0, 15, 30, 45, 60, 75, 90, 105]);
    const extra = packets('EXTRA').filter((p) => p.kind === 'video');
    expect(extra.every((p) => p.kind === 'video' && p.codec === 'mpeg2')).toBe(true);
    expect(extra.filter((p) => p.pts !== null)).toHaveLength(90);
  });

  it('has two audio streams and a caption in each feature clip, 200 then 120 pixels wide', () => {
    const widths: number[] = [];
    for (const name of ['FEATURE_1', 'FEATURE_2']) {
      const all = packets(name);
      expect([...new Set(all.flatMap((p) => (p.kind === 'audio' ? [p.subId] : [])))].sort()).toEqual([0xc0, 0xc1]);
      const assembler = new SubpictureAssembler();
      for (const p of all) {
        if (p.kind !== 'subpicture') continue;
        const done = assembler.push(p.data, p.pts);
        if (done) widths.push(decodeSubpicture(done.unit)!.width);
      }
    }
    expect(widths).toEqual([200, 120]);
  });
});
