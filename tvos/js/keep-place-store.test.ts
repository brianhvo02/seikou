// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { PlaceSettings, PlaybackPlace } from '@seikou/nas/nas-api';
import { MAX_SEND_ATTEMPTS } from '../../src/ui/place-store';
import { fakeHost } from './fake-host';
import { keepPlaceStore } from './keep-place-store';

const settings: PlaceSettings = { audioLanguage: 'jpn', pgLanguage: null, textFiles: [], psr1: 1, psr2: 0, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false };
const place = (over: Partial<PlaybackPlace> = {}): PlaybackPlace => ({
  discKey: 'f.one', discId: 'one-1', playlistId: '00001', timeUs: 5e6, durationUs: 1440e6, finished: false,
  mode: 'none', title: null, psrs: [0, 1], gprs: null, settings, updatedAt: 1000, deviceName: 'Bedroom TV', ...over,
});
const PAIRING = 'device-1@https://nas.invalid/';

describe('keepPlaceStore', () => {
  it('keeps the newest unsent place of each playlist, with its pairing, across a restart', async () => {
    const { host } = fakeHost();
    const store = keepPlaceStore(host);
    await store.queue(place({ updatedAt: 2000 }), PAIRING);
    await store.queue(place({ updatedAt: 1000, timeUs: 1e6 }), PAIRING);
    await store.queue(place({ playlistId: '00002' }), PAIRING);
    expect(await keepPlaceStore(host).outbox()).toEqual([
      { place: place({ updatedAt: 2000 }), pairing: PAIRING, attempts: 0 },
      { place: place({ playlistId: '00002' }), pairing: PAIRING, attempts: 0 },
    ]);
  });

  it('lets go of a place that was sent, but not of one queued since', async () => {
    const { host, kept } = fakeHost();
    const store = keepPlaceStore(host);
    await store.queue(place({ updatedAt: 2000 }), PAIRING);
    await store.sent('f.one/00001', 1000);
    expect(await store.outbox()).toHaveLength(1);
    await store.sent('f.one/00001', 2000);
    expect(await store.outbox()).toEqual([]);
    expect(kept.size).toBe(0);
  });

  it('gives a place up after its last refusal', async () => {
    const store = keepPlaceStore(fakeHost().host);
    await store.queue(place(), PAIRING);
    for (let i = 1; i < MAX_SEND_ATTEMPTS; i++) {
      await store.failed('f.one/00001', 1000);
      expect((await store.outbox()).map((e) => e.attempts)).toEqual([i]);
    }
    await store.failed('f.one/00001', 1000);
    expect(await store.outbox()).toEqual([]);
  });

  it('forgets one place, or all of them', async () => {
    const store = keepPlaceStore(fakeHost().host);
    for (const playlistId of ['00001', '00002', '00003']) await store.queue(place({ playlistId }), PAIRING);
    await store.forget('f.one/00002');
    expect((await store.outbox()).map((e) => e.place.playlistId)).toEqual(['00001', '00003']);
    await store.clearOutbox();
    expect(await store.outbox()).toEqual([]);
  });

  it('holds no place of its own to offer: those are the NAS\u2019s', async () => {
    const { host, kept } = fakeHost();
    const store = keepPlaceStore(host);
    await store.put(place());
    expect(await store.get('f.one')).toEqual({ defaults: null, places: {} });
    expect(await store.textFiles('f.one')).toEqual([]);
    expect(kept.size).toBe(0);
  });

  it('reads a damaged record as empty', async () => {
    const { host, kept } = fakeHost();
    kept.set('place-outbox', '{"f.one/00001":');
    expect(await keepPlaceStore(host).outbox()).toEqual([]);
    kept.set('place-outbox', '{"f.one/00001":{"attempts":0}}');
    expect(await keepPlaceStore(host).outbox()).toEqual([]);
  });
});
