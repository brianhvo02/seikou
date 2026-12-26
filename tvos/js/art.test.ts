// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { artAddress } from './art';
import { fakeHost } from './fake-host';
import { artId } from './fixtures/titles';
import { makeNasClient } from './nas-host';

const BASE = 'https://nas.invalid/bluray/api/';

describe('a picture’s address', () => {
  it('is the NAS client’s own, with the session token', async () => {
    const fetch = (async (url: string) =>
      url.endsWith('session/challenge')
        ? Response.json({ challenge: 'c' })
        : Response.json({ token: 'token-1', expiresAt: 1_800_000_000_000 + 3_600_000 })) as typeof globalThis.fetch;
    const fh = fakeHost({ fetch });
    const { handle } = fh.host.keys.make();
    fh.kept.set('pairing', JSON.stringify({ base: BASE, deviceId: 'device-1', deviceName: 'Bedroom TV', owner: false, key: { handle } }));
    const nas = makeNasClient(fh.host, undefined);
    for (const size of ['small', 'large'] as const) {
      expect(await artAddress(nas, artId(1), size)).toBe(`${BASE}art/${artId(1)}?size=${size}&t=token-1`);
      expect(await artAddress(nas, artId(1), size)).toBe(await nas.artUrl(artId(1), size));
    }
  });
});
