// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import { NAS_MESSAGES } from '../../../src/ui/nas/nas-client';
import { AppModel } from '../app-model';
import type { Screen } from '../app-model';
import { fakeHost } from '../fake-host';
import { makeNasClient } from '../nas-host';
import type { ViewState } from '../view-state';
import { PairScreen } from './pair';

const BASE = 'https://nas.invalid/bluray/api/';
const CODE = 'K7QM-4XP2-R9TD';
const RENDEZVOUS = 'https://rendezvous.invalid';

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const libraryState: ViewState = {
  screen: 'library',
  who: 'Robin',
  message: null,
  continuing: [],
  titles: [],
  letters: [],
  leads: {},
  idle: [],
  focus: null,
};

/**
 * The app over the real NAS client, with a rendezvous naming one HTTPS NAS. `redeem` answers the code; the answer waits
 * for `hold` when there is one.
 */
function setUp({ redeem, hold }: { redeem?: () => Response; hold?: Promise<void> } = {}) {
  const sent: { url: string; body: unknown }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (url === `${RENDEZVOUS}/codes/lookup`) return Response.json({ nasId: 'nas1', routes: { https: BASE } });
    if (url === `${BASE}pair/redeem`) {
      await hold;
      return redeem ? redeem() : Response.json({ deviceId: 'device-1', owner: true, personName: 'Robin' });
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  const fh = fakeHost({ fetch });
  const nas = makeNasClient(fh.host, RENDEZVOUS);
  const library = (): Screen => ({ state: () => libraryState, act: () => {} });
  const app: AppModel = new AppModel(fh.host, nas, {
    title: library,
    continue: library,
    preflight: library,
    pair: (nav) => new PairScreen(fh.host, nas, nav, library),
    library,
  });
  const redeemed = () => sent.filter((s) => s.url === `${BASE}pair/redeem`);
  return { app, fh, nas, sent, redeemed, last: () => fh.shown[fh.shown.length - 1] };
}

describe('the pair screen', () => {
  it('is busy while pairing, then gives way to the library', async () => {
    let release = () => {};
    const { app, fh, redeemed, last } = setUp({ hold: new Promise<void>((resolve) => (release = resolve)) });
    await app.start();
    await turn();
    expect(last()).toEqual({ screen: 'pair', busy: false, error: null });

    app.act({ do: 'pair', code: CODE });
    await turn();
    expect(last()).toEqual({ screen: 'pair', busy: true, error: null });

    release();
    await turn();
    expect(last()).toEqual(libraryState);
    expect(redeemed()[0].body).toMatchObject({ deviceName: 'Bedroom TV' });
    expect(fh.keyHandles()).toHaveLength(1);
    expect(fh.logged).toEqual([]);
  });

  it('says why the viewer is back at it, until a code is tried', async () => {
    const fh = fakeHost();
    const nas = makeNasClient(fh.host, RENDEZVOUS);
    const screen = new PairScreen(fh.host, nas, { push() {}, pop() {}, replaceTop() {}, replaceAll() {}, refresh() {} }, () => screen, NAS_MESSAGES.unpaired);
    expect(screen.state()).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.unpaired });
  });

  it('takes a code as a remote types it', async () => {
    const { app, sent, redeemed, last } = setUp();
    await app.start();
    app.act({ do: 'pair', code: '  k7qm 4xp2-r9td ' });
    await turn();
    expect(sent[0].body).toEqual({ code: 'K7QM4XP2R9TD' });
    expect(redeemed()[0].body).toMatchObject({ code: 'K7QM4XP2R9TD' });
    expect(last()).toEqual(libraryState);
  });

  it('ignores a second code while one is being tried', async () => {
    let release = () => {};
    const { app, redeemed } = setUp({ hold: new Promise<void>((resolve) => (release = resolve)) });
    await app.start();
    app.act({ do: 'pair', code: CODE });
    app.act({ do: 'pair', code: CODE });
    await turn();
    app.act({ do: 'pair', code: CODE });
    release();
    await turn();
    expect(redeemed()).toHaveLength(1);
  });

  it('says why a code was refused, keeps no key, and takes another', async () => {
    let refuse = true;
    const { app, fh, last } = setUp({
      redeem: () => (refuse ? new Response(null, { status: 401 }) : Response.json({ deviceId: 'device-1', owner: false })),
    });
    await app.start();
    app.act({ do: 'pair', code: CODE });
    await turn();
    expect(last()).toEqual({ screen: 'pair', busy: false, error: NAS_MESSAGES.invalidCode });
    expect(fh.keyHandles()).toEqual([]);
    expect(fh.kept.size).toBe(0);
    expect(fh.logged).toEqual([`pair failed: ${NAS_MESSAGES.invalidCode}`]);

    refuse = false;
    app.act({ do: 'pair', code: CODE });
    await turn();
    expect(last()).toEqual(libraryState);
  });

  it('says the NAS is lost when it does not answer, and keeps no key', async () => {
    const { app, fh, last } = setUp({
      redeem: () => {
        throw new TypeError('no route to host');
      },
    });
    await app.start();
    app.act({ do: 'pair', code: CODE });
    await turn();
    expect(last()).toEqual({ screen: 'pair', busy: false, error: NAS_LOST_MESSAGE });
    expect(fh.keyHandles()).toEqual([]);
  });

  it('is shown again after unpairing, with the key and the pairing gone', async () => {
    const { app, fh, nas, last } = setUp();
    await app.start();
    app.act({ do: 'pair', code: CODE });
    await turn();
    expect(fh.keyHandles()).toHaveLength(1);

    app.act({ do: 'unpair' });
    await turn();
    expect(fh.keyHandles()).toEqual([]);
    expect(fh.kept.size).toBe(0);
    expect(await nas.pairing()).toBeNull();
    expect(last()).toEqual({ screen: 'pair', busy: false, error: null });
  });
});
