// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { fixtureDiscFiles } from '../../../tests/helpers/fixture-disc';
import { memorySource } from '../../../tests/helpers/vcd-builders';
import { vcdPlaylists } from './model';
import { openVcd } from './open-vcd';
import { VcdStreamReader } from './stream';

describe('the synthetic Video CD (fixtures/synthetic/disc-vcd)', async () => {
  const disc = await openVcd(memorySource(fixtureDiscFiles('disc-vcd')));

  it('opens as a Video CD 1.1 with two playable tracks and nothing to warn about', () => {
    expect(disc.kind).toBe('vcd');
    expect(disc.version).toBe('Video CD 1.1');
    expect(disc.playbackControl).toBe(false);
    expect(disc.warnings).toEqual([]);
    expect(disc.tracks.map((t) => [t.number, t.playable, t.sectors, t.durationUs, t.constantRate])).toEqual([
      [2, true, 300, 4_000_000, true],
      [3, true, 450, 6_000_000, true],
    ]);
  });

  it('knows each track\'s picture and sound', () => {
    const [second, third] = disc.tracks;
    expect(second!.video).toMatchObject({ codingType: 0x01, width: 352, height: 240, interlaced: false });
    expect(second!.audio).toEqual([{ streamId: 0xc0, codingType: 0x03, channels: 2, sampleRate: 44_100 }]);
    expect(third!.audio.map((a) => a.streamId)).toEqual([0xc0, 0xc1]);
    expect(second!.firstScr).toBe(36_000);
    expect(vcdPlaylists(disc).playlists.get('T02')!.playItems[0]!.stn.video[0]!.format).toBe(3);
  });

  it('lists the third track\'s three entry points as marks', () => {
    const times = disc.tracks[1]!.entries.map((e) => e.timeUs);
    expect(times).toHaveLength(3);
    expect(times[0]).toBe(0);
    expect(Math.abs(times[1]! - 2_000_000)).toBeLessThan(300_000);
    expect(Math.abs(times[2]! - 4_000_000)).toBeLessThan(300_000);
    const { summaries } = vcdPlaylists(disc);
    expect(summaries.map((s) => [s.id, s.playable, Math.round(s.durationUs / 1000)])).toEqual([
      ['T02', true, 4000],
      ['T03', true, 6000],
    ]);
  });

  it('starts a picture with a sequence header at every entry point', async () => {
    const track = disc.tracks[1]!;
    for (const entry of track.entries) {
      const packets = new VcdStreamReader().push(await disc.read(track.number, entry.sector, 40), entry.sector);
      const first = packets.find((p) => p.kind === 'video')!;
      expect([...first.data.subarray(0, 4)]).toEqual([0, 0, 1, 0xb3]);
      expect(first.pts).not.toBeNull();
    }
  });
});

describe('the synthetic Super Video CD (fixtures/synthetic/disc-svcd)', async () => {
  const disc = await openVcd(memorySource(fixtureDiscFiles('disc-svcd')));

  it('opens as a Super Video CD with one MPEG-2 track that is not constant rate', () => {
    expect(disc.kind).toBe('svcd');
    expect(disc.tracks).toHaveLength(1);
    const track = disc.tracks[0]!;
    expect(track).toMatchObject({ number: 2, playable: true, constantRate: false });
    expect(track.video).toMatchObject({ codingType: 0x02, width: 480, height: 480, interlaced: true });
    expect(track.audio).toEqual([{ streamId: 0xc0, codingType: 0x03, channels: 2, sampleRate: 44_100 }]);
    expect(Math.abs(track.durationUs - 3_000_000)).toBeLessThan(150_000);
    // the stream table says so too: the player deinterlaces what it names interlaced
    expect(vcdPlaylists(disc).playlists.get('T02')!.playItems[0]!.stn.video[0]!.format).toBe(1);
  });
});
