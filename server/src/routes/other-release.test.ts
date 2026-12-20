// SPDX-License-Identifier: LGPL-3.0-or-later
import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { OtherReleaseLineUp, ReleasePair } from '@seikou/nas/nas-api';
import { otherReleaseRoutes } from './other-release';

const pair = (number: number, stretch = false): ReleasePair => ({
  titleId: 't1', seasonId: 's1', number, ownEdition: 'jp', otherEdition: 'us', otherLabel: 'USBD',
  own: { discId: 'aaaaaaaaaaaaaaaa', playlistId: '00001', ...(stretch ? { startS: (number - 1) * 1440, endS: number * 1440 } : {}) },
  other: { discId: 'bbbbbbbbbbbbbbbb', playlistId: String(number).padStart(5, '0') },
});

function routes(pairs: ReleasePair[], states: OtherReleaseLineUp[]) {
  const ask = vi.fn();
  const service = { pairsFor: vi.fn((discId: string, playlistId: string) => (discId === 'aaaaaaaaaaaaaaaa' && playlistId === '00001' ? pairs : [])), state: vi.fn(async (p: ReleasePair) => states[pairs.indexOf(p)]!), ask };
  const handler = otherReleaseRoutes({ service, discKey: (id) => (id === 'bbbbbbbbbbbbbbbb' ? 'f.' + 'B'.repeat(32) : null) });
  const call = async (path: string, method = 'GET') => handler({ method } as IncomingMessage, new URL(`http://nas${path}`));
  return { call, ask, service };
}
const body = (r: { body?: unknown } | null): unknown => JSON.parse(String(r!.body));

describe('GET discs/<id>/other-release', () => {
  it('answers each episode of the playlist with the other side and where its line-up stands', async () => {
    const { call, ask } = routes([pair(1, true), pair(2, true), pair(3, true)], [
      { state: 'ready', offsetFrames: 72, fpsNum: 24000, fpsDen: 1001 },
      { state: 'refused', code: 'differs', atMs: 61_000 },
      { state: 'refused', code: 'no-match' },
    ]);
    const r = await call('/api/discs/aaaaaaaaaaaaaaaa/other-release?playlist=00001');
    expect(r!.status).toBe(200);
    expect(r!.headers!['Cache-Control']).toBe('no-store');
    expect(body(r)).toEqual({
      episodes: [
        { number: 1, startS: 0, endS: 1440, other: { discKey: 'f.' + 'B'.repeat(32), discId: 'bbbbbbbbbbbbbbbb', playlistId: '00001', label: 'USBD' }, lineUp: { state: 'ready', offsetFrames: 72, fpsNum: 24000, fpsDen: 1001 } },
        { number: 2, startS: 1440, endS: 2880, other: { discKey: 'f.' + 'B'.repeat(32), discId: 'bbbbbbbbbbbbbbbb', playlistId: '00002', label: 'USBD' }, lineUp: { state: 'refused', code: 'differs', atMs: 61_000 } },
        { number: 3, startS: 2880, endS: 4320, other: { discKey: 'f.' + 'B'.repeat(32), discId: 'bbbbbbbbbbbbbbbb', playlistId: '00003', label: 'USBD' }, lineUp: { state: 'refused', code: 'no-match' } },
      ],
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks for a pending pair, once for each', async () => {
    const pairs = [pair(1)];
    const { call, ask } = routes(pairs, [{ state: 'pending' }]);
    const r = await call('/api/discs/aaaaaaaaaaaaaaaa/other-release?playlist=00001');
    expect((body(r) as { episodes: { lineUp: unknown }[] }).episodes[0]!.lineUp).toEqual({ state: 'pending' });
    expect(ask.mock.calls).toEqual([[pairs[0]]]);
  });

  it('answers no episodes for a playlist with no pair, a disc nobody knows, a missing or odd playlist id', async () => {
    const { call } = routes([pair(1)], [{ state: 'pending' }]);
    for (const path of ['/api/discs/aaaaaaaaaaaaaaaa/other-release?playlist=00002', '/api/discs/cccccccccccccccc/other-release?playlist=00001', '/api/discs/aaaaaaaaaaaaaaaa/other-release', '/api/discs/aaaaaaaaaaaaaaaa/other-release?playlist=../x']) {
      const r = await call(path);
      expect([path, r!.status, body(r)]).toEqual([path, 200, { episodes: [] }]);
    }
  });

  it('leaves out an episode whose other disc the library no longer has', async () => {
    const gone: ReleasePair = { ...pair(1), other: { discId: 'dddddddddddddddd', playlistId: '00001' } };
    const { call } = routes([gone], [{ state: 'pending' }]);
    expect(body(await call('/api/discs/aaaaaaaaaaaaaaaa/other-release?playlist=00001'))).toEqual({ episodes: [] });
  });

  it('is not its route for other paths and methods', async () => {
    const { call } = routes([], []);
    expect(await call('/api/discs/aaaaaaaaaaaaaaaa/manifest')).toBeNull();
    expect(await call('/api/discs/aaaaaaaaaaaaaaaa/other-release?playlist=00001', 'POST')).toBeNull();
  });
});
