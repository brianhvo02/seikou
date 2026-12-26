// SPDX-License-Identifier: LGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeAvc, avcIsInterlaced } from '@seikou/bdmv/codecs/h264';
import { metricsFromCounts } from '@seikou/engine/deinterlace/gl-backend';
import { frameMetrics, type Plane } from '@seikou/engine/deinterlace/metrics-cpu';
import type { DeinterlaceFixture } from '../tools/make-deinterlace-fixture';
import { recordedUnits } from './unit-harness';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (name: string): Buffer<ArrayBuffer> => readFileSync(`${root}tvos/app/Tests/deinterlace-fixture.${name}`);

describe('the made frames', () => {
  it('are what the tool writes now', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tvos/tools/make-deinterlace-fixture.ts', '--check'], { cwd: root, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('count what the engine measures', () => {
    const fixture = JSON.parse(read('json').toString()) as DeinterlaceFixture;
    const { width, height } = fixture;
    const bytes = new Uint8Array(read('bin'));
    const luma = (frame: number): Plane => ({ width, height, stride: width, data: bytes.subarray((frame * width * height * 3) / 2, ((frame * 3) / 2 + 1) * width * height) });
    expect(fixture.measures).toHaveLength(4);
    for (const m of fixture.measures) {
      for (const fieldOrder of ['tff', 'bff'] as const) {
        expect(metricsFromCounts(Uint32Array.from(m.counts), { prev: m.prev !== m.cur, next: m.next !== m.cur, fieldOrder }, 136 * 72))
          .toEqual(frameMetrics(m.prev !== m.cur ? luma(m.prev) : null, luma(m.cur), m.next !== m.cur ? luma(m.next) : null, fieldOrder));
      }
    }
  });

  it('comb', () => {
    const fixture = JSON.parse(read('json').toString()) as DeinterlaceFixture;
    const [woven, topPrev, bottomPrev] = fixture.measures[2]!.counts;
    expect(woven).toBeGreaterThan(100);
    expect(topPrev).not.toBe(bottomPrev);
  });
});

describe('recordedUnits', () => {
  it('records the units a playlist gives the decoder', async () => {
    const units = await recordedUnits('disc-interlaced', '00000', 8);
    expect(units.map((u) => u.key)).toEqual([true, false, false, false, false, false, false, false]);
    expect(avcIsInterlaced(analyzeAvc(units[0]!.data).sps!)).toBe(true);
    expect(units.every((u) => !u.hevc)).toBe(true);
  });
});
