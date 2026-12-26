// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import { DISC_CHANGED_MESSAGE } from '@seikou/engine/disc/http-transport';
import type { ContinueItem, DiscManifest, DiscPlaces, LevelInfo, PlaceSettings, PlaybackPlace } from '@seikou/nas/nas-api';
import { buildMpls } from '../../../tests/helpers/bdmv-builders';
import type { VideoCaps } from '../video-caps';
import { ORIGINAL_ONLY, type WasmPlayability } from './level-model';
import { NAS_MESSAGES, NasHttpError, PLACES_READ_TIMEOUT_MS } from './nas-client';
import { resumeLaunch } from './preflight-model';
import { LEVELS_TIMEOUT_MS, PreflightRun, type PreflightRunDeps, type PreflightTarget } from './preflight-run';

const S = 45_000;
const GB = 1_000_000_000;

/** Lantern Road: '00001' is a 48 minute main title (10 GB, about 28 Mb/s), '00002' a 24 minute special. */
function manifest(codingType: number = CodingType.AVC): DiscManifest {
  const video = [{ pid: 0x1011, codingType, format: 6, rate: 1 }];
  const audio = [
    { pid: 0x1100, codingType: CodingType.LPCM, format: 3, rate: 1, lang: 'eng' },
    { pid: 0x1101, codingType: CodingType.LPCM, format: 3, rate: 1, lang: 'jpn' },
  ];
  const files: { path: string; size: number }[] = [];
  const inline: Record<string, string> = {};
  for (const [id, seconds, size] of [['00001', 2880, 10 * GB], ['00002', 1440, 5 * GB]] as const) {
    const bytes = buildMpls({ playItems: [{ clipId: id, inTime: 0, outTime: seconds * S, video, audio }] });
    files.push({ path: `BDMV/PLAYLIST/${id}.MPLS`, size: bytes.length }, { path: `BDMV/STREAM/${id}.M2TS`, size }, { path: `BDMV/CLIPINF/${id}.CLPI`, size: 1 });
    inline[`BDMV/PLAYLIST/${id}.MPLS`] = btoa(String.fromCharCode(...bytes));
  }
  return { discId: 'd1', name: 'Lantern Road', files, inline };
}

const MANIFEST = manifest();
const CAPS: VideoCaps = { hevc: true, hevc10: true, hdrDisplay: false, phone: false };

const settings: PlaceSettings = {
  audioLanguage: 'jpn', pgLanguage: null, textFiles: [], psr1: 2, psr2: 0, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false,
};

function place(over: Partial<PlaybackPlace> = {}): PlaybackPlace {
  return {
    discKey: 'f.x', discId: 'd1', playlistId: '00002', timeUs: 600e6, durationUs: 1440e6, finished: false,
    mode: 'none', title: null, psrs: [], gprs: null, settings, updatedAt: 1, deviceName: 'The Glass Orchard', ...over,
  };
}

const places = (p: PlaybackPlace): DiscPlaces => ({ defaults: null, places: { [p.playlistId]: p } });

const LEVELS: readonly LevelInfo[] = [
  { level: 'original', label: 'Original', budgetMbps: 0, available: true },
  { level: 'h264-1080', label: '1080p', budgetMbps: 10, available: true },
  { level: 'phone-720', label: '720p', budgetMbps: 4, available: true },
];

/** A request answered by hand. */
interface Held<T> {
  resolve(value: T): void;
  reject(err: unknown): void;
}

/** Every request made of the fakes, in order, each waiting for its answer. */
function harness(over: Partial<PreflightRunDeps> = {}, target: Partial<PreflightTarget> = {}) {
  const calls: { name: string; args: readonly unknown[]; answer: Held<unknown> }[] = [];
  const ask = <T>(name: string, ...args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      calls.push({ name, args, answer: { resolve: resolve as (v: unknown) => void, reject } });
    });
  const timers: { at: number; fn: () => void }[] = [];
  let now = 0;
  let canBuffer = true;
  const forgotten: unknown[] = [];
  const run = new PreflightRun(
    {
      nas: {
        manifest: (id) => ask('manifest', id),
        probe: (id) => ask('probe', id),
        playbackPlaces: (key, opts) => ask('places', key, opts),
        continueWatching: (opts) => ask('continue', opts),
        levels: (id, q) => ask('levels', id, q),
      },
      places: {
        forget: (p) => {
          forgotten.push(p);
          return Promise.resolve();
        },
      },
      videoCaps: () => ask('caps'),
      probeVideoDecoder: () => ask('wasm'),
      storageRoom: () => ask('storage'),
      canBuffer: () => canBuffer,
      timers: {
        setTimeout: (fn, ms) => {
          const timer = { at: now + ms, fn };
          timers.push(timer);
          return timer;
        },
        clearTimeout: (handle) => {
          const i = timers.indexOf(handle as (typeof timers)[number]);
          if (i >= 0) timers.splice(i, 1);
        },
      },
      language: 'en',
      ...over,
    },
    { discId: 'd1', ...target },
  );
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const named = (name: string) => calls.filter((c) => c.name === name);
  const last = (name: string) => {
    const call = named(name).at(-1);
    if (!call) throw new Error(`no ${name} request`);
    return call;
  };
  return {
    run,
    forgotten,
    named,
    last,
    names: () => calls.map((c) => c.name),
    setCanBuffer(value: boolean): void {
      canBuffer = value;
    },
    async answer(name: string, value: unknown): Promise<void> {
      last(name).answer.resolve(value);
      await settle();
    },
    async fail(name: string, err: unknown): Promise<void> {
      last(name).answer.reject(err);
      await settle();
    },
    async advance(ms: number): Promise<void> {
      now += ms;
      for (const timer of timers.filter((t) => t.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.fn();
      }
      await settle();
    },
  };
}

type Harness = ReturnType<typeof harness>;

/** The manifest, a fast connection, the capabilities and no places: levels are then asked. */
async function ready(h: Harness, m: DiscManifest = MANIFEST, mbps = 500): Promise<void> {
  await h.answer('manifest', m);
  await h.answer('probe', { mbps });
  await h.answer('caps', CAPS);
  await h.answer('places', null);
}

describe('PreflightRun requests', () => {
  it('asks the manifest, the probe and the capabilities at once, then the places, then the levels', async () => {
    const h = harness();
    expect(h.names()).toEqual(['manifest', 'probe', 'caps']);
    await h.answer('caps', CAPS);
    expect(h.names()).toEqual(['manifest', 'probe', 'caps']);
    await h.answer('manifest', MANIFEST);
    expect(h.names()).toEqual(['manifest', 'probe', 'caps', 'places', 'levels']);
    expect(h.last('places').args).toEqual([h.run.view().discKey, { timeoutMs: PLACES_READ_TIMEOUT_MS }]);
    expect(h.last('levels').args).toEqual(['d1', { hevc: true, hevc10: true, hdr: false, mpeg2: false, vc1: false, audio: 1 }]);
    expect(h.run.inputs().wasm).toBeNull();
  });

  it('waits for the capabilities before the levels', async () => {
    const h = harness();
    await h.answer('manifest', MANIFEST);
    expect(h.named('levels')).toHaveLength(0);
    await h.answer('caps', CAPS);
    expect(h.named('levels')).toHaveLength(1);
  });

  it('takes the answers into its inputs and view', async () => {
    const h = harness();
    await ready(h);
    expect(h.run.view().levelsKnown).toBe(false);
    await h.answer('levels', LEVELS);
    expect(h.run.inputs()).toMatchObject({ discId: 'd1', manifest: MANIFEST, mbps: 500, stored: null, levels: LEVELS, auto: 'original', picked: null, language: 'en', canBuffer: true });
    expect(h.run.view()).toMatchObject({ levelsKnown: true, placesReady: true, plan: { kind: 'play' } });
    expect(h.run.error()).toBeNull();
    expect(h.named('continue')).toHaveLength(0);
    expect(h.named('wasm')).toHaveLength(0);
    expect(h.named('storage')).toHaveLength(0);
  });

  it('asks the Continue watching list only for a playlist with no place', async () => {
    const h = harness({}, { playlistId: '00002' });
    await h.answer('manifest', MANIFEST);
    expect(h.named('continue')).toHaveLength(0);
    await h.answer('places', null);
    expect(h.last('continue').args).toEqual([{ timeoutMs: PLACES_READ_TIMEOUT_MS }]);
    expect(h.run.view().placesReady).toBe(false);
    const items: readonly ContinueItem[] = [];
    await h.answer('continue', items);
    expect(h.run.inputs().items).toBe(items);
    expect(h.run.view().placesReady).toBe(true);
    expect(h.named('continue')).toHaveLength(1);
  });

  it('gives up on the places and the Continue watching list after their timeout', async () => {
    const h = harness({}, { playlistId: '00002' });
    await h.answer('manifest', MANIFEST);
    await h.advance(PLACES_READ_TIMEOUT_MS - 1);
    expect(h.run.inputs().stored).toBeUndefined();
    await h.advance(1);
    expect(h.run.inputs().stored).toBeNull();
    await h.advance(PLACES_READ_TIMEOUT_MS);
    expect(h.run.inputs().items).toBeNull();
    expect(h.run.view().placesReady).toBe(true);
  });

  it('asks the decoder speed for an MPEG-2 title, and the levels after it', async () => {
    const h = harness();
    await h.answer('caps', CAPS);
    expect(h.named('wasm')).toHaveLength(0);
    await h.answer('manifest', manifest(CodingType.MPEG2_VIDEO));
    expect(h.named('wasm')).toHaveLength(1);
    expect(h.named('levels')).toHaveLength(0);
    expect(h.run.view().checkingDevice).toBe(true);
    const speed: WasmPlayability = { mpeg2: 'fast', vc1: 'unknown' };
    await h.answer('wasm', speed);
    expect(h.last('levels').args[1]).toMatchObject({ mpeg2: true, vc1: false });
    expect(h.named('wasm')).toHaveLength(1);
  });

  it('counts a silent speed probe as no measurement', async () => {
    const h = harness();
    await h.answer('manifest', manifest(CodingType.VC1));
    await h.advance(LEVELS_TIMEOUT_MS);
    expect(h.run.inputs().wasm).toEqual({ mpeg2: 'unknown', vc1: 'unknown' });
  });

  it('asks the levels again when the place changes what plays, and drops the older answer', async () => {
    const h = harness();
    await h.answer('manifest', MANIFEST);
    await h.answer('caps', CAPS);
    const first = h.last('levels');
    await h.answer('places', places(place()));
    expect(h.named('levels')).toHaveLength(2);
    expect(h.last('levels').args[1]).toMatchObject({ audio: 2 });
    first.answer.resolve(LEVELS);
    await h.advance(0);
    expect(h.run.inputs().levels).toBeUndefined();
    await h.answer('levels', LEVELS);
    expect(h.run.inputs().levels).toBe(LEVELS);
    expect(h.named('levels')).toHaveLength(2);
  });
});

describe('PreflightRun levels', () => {
  it('takes Original alone when the levels never answer', async () => {
    const h = harness();
    await ready(h);
    await h.advance(LEVELS_TIMEOUT_MS - 1);
    expect(h.run.inputs().levels).toBeUndefined();
    await h.advance(1);
    expect(h.run.inputs().levels).toBe(ORIGINAL_ONLY);
    expect(h.run.view().levelsKnown).toBe(true);
    expect(LEVELS_TIMEOUT_MS).toBe(10_000);
  });

  it('takes Original alone when the levels request fails', async () => {
    const h = harness();
    await ready(h);
    await h.fail('levels', new NasHttpError(404, 'not-found'));
    expect(h.run.inputs().levels).toBe(ORIGINAL_ONLY);
    expect(h.run.error()).toBeNull();
  });

  it('takes the automatic level once and keeps it', async () => {
    const h = harness();
    await ready(h);
    await h.answer('levels', LEVELS);
    expect(h.run.inputs().auto).toBe('original');
    h.run.retryLevels();
    // Original can no longer play, so a choice taken again would be 1080p
    await h.answer('levels', LEVELS.map((l) => (l.level === 'original' ? { ...l, available: false } : l)));
    expect(h.run.view().levelState.auto).toBe('h264-1080');
    expect(h.run.inputs().auto).toBe('original');
  });

  it('tells why a levels request failed until another answers, and is without levels while it asks again', async () => {
    const h = harness();
    await ready(h);
    expect(h.run.levelsError()).toBeNull();
    await h.fail('levels', new NasHttpError(503, null));
    expect(h.run.levelsError()).toBe('The NAS answered 503.');
    h.run.retryLevels();
    expect(h.run.levelsError()).toBeNull();
    expect(h.run.inputs().levels).toBeUndefined();
    await h.answer('levels', null);
    expect(h.run.levelsError()).toBeNull();
    expect(h.run.inputs().levels).toBe(ORIGINAL_ONLY);
  });

  it('counts levels that never answer as a NAS that cannot be reached', async () => {
    const h = harness();
    await ready(h);
    await h.advance(LEVELS_TIMEOUT_MS);
    expect(h.run.levelsError()).toBe(NAS_MESSAGES.unreachable);
  });

  it('keeps the pick across another levels request', async () => {
    const h = harness();
    await ready(h);
    await h.answer('levels', LEVELS);
    h.run.pick('h264-1080');
    expect(h.run.view().selected.level).toBe('h264-1080');
    expect(h.named('levels')).toHaveLength(1);
    h.run.retryLevels();
    expect(h.named('levels')).toHaveLength(2);
    expect(h.run.inputs().levels).toBe(LEVELS);
    await h.answer('levels', [...LEVELS]);
    expect(h.run.inputs().picked).toBe('h264-1080');
    expect(h.run.view().selected.level).toBe('h264-1080');
  });
});

describe('PreflightRun storage', () => {
  it('asks the storage only when the connection is slower, again when what is needed changes', async () => {
    const h = harness();
    await ready(h, MANIFEST, 20);
    expect(h.named('storage')).toHaveLength(1);
    const first = h.last('storage');
    expect(h.run.view().estimating).toBe(true);
    await h.answer('levels', LEVELS);
    // the automatic level is now 1080p, which this connection keeps up with
    expect(h.run.view().selected.level).toBe('h264-1080');
    expect(h.run.view().needsStorage).toBe(false);
    first.answer.resolve(5 * GB);
    await h.advance(0);
    expect(h.run.inputs().quotaBytes).toBeUndefined();
    h.run.pick('original');
    expect(h.named('storage')).toHaveLength(2);
    await h.answer('storage', 100 * GB);
    expect(h.run.inputs().quotaBytes).toBe(100 * GB);
    expect(h.run.view().plan?.kind).toBe('ask');
    h.run.retryLevels();
    await h.answer('levels', LEVELS.map((l) => ({ ...l })));
    expect(h.named('storage')).toHaveLength(2);
  });

  it('asks nothing of a device that cannot buffer, and asks once it can', async () => {
    const h = harness();
    h.setCanBuffer(false);
    await ready(h, MANIFEST, 20);
    expect(h.run.view().cannotBuffer).toBe(true);
    expect(h.named('storage')).toHaveLength(0);
    h.setCanBuffer(true);
    expect(h.run.inputs().canBuffer).toBe(true);
    h.run.refresh();
    expect(h.named('storage')).toHaveLength(1);
  });

  it('makes every wait ask under the test flag', async () => {
    const h = harness({ askEveryWait: true });
    await ready(h, MANIFEST, 27);
    await h.answer('storage', 100 * GB);
    expect(h.run.view().plan?.kind).toBe('ask');
  });
});

describe('PreflightRun failures', () => {
  it('says the disc changed', async () => {
    const h = harness();
    await h.fail('manifest', new NasHttpError(404, 'disc-changed'));
    expect(h.run.error()).toBe(DISC_CHANGED_MESSAGE);
    expect(h.run.inputs().manifest).toBeNull();
    expect(h.named('places')).toHaveLength(0);
  });

  it('says why the manifest could not be read: the token expired or the NAS dropped', async () => {
    const expired = harness();
    const unauthorized = new NasHttpError(401, 'unauthorized');
    await expired.fail('manifest', unauthorized);
    expect(expired.run.error()).toBe(unauthorized.message);
    const dropped = harness();
    await dropped.fail('manifest', 'the NAS went away');
    expect(dropped.run.error()).toBe('the NAS went away');
  });

  it('goes on without what a dropping NAS fails to answer after the manifest', async () => {
    const h = harness({}, { playlistId: '00002' });
    await h.answer('caps', CAPS);
    await h.answer('manifest', MANIFEST);
    await h.fail('probe', new Error('lost'));
    await h.fail('places', new NasHttpError(401, 'unauthorized'));
    await h.fail('continue', new Error('lost'));
    await h.fail('levels', new Error('lost'));
    expect(h.run.inputs()).toMatchObject({ mbps: null, stored: null, items: null, levels: ORIGINAL_ONLY });
    expect(h.run.view()).toMatchObject({ levelsKnown: true, placesReady: true, plan: { kind: 'play' } });
    expect(h.run.error()).toBeNull();
  });
});

describe('PreflightRun subscribers and disposal', () => {
  it('keeps the same inputs and view until something changes, and tells its subscribers', async () => {
    const h = harness();
    let told = 0;
    const off = h.run.subscribe(() => told++);
    const before = h.run.inputs();
    const view = h.run.view();
    expect(h.run.inputs()).toBe(before);
    expect(h.run.view()).toBe(view);
    await h.answer('manifest', MANIFEST);
    expect(told).toBe(1);
    expect(h.run.inputs()).not.toBe(before);
    off();
    await h.answer('caps', CAPS);
    expect(told).toBe(1);
  });

  it('works as detached functions', () => {
    const h = harness();
    const { subscribe, inputs, view } = h.run;
    subscribe(() => {})();
    expect(inputs().discId).toBe('d1');
    expect(view().discKey).toBeNull();
  });

  it('ignores every late answer once disposed', async () => {
    const h = harness();
    let told = 0;
    h.run.subscribe(() => told++);
    await h.answer('manifest', MANIFEST);
    await h.answer('caps', CAPS);
    const asked = h.names();
    const inputs = h.run.inputs();
    h.run.dispose();
    await h.answer('probe', { mbps: 1 });
    await h.answer('places', places(place()));
    await h.answer('levels', LEVELS);
    await h.advance(LEVELS_TIMEOUT_MS);
    h.run.pick('h264-1080');
    h.run.retryLevels();
    h.run.refresh();
    expect(h.run.inputs()).toBe(inputs);
    expect(h.names()).toEqual(asked);
    expect(told).toBe(2); // the manifest and the capabilities, before it
  });

  it('shows no error from a manifest that fails after disposal', async () => {
    const h = harness();
    h.run.dispose();
    await h.fail('manifest', new NasHttpError(404, 'disc-changed'));
    expect(h.run.error()).toBeNull();
  });
});

describe('PreflightRun start over', () => {
  it('forgets the place when the disc starts over', async () => {
    const h = harness();
    await h.answer('manifest', MANIFEST);
    const stored = place();
    await h.answer('places', places(stored));
    expect(h.run.startOver()).toEqual({ start: undefined, settings: undefined, forget: stored });
    expect(h.forgotten).toEqual([stored]);
  });

  it('forgets nothing when a requested playlist starts over', async () => {
    const h = harness({}, { playlistId: '00002' });
    await h.answer('manifest', MANIFEST);
    await h.answer('places', places(place()));
    const launch = h.run.startOver();
    expect(launch.start).toMatchObject({ playlistId: '00002', timeUs: 0 });
    expect(h.forgotten).toEqual([]);
  });
});

describe('PreflightRun wait', () => {
  it('resumes a place offered, plays with none, and starts over on a changed disc', async () => {
    const offered = harness({}, { playlistId: '00002' });
    await offered.answer('manifest', MANIFEST);
    await offered.answer('places', places(place({ discKey: 'other' })));
    expect(offered.run.view().offer.kind).toBe('ask');
    expect(offered.run.waitLaunch()).toEqual(resumeLaunch(offered.run.inputs(), offered.run.view()));

    const none = harness();
    await none.answer('manifest', MANIFEST);
    await none.answer('places', null);
    expect(none.run.waitLaunch()).toEqual({ start: undefined, settings: undefined });
    expect(none.forgotten).toEqual([]);

    const stored = place({ playlistId: '00009' });
    const changed = harness();
    await changed.answer('manifest', MANIFEST);
    await changed.answer('places', places(stored));
    expect(changed.run.view().offer.kind).toBe('changed');
    expect(changed.run.waitLaunch()).toEqual({ start: undefined, settings: undefined, forget: stored });
    expect(changed.forgotten).toEqual([stored]);
  });
});
