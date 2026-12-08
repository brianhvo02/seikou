// SPDX-License-Identifier: LGPL-3.0-or-later
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MkvAudioPacket, MkvVideoPacket } from '@seikou/matroska';
import { readMkv } from '../../src/mux/mkv-file';
import { muxPlan } from '../../src/mux/plan-mux';
import type { RecordMetadata } from '../../src/subs/record';
import type { SelectedAudio } from '../../src/plan/audio-streams';
import type { EpisodePlan } from '../../src/plan/episodes';

describe('muxPlan', () => {
  it('closes the packets of sources read from the disc when writing fails', async () => {
    const out = mkdtempSync(join(tmpdir(), 'plan-mux-'));
    const closed: string[] = [];
    async function* video(): AsyncGenerator<MkvVideoPacket> {
      try {
        yield { index: 0, keyframe: true, data: new Uint8Array([1]), timeMs: 0 };
        // A negative time makes the writer throw while the packets are still open.
        yield { index: 1, keyframe: false, data: new Uint8Array([2]), timeMs: -1 };
        yield { index: 2, keyframe: false, data: new Uint8Array([3]), timeMs: 84 };
      } finally {
        closed.push('video');
      }
    }
    async function* audio(): AsyncGenerator<MkvAudioPacket> {
      try {
        for (let i = 0; i < 100; i++) yield { data: new Uint8Array([i]), timeMs: i * 32, durationNs: 32_000_000n };
      } finally {
        closed.push('audio');
      }
    }
    const plan = { index: 1, frameCount: 3, segments: [], chapters: [] } as unknown as EpisodePlan;
    const selected = [{ name: 'English', language: 'eng', isDefault: true }] as unknown as SelectedAudio[];
    const outPath = join(out, 'episode.mkv');
    const run = muxPlan(
      { plan, audio: selected, outPath, cacheDir: out },
      async () => ({
        chains: [],
        tracks: async () => ({
          video: { width: 64, height: 48, fpsNum: 24, fpsDen: 1, codecId: 'V_MPEG4/ISO/AVC', codecPrivate: new Uint8Array([1]) },
          videoPackets: video(),
          audio: [{ codecId: 'A_AC3', channels: 6, sampleRate: 48_000, packets: audio() }],
        }),
      }),
      () => {},
    );
    await expect(run).rejects.toThrow(RangeError);
    expect(closed.sort()).toEqual(['audio', 'video']);
    expect(existsSync(`${outPath}.partial`)).toBe(false);
  });

  it('names the video track defaultVideoName without a record, and the record\'s name with one', async () => {
    const out = mkdtempSync(join(tmpdir(), 'plan-mux-'));
    const plan = { index: 1, frameCount: 1, segments: [], chapters: [] } as unknown as EpisodePlan;
    const name = async (o: { defaultVideoName?: string; metadata?: RecordMetadata }): Promise<string> => {
      const outPath = join(out, 'episode.mkv');
      await muxPlan(
        { plan, audio: [], outPath, cacheDir: out, ...o },
        async () => ({
          chains: [],
          tracks: async () => ({
            video: { width: 64, height: 48, fpsNum: 24, fpsDen: 1, codecId: 'V_MPEG4/ISO/AVC', codecPrivate: new Uint8Array([1]) },
            videoPackets: (async function* () {
              yield { index: 0, keyframe: true, data: new Uint8Array([1]), timeMs: 0 };
            })(),
            audio: [],
          }),
        }),
        () => {},
      );
      return (await readMkv(outPath)).tracks[0]!.name;
    };
    expect(await name({})).toBe('');
    expect(await name({ defaultVideoName: 'Video' })).toBe('Video');
    const metadata = { title: '', video: { name: '', language: 'jpn' }, audio: [], chapters: [] } as RecordMetadata;
    expect(await name({ defaultVideoName: 'Video', metadata })).toBe('');
    expect(await name({ defaultVideoName: 'Video', metadata: { ...metadata, video: { name: 'Main', language: 'jpn' } } })).toBe('Main');
  });
});
