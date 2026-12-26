import { describe, expect, it } from 'vitest';
import type { LevelId, LevelInfo, LevelReason } from '@seikou/nas/nas-api';
import { bufferPlan } from './buffer-model';
import {
  BUSY_COPY,
  BUSY_TRY_LATER_COPY,
  ORIGINAL_ONLY,
  autoLevel,
  badgeText,
  busyMessage,
  levelAudio,
  levelItemLabel,
  levelMenuItems,
  levelRateMbps,
  preflightLevelState,
  levelRows,
  levelsQuery,
  levelsToChoose,
  pickAt,
  placeAudioHint,
  troubleLevel,
} from './level-model';
import type { LevelState } from './level-session';

const L = (level: LevelId, budgetMbps: number, available = true, reason?: LevelReason): LevelInfo => ({ level, label: level, budgetMbps, available, ...(reason ? { reason } : {}) });
const film = [L('original', 0), L('h264-1080', 10), L('hevc-1080', 7), L('phone-720', 4)];

describe('level model', () => {
  it('a computer takes Original when it fits with the 1.1 margin', () => expect(autoLevel(film, { connectionMbps: 50, phone: false, originalMbps: 40 })).toBe('original'));
  it('a computer takes the first level that fits, in the server order', () => expect(autoLevel(film, { connectionMbps: 17, phone: false, originalMbps: 40 })).toBe('h264-1080'));
  it('a computer on a slow line takes the lowest rate when nothing fits', () => expect(autoLevel(film, { connectionMbps: 2, phone: false, originalMbps: 40 })).toBe('phone-720'));
  it('a phone takes Phone even on a fast line', () => expect(autoLevel(film, { connectionMbps: 300, phone: true, originalMbps: 40 })).toBe('phone-720'));
  it('a phone without Phone takes the lowest available rate', () => expect(autoLevel([L('original', 0), L('h264-1080', 10), L('hevc-1080', 7)], { connectionMbps: 300, phone: true, originalMbps: 40 })).toBe('hevc-1080'));
  it('an MPEG-2 disc never takes Original', () => expect(autoLevel([L('original', 0, false, 'unplayable'), L('h264-1080', 10)], { connectionMbps: 300, phone: false, originalMbps: 30 })).toBe('h264-1080'));
  it('offers Original alone when the NAS has no levels', () => expect(autoLevel(ORIGINAL_ONLY, { connectionMbps: 2, phone: true, originalMbps: 40 })).toBe('original'));
  it('rate: Original travels at the playlist rate, others at their budget', () => {
    expect(levelRateMbps(film[0]!, 40)).toBe(40);
    expect(levelRateMbps(film[1]!, 40)).toBe(10);
  });

  it('a wait of one minute or less says "about 1 minute", longer ones the plural', () => {
    const noteAt = (durationS: number, connectionMbps: number): string => {
      const originalBytes = ((10 * 1e6) / 8) * durationS;
      return levelRows([L('original', 0, true)], { durationS, originalBytes, connectionMbps, quotaBytes: 1e12 })[0]!.note;
    };
    expect(noteAt(600, 10)).toBe('about 1 minute');
    expect(noteAt(7200, 10)).toMatch(/^about ([2-9]|\d\d+) minutes$/);
  });

  it('rows say plays now or the wait, and why a level is unavailable', () => {
    const durationS = 7200;
    const o = { durationS, originalBytes: (40 * 1e6 / 8) * durationS, connectionMbps: 17, quotaBytes: 1e12 };
    const rows = levelRows([...film.slice(0, 2), L('hevc-1080', 7, false, 'no-hevc')], o);
    const plan = bufferPlan({ durationS, playlistBytes: o.originalBytes, connectionMbps: 17, quotaBytes: 1e12 });
    if (plan.kind !== 'silent' && plan.kind !== 'ask') throw new Error('expected a wait');
    expect(rows[0]).toEqual({ level: 'original', label: 'original', available: true, note: `about ${Math.ceil(plan.waitS / 60)} minutes` });
    expect(Math.ceil(plan.waitS / 60)).toBeGreaterThan(1);
    expect(rows[1]!.note).toBe('plays now');
    expect(rows[2]).toMatchObject({ available: false, note: "this device can't decode it" });
  });

  it('rows give every reason its copy and say plays with pauses when too big', () => {
    const o = { durationS: 7200, originalBytes: 1e9, connectionMbps: 100, quotaBytes: 1e12 };
    const reasons: [LevelReason, string][] = [
      ['unplayable', "can't play in this browser"],
      ['no-encoder', 'not on this NAS'],
      ['no-hevc', "this device can't decode it"],
      ['no-hevc10', "this device can't decode it"],
      ['no-hdr-display', 'needs an HDR screen'],
      ['busy', 'the NAS is busy'],
    ];
    const rows = levelRows(reasons.map(([r]) => L('hevc-1080', 7, false, r)), o);
    expect(rows.map((r) => r.note)).toEqual(reasons.map(([, n]) => n));
    const big = levelRows([L('h264-1080', 10)], { ...o, connectionMbps: 5, quotaBytes: 1000 });
    expect(big[0]!.note).toBe('plays with pauses');
  });

  it('busy copy: Original fallback, or try later when Original cannot play', () => {
    expect(BUSY_COPY).toBe('The NAS is busy re-encoding for others. This will play at original quality.');
    expect(BUSY_TRY_LATER_COPY).toBe('The NAS is busy. Try again in a few minutes.');
    expect(busyMessage([L('original', 0), L('h264-1080', 10, false, 'busy')])).toBe(BUSY_COPY);
    expect(busyMessage([L('original', 0, false, 'unplayable'), L('h264-1080', 10, false, 'busy'), L('phone-720', 4, false, 'busy')])).toBe(BUSY_TRY_LATER_COPY);
    expect(busyMessage([L('original', 0, false, 'unplayable'), L('h264-1080', 10, false, 'busy'), L('hevc-1080', 7, false, 'no-hevc')])).toBe(BUSY_TRY_LATER_COPY);
    expect(busyMessage([L('original', 0, false, 'no-encoder'), L('h264-1080', 10, false, 'busy'), L('phone-720', 4, false, 'busy')])).toBe(BUSY_TRY_LATER_COPY);
    expect(busyMessage(film)).toBeNull();
    expect(busyMessage(ORIGINAL_ONLY)).toBeNull();
  });

  it('audio: a saved PSR1 wins, then the browser language, then 1', () => {
    const audio = [{ language: 'jpn' }, { language: 'eng' }];
    expect(levelAudio(audio, { language: 'en-US' })).toBe(2);
    expect(levelAudio(audio, { psr1: 1, language: 'en-US' })).toBe(1);
    expect(levelAudio(audio, { psr1: 9, language: 'en-US' })).toBe(2);
    expect(levelAudio(audio, { language: 'de' })).toBe(1);
    expect(levelAudio([{ language: 'GER' }, { language: 'eng' }], { language: 'de-DE' })).toBe(1);
  });

  it('an unavailable row with no reason says not available', () => {
    const rows = levelRows([{ level: 'hevc-1080', label: 'x', budgetMbps: 7, available: false }], { durationS: 60, originalBytes: 1, connectionMbps: 10, quotaBytes: 1e9 });
    expect(rows[0]!.note).toBe('not available');
  });
  it('autoLevel with nothing available returns original', () => {
    expect(autoLevel([L('h264-1080', 10, false, 'busy')], { connectionMbps: 50, phone: false, originalMbps: 40 })).toBe('original');
    expect(autoLevel([L('h264-1080', 10, false, 'busy')], { connectionMbps: 50, phone: true, originalMbps: 40 })).toBe('original');
  });

  it('badge names the level, and nothing for Original', () => {
    expect(badgeText(L('h264-1080', 10))).toBe('h264-1080 · re-encoded on the NAS');
    expect(badgeText(L('original', 0))).toBeNull();
  });
});

describe('preflightLevelState', () => {
  const lv = (level: LevelId, budgetMbps: number, available = true): LevelInfo => ({ level, label: level, budgetMbps, available });
  const base = { levels: [lv('original', 0), lv('h264-1080', 8)], connectionMbps: 50, caps: { phone: false }, originalMbps: 30 };
  it('is not ready until the levels, the probe and the caps are known', () => {
    expect(preflightLevelState({ ...base, levels: undefined }).ready).toBe(false);
    expect(preflightLevelState({ ...base, connectionMbps: undefined }).ready).toBe(false);
    expect(preflightLevelState({ ...base, caps: undefined })).toEqual({ ready: false, auto: null, playable: false });
  });
  it('is ready without a measurement, picking the first level', () => {
    expect(preflightLevelState({ ...base, connectionMbps: null })).toEqual({ ready: true, auto: 'original', playable: true });
  });
  it('is a pure function of its inputs, so the first result can be kept', () => {
    expect(preflightLevelState(base)).toEqual(preflightLevelState({ ...base }));
  });
  it('never yields Original when it is unplayable', () => {
    const levels = [lv('original', 0, false), lv('h264-1080', 8), lv('phone-720', 3)];
    for (const phone of [false, true]) for (const connectionMbps of [1, 50, null]) {
      expect(preflightLevelState({ ...base, levels, connectionMbps, caps: { phone } }).auto).not.toBe('original');
    }
  });
  it('is not playable when no level is available (an MPEG-2 disc with its levels busy)', () => {
    const levels = [{ ...lv('original', 0, false), reason: 'unplayable' as const }, { ...lv('h264-1080', 8, false), reason: 'busy' as const }, { ...lv('phone-720', 3, false), reason: 'busy' as const }];
    expect(preflightLevelState({ ...base, levels })).toMatchObject({ ready: true, playable: false });
    expect(preflightLevelState({ ...base, levels: ORIGINAL_ONLY })).toMatchObject({ ready: true, playable: true });
  });
});

describe('pickAt', () => {
  it('from Original, a level asks for the audio stream that plays', () => {
    expect(pickAt({ level: 'original', audio: 1 }, 'h264-1080', 2)).toEqual({ level: 'h264-1080', audio: 2 });
    expect(pickAt({ level: 'original', audio: 1 }, 'h264-1080', null)).toEqual({ level: 'h264-1080', audio: 1 });
  });
  it('at a level, the level\'s own audio number goes on (the engine numbers the level\'s one track 1)', () => {
    expect(pickAt({ level: 'h264-1080', audio: 3 }, 'phone-720', 1)).toEqual({ level: 'phone-720', audio: 3 });
    expect(pickAt({ level: 'h264-1080', audio: 3 }, 'original', 1)).toEqual({ level: 'original', audio: 3 });
  });
});

describe('placeAudioHint', () => {
  const place = { playlistId: '00001', settings: { psr1: 2, audioLanguage: 'eng' } };
  it("a place's PSR1 counts on its own playlist only; elsewhere its language does", () => {
    expect(placeAudioHint(place, '00001')).toEqual({ psr1: 2 });
    expect(placeAudioHint(place, '00002')).toEqual({ audioLanguage: 'eng' });
    expect(placeAudioHint({ ...place, settings: { psr1: 2, audioLanguage: null } }, '00002')).toEqual({});
    expect(placeAudioHint(null, '00001')).toEqual({});
  });
  it('levelAudio takes the place language before the browser\'s', () => {
    const audio = [{ language: 'jpn' }, { language: 'eng' }, { language: 'fra' }];
    expect(levelAudio(audio, { audioLanguage: 'fra', language: 'en-US' })).toBe(3);
    expect(levelAudio(audio, { audioLanguage: 'deu', language: 'en-US' })).toBe(2);
  });
});

describe('levelsQuery', () => {
  const caps = { hevc: true, hevc10: false, hdrDisplay: false };
  it('the pre-flight sends mpeg2=1 when the speed probe passed and not when it failed', () => {
    // fast or slow: the decoder runs here, so Original is listed (the auto choice decides between them)
    expect(levelsQuery(caps, { mpeg2: 'fast', vc1: 'slow' })).toEqual({ hevc: true, hevc10: false, hdr: false, mpeg2: true, vc1: true });
    expect(levelsQuery(caps, { mpeg2: 'slow', vc1: 'unknown' })).toMatchObject({ mpeg2: true, vc1: false });
    // unknown: no decoder here, or the probe failed or timed out
    expect(levelsQuery(caps, { mpeg2: 'unknown', vc1: 'unknown' })).toMatchObject({ mpeg2: false, vc1: false });
    // an H.264 or HEVC disc asks no probe
    expect(levelsQuery(caps, null)).toMatchObject({ mpeg2: false, vc1: false });
  });
});

describe('the auto choice with the WASM decoder', () => {
  const lv = (level: LevelId, budgetMbps: number, available = true): LevelInfo => ({ level, label: level, budgetMbps, available });
  const levels = [lv('original', 0), lv('h264-1080', 8), lv('hevc-1080', 5), lv('phone-720', 3)];
  const base = { levels, connectionMbps: 100, caps: { phone: false }, originalMbps: 30 };
  it('takes Original when the decoder is fast here, a re-encoded level when it is slow', () => {
    expect(preflightLevelState(base).auto).toBe('original');
    expect(preflightLevelState({ ...base, originalSlow: true }).auto).toBe('h264-1080');
    expect(preflightLevelState({ ...base, originalSlow: true, caps: { phone: true } }).auto).toBe('phone-720');
  });
  it('takes Original all the same when no re-encoded level is available', () => {
    const busy = [lv('original', 0), { ...lv('h264-1080', 8, false), reason: 'busy' as const }];
    expect(preflightLevelState({ ...base, levels: busy, originalSlow: true }).auto).toBe('original');
  });
  it('troubleLevel: the auto choice among the re-encoded levels, null when none is available', () => {
    expect(troubleLevel(levels, { connectionMbps: 100, phone: false, originalMbps: 30 })).toBe('h264-1080');
    expect(troubleLevel(levels, { connectionMbps: 4, phone: false, originalMbps: 30 })).toBe('phone-720');
    expect(troubleLevel([lv('original', 0), lv('h264-1080', 8, false)], { connectionMbps: 100, phone: false, originalMbps: 30 })).toBeNull();
    expect(troubleLevel(ORIGINAL_ONLY, { connectionMbps: 100, phone: false, originalMbps: 30 })).toBeNull();
  });
});

describe('the quality menu', () => {
  const orig: LevelInfo = { level: 'original', label: 'Original', budgetMbps: 0, available: true };
  const p1080: LevelInfo = { level: 'h264-1080', label: '1080p', budgetMbps: 10.2, available: true };
  const phone: LevelInfo = { level: 'phone-720', label: 'Phone', budgetMbps: 3, available: true };
  const state = (levels: LevelInfo[], level: LevelState['at']['level'] = 'original'): LevelState => ({ discId: 'd', levels, at: { level, audio: 1 }, notice: null });

  it('labels a re-encoded level with its whole-number rate and Original bare', () => {
    expect(levelItemLabel(p1080)).toBe('1080p · 10 Mbps');
    expect(levelItemLabel(orig)).toBe('Original');
  });
  it('lists every level but offers no choice with fewer than two available', () => {
    expect(levelMenuItems(state([orig])).map((i) => i.level)).toEqual(['original']);
    expect(levelsToChoose(state([orig]))).toBe(false);
    const one = state([orig, { ...p1080, available: false, reason: 'no-encoder' }]);
    expect(levelMenuItems(one).map((i) => i.level)).toEqual(['original', 'h264-1080']);
    expect(levelsToChoose(one)).toBe(false);
    expect(levelsToChoose(state([orig, p1080]))).toBe(true);
  });
  it('disables an unavailable level with its reason and checks the current one', () => {
    const items = levelMenuItems(state([orig, p1080, { ...phone, available: false, reason: 'busy' }], 'h264-1080'));
    expect(items.map((i) => [i.level, i.checked, i.disabled, i.title])).toEqual([
      ['original', false, false, undefined],
      ['h264-1080', true, false, undefined],
      ['phone-720', false, true, 'the NAS is busy'],
    ]);
  });
});
