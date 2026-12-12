// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { withFormats } from '@seikou/nas/disc-formats';
import { hideUnannounced } from './hidden-formats';
import type { Handler } from './http';

// Every name here is made up.

const whole = [{ number: 1, discId: 'a', playlistId: '00001' }];
const parts = [{ number: 1, discId: 'b', playlistId: '00003', startS: 0, endS: 1440 }, { number: 2, discId: 'b', playlistId: '00003', startS: 1440, endS: 2880 }];
const body = { seasons: [{ id: 's1', episodes: whole, editions: [] }, { id: 's2', episodes: parts, discs: [{ copies: [{ discId: 'b' }] }] }] };
const answer: Handler = async () => ({ status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const ask = async (path: string): Promise<typeof body> => {
  const url = new URL(path, 'http://nas.test');
  const res = await hideUnannounced({ disc: () => ({}) }, [answer])(new Request(url) as never, url);
  return JSON.parse(res!.body as string) as typeof body;
};

describe('episode lists made of the parts of a play-all', () => {
  it('reach a client that says it plays them', async () => {
    expect(await ask(withFormats('/api/titles/x'))).toEqual(body);
  });

  it('are kept from a client that does not, as a season whose episodes are not known', async () => {
    for (const path of ['/api/titles/x', '/api/titles/x?formats=hddvd,vcd,svcd']) {
      const got = await ask(path);
      expect(got.seasons[0]!.episodes).toEqual(whole);
      expect(got.seasons[1]!.episodes).toBeNull();
      expect(got.seasons[1]!.discs).toEqual(body.seasons[1]!.discs);
    }
  });
});
