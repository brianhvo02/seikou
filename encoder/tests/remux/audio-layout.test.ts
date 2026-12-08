// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AudioFramer, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { loadPlaylist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { copyAudio, readAudioLayout } from '../../src/remux/audio-copy';
import { ac3Layout, dtsLayout, eac3Layout, layoutName, lpcmLayout, trueHdLayout } from '../../src/remux/audio-layout';
import { releaseTokens } from '../../src/remux/release';
import { fx } from '../paths';

/** The first frame `kind`'s framer cuts from one of the repository's audio fixtures (`scripts/make-audio-fixtures.ts`). */
function firstFrame(file: string, kind: FramerKind): Uint8Array {
  const framer = new AudioFramer(kind);
  const bytes = readFileSync(fx(`../fixtures/synthetic/audio/${file}`));
  const [first] = [...framer.push(bytes, 0), ...framer.flush()];
  return first!.data;
}

/** An LPCM PES payload header: `assignment` and 48 kHz in the third byte, 24 bits in the fourth. */
function lpcmHeader(assignment: number): Uint8Array {
  return new Uint8Array([0x03, 0xc0, (assignment << 4) | 1, 3 << 6, 0, 0]);
}

const plan1080 = { video: { height: 1080, interlaced: false } } as unknown as EpisodePlan;

describe('audio layouts', () => {
  it('names 7.1 LPCM as FLAC7.1 from its channel assignment', () => {
    const layout = lpcmLayout(lpcmHeader(11));
    expect(layout).toEqual({ channels: 8, lfe: 1 });
    expect(releaseTokens(plan1080, { codingType: 0x80, layout }, 1).audio).toBe('FLAC7.1');
    expect(layoutName(lpcmLayout(lpcmHeader(3)))).toBe('2.0');
    expect(layoutName(lpcmLayout(lpcmHeader(9)))).toBe('5.1');
    expect(layoutName(lpcmLayout(lpcmHeader(10)))).toBe('7.0');
    expect(layoutName(lpcmLayout(lpcmHeader(4)))).toBe('3.0');
    expect(() => lpcmLayout(lpcmHeader(2))).toThrow(/assignment 2/);
  });

  it('tells AC-3 5.1 from 2.0 by the frame header', () => {
    const stereo = ac3Layout(firstFrame('tone-ac3-stereo.ac3', 'ac3'));
    const surround = ac3Layout(firstFrame('tone-ac3-51.ac3', 'ac3'));
    expect(stereo).toEqual({ channels: 2, lfe: 0 });
    expect(surround).toEqual({ channels: 6, lfe: 1 });
    expect(releaseTokens(plan1080, { codingType: 0x81, layout: stereo }, 1).audio).toBe('DD2.0');
    expect(releaseTokens(plan1080, { codingType: 0x81, layout: surround }, 1).audio).toBe('DD5.1');
  });

  it('reads DTS 5.1 from the core header', () => {
    expect(dtsLayout(firstFrame('tone-dts-51.dts', 'dts'))).toEqual({ channels: 6, lfe: 1 });
  });

  it('joins an E-AC-3 dependent substream into 7.1', () => {
    const independent = firstFrame('tone-eac3-51.eac3', 'eac3');
    expect(eac3Layout(independent)).toEqual({ channels: 6, lfe: 1 });
    // A dependent substream (strmtyp 1, 100 bytes, 2/0, bsid 16) whose chanmap names the Lrs/Rrs pair alone.
    const dependent = new Uint8Array(100);
    dependent.set([0x0b, 0x77, 0x40, 0x31, 0x34, 0x80, 0x10, 0x20, 0x00]);
    const unit = new Uint8Array(independent.length + dependent.length);
    unit.set(independent);
    unit.set(dependent, independent.length);
    const layout = eac3Layout(unit);
    expect(layout).toEqual({ channels: 8, lfe: 1 });
    expect(releaseTokens(plan1080, { codingType: 0x84, layout }, 1).audio).toBe('DDP7.1');
  });

  it('reads TrueHD 5.1 and Atmos from the major sync', () => {
    const surround = firstFrame('truehd-51.thd', 'truehd');
    expect(trueHdLayout(surround)).toEqual({ channels: 6, lfe: 1, atmos: false });
    expect(trueHdLayout(firstFrame('truehd-stereo.thd', 'truehd'))).toEqual({ channels: 2, lfe: 0, atmos: false });
    expect(trueHdLayout(firstFrame('truehd-51-96k.thd', 'truehd'))).toEqual({ channels: 6, lfe: 1, atmos: false });
    // The same major sync made a 7.1 bed with Atmos objects: the 8-channel assignment names L/R, C, LFE, Ls/Rs and
    // Lb/Rb, the stream announces four substreams, and the substream info flags the 16-channel presentation.
    const atmos = surround.slice();
    atmos[10] = atmos[10]! & 0xe0;
    atmos[11] = 0x4f;
    atmos[20] = (4 << 4) | (atmos[20]! & 0x0f);
    atmos[21] = atmos[21]! | 0x80;
    const layout = trueHdLayout(atmos);
    expect(layout).toEqual({ channels: 8, lfe: 1, atmos: true });
    expect(releaseTokens(plan1080, { codingType: 0x83, layout }, 1).audio).toBe('TrueHD7.1.Atmos');
    // Three substreams with the flag, or four without it, are no Atmos stream.
    const three = atmos.slice();
    three[20] = (3 << 4) | (three[20]! & 0x0f);
    expect(trueHdLayout(three).atmos).toBe(false);
    const unflagged = atmos.slice();
    unflagged[21] = unflagged[21]! & 0x7f;
    expect(trueHdLayout(unflagged).atmos).toBe(false);
    // A unit with no major sync has no layout to read.
    expect(() => trueHdLayout(surround.slice(0, 4))).toThrow(/major sync/);
  });
});

describe('readAudioLayout', () => {
  async function disc3Plan(): Promise<EpisodePlan> {
    const playlist = await loadPlaylist(fx('fixtures/disc3'), '00000');
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    const pmts = await readPlaylistPmts(playlist);
    const audio = [0x1100, 0x1101, 0x1103, 0x1102].map((pid) => ({ pid, sampleRate: 48_000 }));
    return planEpisodes(playlist, probes, parseEpisodeSpec('1-2', playlist.chapters.length), audio, pmts)[0]!;
  }

  it("reads each disc3 stream's layout from the stream, and a copy's channels with it", async () => {
    const plan = await disc3Plan();
    expect(await readAudioLayout(plan, 0, 0x80)).toEqual({ channels: 2, lfe: 0 });
    for (const [i, codingType, layoutOf] of [[1, 0x81, ac3Layout], [2, 0x82, dtsLayout]] as const) {
      const layout = await readAudioLayout(plan, i, codingType);
      const copy = await copyAudio(plan, i, codingType);
      let first: Uint8Array | undefined;
      for await (const packet of copy.packets) {
        first = packet.data;
        break;
      }
      expect(layout).toEqual(layoutOf(first!));
      expect(copy.channels).toBe(layout.channels);
    }
    // The TrueHD stream's layout comes from its major sync, never from the AC-3 stream on its PID.
    expect(await readAudioLayout(plan, 3, 0x83)).toEqual({ channels: 2, lfe: 0, atmos: false });
    expect((await copyAudio(plan, 3, 0x83)).channels).toBe(2);
    await expect(readAudioLayout(plan, 0, 0x86)).rejects.toThrow(/0x86/);
  });
});
