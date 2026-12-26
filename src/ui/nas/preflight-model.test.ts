// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import type { ContinueItem, DiscManifest, DiscPlaces, LevelInfo, PlaceSettings, PlaybackPlace } from '@seikou/nas/nas-api';
import { buildMpls } from '../../../tests/helpers/bdmv-builders';
import { ORIGINAL_ONLY, levelRows } from './level-model';
import { discFacts, preflightLines } from './library-model';
import { bufferRequest, plainLaunch, planOpening, playLaunch, preflightView, resumeLaunch, startOverLaunch, waitOpening, type Launch, type PreflightInputs } from './preflight-model';

const S = 45_000;
const GB = 1_000_000_000;

/** Starfall Wanderer: '00001' is a 48 minute play-all (10 GB, about 28 Mb/s), '00002' a 24 minute special. */
function manifest(codingType: number = CodingType.AVC): DiscManifest {
  const video = [{ pid: 0x1011, codingType, format: 6, rate: 1 }];
  const audio = [
    { pid: 0x1100, codingType: CodingType.LPCM, format: 3, rate: 1, lang: 'eng' },
    { pid: 0x1101, codingType: CodingType.LPCM, format: 3, rate: 1, lang: 'jpn' },
  ];
  const files: { path: string; size: number }[] = [];
  const inline: Record<string, string> = {};
  for (const [id, clip, seconds, size] of [['00001', '00001', 2880, 10 * GB], ['00002', '00002', 1440, 5 * GB]] as const) {
    const bytes = buildMpls({ playItems: [{ clipId: clip, inTime: 0, outTime: seconds * S, video, audio }] });
    files.push({ path: `BDMV/PLAYLIST/${id}.MPLS`, size: bytes.length }, { path: `BDMV/STREAM/${clip}.M2TS`, size }, { path: `BDMV/CLIPINF/${clip}.CLPI`, size: 1 });
    inline[`BDMV/PLAYLIST/${id}.MPLS`] = btoa(String.fromCharCode(...bytes));
  }
  return { discId: 'd1', name: 'Starfall Wanderer', files, inline };
}

const MANIFEST = manifest();

const settings: PlaceSettings = {
  audioLanguage: 'jpn', pgLanguage: null, textFiles: [], psr1: 2, psr2: 0, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false,
};

function place(over: Partial<PlaybackPlace> = {}): PlaybackPlace {
  return {
    discKey: 'f.x', discId: 'd1', playlistId: '00001', timeUs: 600e6, durationUs: 2880e6, finished: false,
    mode: 'none', title: null, psrs: [], gprs: null, settings, updatedAt: 1, deviceName: 'Lantern Road', ...over,
  };
}

const places = (p: PlaybackPlace): DiscPlaces => ({ defaults: null, places: { [p.playlistId]: p } });

const LEVELS: readonly LevelInfo[] = [
  { level: 'original', label: 'Original', budgetMbps: 0, available: true },
  { level: 'h264-1080', label: '1080p', budgetMbps: 10, available: true },
  { level: 'phone-720', label: '720p', budgetMbps: 4, available: false, reason: 'busy' },
];

function inputs(over: Partial<PreflightInputs> = {}): PreflightInputs {
  return {
    discId: 'd1', playlistId: undefined, part: undefined, startTimeS: undefined, resume: false,
    manifest: MANIFEST, stored: null, items: undefined, mbps: 500, levels: ORIGINAL_ONLY,
    caps: { hevc: true, hevc10: true, hdrDisplay: false, phone: false }, wasm: null,
    picked: null, auto: 'original', quotaBytes: undefined, canBuffer: true, language: 'en', ...over,
  };
}

const view = (over: Partial<PreflightInputs> = {}) => preflightView(inputs(over));

describe('preflightView before the manifest and the places', () => {
  it('knows no disc and offers nothing', () => {
    const v = view({ manifest: null, stored: undefined, levels: undefined, mbps: undefined, wasm: undefined, auto: null });
    expect(v).toMatchObject({ discKey: null, original: null, plannedPlaylist: null, wasmCoding: null, placesReady: false, levelsKnown: false, checkingDevice: false, plan: null, need: null });
    expect(v.offer).toEqual({ kind: 'none' });
    expect(v.levelList).toBe(ORIGINAL_ONLY);
    expect(v.selected).toBe(ORIGINAL_ONLY[0]);
  });
});

describe('preflightView with no stored place', () => {
  it('plays the main title', () => {
    const v = view();
    expect(v.discKey).toMatch(/^f\./);
    expect(v.offer.kind).toBe('none');
    expect(v.playButton).toBe(true);
    expect(v.placesReady).toBe(true);
    expect(v.launchPlaylist).toBeUndefined();
    expect(v.plannedPlaylist).toBe('00001');
    expect(v.original).toEqual({ durationS: 2880, playlistBytes: 10 * GB, audio: [{ language: 'eng' }, { language: 'jpn' }] });
    expect(v.originalMbps).toBeCloseTo(27.78, 2);
    expect(v.levelsKnown).toBe(true);
    expect(plainLaunch(inputs())).toEqual({ start: undefined, settings: undefined });
  });

  it("asks for the device language's audio", () => {
    expect(view({ language: 'ja-JP' }).levelAudio).toBe(2);
    expect(view().levelAudio).toBe(1);
  });

  it('waits for the Continue watching list of a requested playlist, whose settings it then carries', () => {
    const waiting = view({ playlistId: '00002' });
    expect(waiting.wantsCarried).toBe(true);
    expect(waiting.placesReady).toBe(false);
    const item = { kind: 'up-next', discId: 'd1', playlistId: '00002', settings } as unknown as ContinueItem;
    const i = inputs({ playlistId: '00002', items: [item], startTimeS: 30 });
    expect(preflightView(i).placesReady).toBe(true);
    expect(plainLaunch(i)).toEqual({ start: { playlistId: '00002', timeUs: 30e6, hdmv: null, playback: null }, settings: { settings, byLanguage: true } });
  });
});

describe('preflightView with a stored place', () => {
  it('offers to resume it, asking for its audio stream', () => {
    const i = inputs({ stored: places(place()) });
    const v = preflightView(i);
    expect(v.offer.kind).toBe('ask');
    expect(v.playButton).toBe(false);
    expect(v.wantsCarried).toBe(false);
    expect(v.launchPlaylist).toBe('00001');
    expect(v.levelAudio).toBe(2);
    expect(resumeLaunch(i, v)).toMatchObject({ start: { playlistId: '00001', timeUs: 600e6 }, settings: { settings, byLanguage: false } });
  });

  it('asks nothing for a play link with its own time, unless it comes from Continue watching', () => {
    const stored = places(place());
    expect(view({ stored, startTimeS: 5 }).offer.kind).toBe('none');
    expect(view({ stored, startTimeS: 5, resume: true }).offer.kind).toBe('ask');
  });

  it('starts from the beginning as the disc starts, naming the place to forget', () => {
    const p = place();
    const i = inputs({ stored: places(p) });
    expect(startOverLaunch(i, preflightView(i))).toEqual({ start: undefined, settings: undefined, forget: p });
  });

  it('starts a requested playlist from 0 with the settings, forgetting nothing', () => {
    const i = inputs({ playlistId: '00001', stored: places(place()) });
    const launch = startOverLaunch(i, preflightView(i));
    expect(launch).toMatchObject({ start: { playlistId: '00001', timeUs: 0 }, settings: { settings, byLanguage: false } });
    expect(launch.forget).toBeUndefined();
  });

  it('forgets nothing with no place offered', () => {
    const i = inputs();
    expect(startOverLaunch(i, preflightView(i))).toEqual(plainLaunch(i));
    expect(resumeLaunch(i, preflightView(i))).toEqual(plainLaunch(i));
  });
});

describe('playLaunch', () => {
  it("plays a place near its start from 0 with the place's settings", () => {
    const i = inputs({ playlistId: '00001', stored: places(place({ timeUs: 1e6 })) });
    const v = preflightView(i);
    expect(v.offer.kind).toBe('short');
    expect(v.playButton).toBe(true);
    expect(playLaunch(i, v)).toMatchObject({ start: { playlistId: '00001', timeUs: 0 }, settings: { settings, byLanguage: false } });
  });

  it('plays a short place whose playlist is gone as a plain launch', () => {
    const i = inputs({ playlistId: '00009', stored: places(place({ playlistId: '00009', timeUs: 1e6 })), items: null });
    const v = preflightView(i);
    expect(v.offer).toMatchObject({ kind: 'short', start: null });
    expect(playLaunch(i, v)).toEqual(plainLaunch(i));
  });
});

describe('a part of a play-all', () => {
  const part = { startS: 1440, endS: 2880 };

  it('plays from the start of the part', () => {
    expect(plainLaunch(inputs({ playlistId: '00001', part, items: null })).start?.timeUs).toBe(1440e6);
  });

  it('resumes inside the part and starts over at its start', () => {
    const i = inputs({ playlistId: '00001', part, stored: places(place({ timeUs: 2000e6 })) });
    const v = preflightView(i);
    expect(v.offer.kind).toBe('ask');
    expect(resumeLaunch(i, v).start?.timeUs).toBe(2000e6);
    expect(startOverLaunch(i, v).start?.timeUs).toBe(1440e6);
  });
});

describe('the selected level', () => {
  it('takes the pick when it is available', () => {
    expect(view({ levels: LEVELS, picked: 'h264-1080' }).selected.level).toBe('h264-1080');
  });

  it('falls back to the automatic level when the pick is unavailable', () => {
    expect(view({ levels: LEVELS, picked: 'phone-720', auto: 'h264-1080' }).selected.level).toBe('h264-1080');
  });

  it('cannot play when no level is available', () => {
    const v = view({ levels: LEVELS.map((l) => ({ ...l, available: false })) });
    expect(v.levelsKnown).toBe(false);
    expect(v.selected.level).toBe('original');
  });
});

describe('the device check', () => {
  const mpeg2 = manifest(CodingType.MPEG2_VIDEO);

  it('runs until the speed probe and the levels are in', () => {
    expect(view({ manifest: mpeg2, wasm: undefined, levels: undefined }).checkingDevice).toBe(true);
    expect(view({ manifest: mpeg2, wasm: { mpeg2: 'fast', vc1: 'fast' }, levels: undefined }).checkingDevice).toBe(true);
    expect(view({ manifest: mpeg2, wasm: { mpeg2: 'fast', vc1: 'fast' } })).toMatchObject({ wasmCoding: 'mpeg2', checkingDevice: false, originalSlow: false });
  });

  it('takes a re-encoded level when Original decodes too slowly', () => {
    const v = view({ manifest: mpeg2, wasm: { mpeg2: 'slow', vc1: 'fast' }, levels: LEVELS });
    expect(v.originalSlow).toBe(true);
    expect(v.levelState.auto).toBe('h264-1080');
  });
});

describe('the buffer plan', () => {
  it('plays without a measurement', () => {
    expect(view({ mbps: null })).toMatchObject({ plan: { kind: 'play' }, need: null, needsStorage: false, estimating: false });
  });

  it('plays when the connection keeps up', () => {
    const v = view();
    expect(v.plan).toEqual({ kind: 'play' });
    expect(v.need).toEqual({ durationS: 2880, playlistBytes: 10 * GB, connectionMbps: 500 });
    expect(v.needsStorage).toBe(false);
  });

  it("prices a re-encoded level by its budget", () => {
    expect(view({ levels: LEVELS, picked: 'h264-1080', mbps: 5 }).need?.playlistBytes).toBe((10e6 / 8) * 2880);
  });

  it('waits for the storage estimate on a slower connection', () => {
    expect(view({ mbps: 10 })).toMatchObject({ plan: null, needsStorage: true, estimating: true, cannotBuffer: false });
    const known = view({ mbps: 10, quotaBytes: 100 * GB });
    expect(known).toMatchObject({ plan: { kind: 'ask' }, needsStorage: true, estimating: false });
  });

  it('buffers a short wait silently, unless every wait is to ask', () => {
    expect(view({ mbps: 30, quotaBytes: 100 * GB }).plan?.kind).toBe('silent');
    expect(view({ mbps: 30, quotaBytes: 100 * GB, askEveryWait: true }).plan?.kind).toBe('ask');
  });

  it('has no plan on a device that cannot buffer', () => {
    expect(view({ mbps: 10, canBuffer: false })).toMatchObject({ plan: null, cannotBuffer: true, needsStorage: false, estimating: false });
  });
});

describe('the buttons', () => {
  it('are ready once the disc, the places and a level are known', () => {
    expect(view()).toMatchObject({ resumeReady: true, playReady: true, waitReady: true, playsWithPauses: false });
  });

  it('are not ready before the manifest or without a level', () => {
    for (const over of [{ manifest: null }, { auto: null }]) expect(view(over)).toMatchObject({ resumeReady: false, playReady: false, waitReady: false });
  });

  it('wait for the places, which an offer to resume already implies', () => {
    expect(view({ playlistId: '00002', items: undefined })).toMatchObject({ resumeReady: true, playReady: false, waitReady: false });
  });

  it('wait for the storage estimate, except Wait', () => {
    expect(view({ mbps: 10 })).toMatchObject({ resumeReady: false, playReady: false, waitReady: true });
  });

  it('say Play comes with pauses when the plan asks, cannot fit or cannot buffer', () => {
    expect(view({ mbps: 10, quotaBytes: 100 * GB }).playsWithPauses).toBe(true);
    expect(view({ mbps: 10, quotaBytes: 0 }).playsWithPauses).toBe(true);
    expect(view({ mbps: 10, canBuffer: false }).playsWithPauses).toBe(true);
    expect(view({ mbps: 30, quotaBytes: 100 * GB }).playsWithPauses).toBe(false);
  });
});

describe('the level list and the connection lines', () => {
  it('checks the selected level once one can be chosen', () => {
    expect(view({ levels: LEVELS, picked: 'h264-1080' }).checkedLevel).toBe('h264-1080');
    expect(view({ levels: LEVELS, auto: null }).checkedLevel).toBeNull();
    expect(view({ levels: LEVELS.map((l) => ({ ...l, available: false })) }).checkedLevel).toBeNull();
  });

  it('prices the rows against the original, the connection and the storage', () => {
    const v = view({ levels: LEVELS, mbps: 10, quotaBytes: GB });
    expect(v.rows).toEqual(levelRows(LEVELS, { durationS: 2880, originalBytes: 10 * GB, connectionMbps: 10, quotaBytes: GB }));
    expect(view({ levels: LEVELS, mbps: undefined }).rows).toEqual(levelRows(LEVELS, { durationS: 2880, originalBytes: 10 * GB, connectionMbps: Infinity, quotaBytes: Infinity }));
  });

  it("compare a re-encoded level by its budget, naming it", () => {
    expect(view({ mbps: 5 }).lines).not.toEqual([]);
    const lines = view({ levels: LEVELS, picked: 'h264-1080', mbps: 5 }).lines;
    expect(lines).toEqual(preflightLines(5, 10, '1080p'));
  });
});

describe('how a launch opens the disc', () => {
  const at: Launch = { start: { playlistId: '00002', timeUs: 90.5e6, hdmv: null, playback: null }, settings: undefined };
  const start: Launch = { start: undefined, settings: undefined };

  it('buffers from where what plays starts', () => {
    expect(bufferRequest(10.5, at)).toEqual({ fromSeconds: 90, targetBytes: 11, playlistId: '00002' });
    expect(bufferRequest(10, start)).toEqual({ fromSeconds: 0, targetBytes: 10 });
  });

  it('holds the disc for a wait', () => {
    expect(waitOpening(10, start)).toEqual({ launch: start, buffer: bufferRequest(10, start), hold: true });
    expect(planOpening({ kind: 'silent', waitS: 30, bytes: 10 }, start)).toEqual(waitOpening(10, start));
  });

  it('plays at once with a fill behind it when the wait is long or cannot be held', () => {
    expect(planOpening({ kind: 'ask', waitS: 600, bytes: 10 }, start)).toEqual({ launch: start, buffer: bufferRequest(10, start), hold: false });
    expect(planOpening({ kind: 'too-big', canHoldBytes: 4, bytes: 10 }, start)).toEqual({ launch: start, buffer: bufferRequest(4, start), hold: false });
  });

  it('plays at once with no fill otherwise', () => {
    expect(planOpening(null, start)).toEqual({ launch: start, hold: true });
    expect(planOpening({ kind: 'play' }, start)).toEqual({ launch: start, hold: true });
    expect(planOpening({ kind: 'too-big', canHoldBytes: 0, bytes: 10 }, start)).toEqual({ launch: start, hold: true });
  });
});

describe('a manifest is read once', () => {
  it('for every view derived from it', () => {
    let reads = 0;
    const m = manifest();
    const counted: DiscManifest = {
      ...m,
      inline: new Proxy(m.inline, {
        get: (target, key) => (reads++, Reflect.get(target, key)),
        ownKeys: (target) => (reads++, Reflect.ownKeys(target)),
      }),
    };
    const again = (quotaBytes: number) => view({ manifest: counted, stored: places(place()), mbps: 10, quotaBytes });
    const first = again(1);
    const once = reads;
    expect(once).toBeGreaterThan(0);
    again(2);
    expect(reads).toBe(once);
    for (let i = 3; i <= 10; i++) again(i);
    expect(reads).toBe(once);
    expect(again(11).facts).toEqual(first.facts);
  });

  it("gives what the manifest says of the disc, and nothing before it", () => {
    expect(view().facts).toEqual(discFacts(MANIFEST));
    expect(view({ manifest: null }).facts).toBeNull();
  });
});
