// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { STEREO_KEY, STEREO_NEEDED_FPS, STEREO_OPTIONS, STEREO_SPEED_KEY, STEREO_SPEED_TTL_MS, StereoSetting, applyStereoOutput, measureStereo, stereoSpeedClass, type StereoSpeedEnv } from './stereo-output';

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data };
}

describe('StereoSetting', () => {
  it('is off until a mode is chosen, saves the choice and tells its listeners', () => {
    const store = memory();
    const setting = new StereoSetting({ storage: () => store as unknown as Storage });
    expect(setting.get()).toBe('off');
    const heard = vi.fn();
    setting.subscribe(heard);
    setting.choose('anaglyph');
    expect(setting.get()).toBe('anaglyph');
    expect(store.data.get(STEREO_KEY)).toBe('anaglyph');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(new StereoSetting({ storage: () => store as unknown as Storage }).get()).toBe('anaglyph');
  });

  it('reads an unknown saved value, and a storage that throws, as off', () => {
    expect(new StereoSetting({ storage: () => memory({ [STEREO_KEY]: 'hologram' }) as unknown as Storage }).get()).toBe('off');
    expect(new StereoSetting({ storage: () => { throw new Error('denied'); } }).get()).toBe('off');
  });

  it('lists Off, Side by side, Top and bottom and Anaglyph', () => {
    expect(STEREO_OPTIONS.map((o) => [o.mode, o.label])).toEqual([['off', 'Off'], ['side-by-side', 'Side by side'], ['top-bottom', 'Top and bottom'], ['anaglyph', 'Anaglyph (red and cyan glasses)']]);
  });
});

describe('the 3D speed', () => {
  const env = (over: Partial<StereoSpeedEnv> = {}): StereoSpeedEnv & { store: ReturnType<typeof memory> } => {
    const store = memory();
    return { build: 'b1', storage: () => store, now: () => 1_000_000, hidden: () => false, probe: async () => ({ fps: 60, moduleUrl: 'mvc.wasm' }), store, ...over };
  };

  it('asks for 48 pictures a second: 24 pairs, a pair costing about a third more than a picture, with a margin of a half', () => {
    expect(STEREO_NEEDED_FPS).toBe(48);
    expect(stereoSpeedClass(60)).toBe('fast');
    expect(stereoSpeedClass(48)).toBe('fast');
    expect(stereoSpeedClass(40)).toBe('slow');
    expect(stereoSpeedClass(null)).toBe('unknown');
  });

  it('measures once, stores a clean answer for this build, and reads it back without probing', async () => {
    const e = env();
    const probe = vi.fn(e.probe);
    expect(await measureStereo({ ...e, probe })).toBe('fast');
    expect(JSON.parse(e.store.data.get(STEREO_SPEED_KEY)!)).toEqual({ build: 'b1', fps: 60, measuredAt: 1_000_000 });
    expect(await measureStereo({ ...e, probe, now: () => 1_000_000 + STEREO_SPEED_TTL_MS })).toBe('fast');
    expect(probe).toHaveBeenCalledTimes(1);
    // another build, or an old answer, is measured again
    expect(await measureStereo({ ...e, probe, build: 'b2' })).toBe('fast');
    expect(await measureStereo({ ...e, probe, build: 'b2', now: () => 1_000_000 + STEREO_SPEED_TTL_MS + 1 })).toBe('fast');
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('answers slow for a slow device and stores that too', async () => {
    const e = env({ probe: async () => ({ fps: 30, moduleUrl: 'mvc.wasm' }) });
    expect(await measureStereo(e)).toBe('slow');
    expect(JSON.parse(e.store.data.get(STEREO_SPEED_KEY)!).fps).toBe(30);
  });

  it('answers slow, storing nothing, when the probe could not decode the clip (it answers 0)', async () => {
    const e = env({ probe: async () => ({ fps: 0, moduleUrl: 'mvc.wasm' }) });
    expect(await measureStereo(e)).toBe('slow');
    expect(e.store.data.has(STEREO_SPEED_KEY)).toBe(false);
  });

  it('answers unknown and stores nothing when the page is hidden or the probe gives nothing or throws', async () => {
    for (const over of [{ hidden: () => true }, { probe: async () => null }, { probe: async () => { throw new Error('x'); } }] as Partial<StereoSpeedEnv>[]) {
      const e = env(over);
      expect(await measureStereo(e)).toBe('unknown');
      expect(e.store.data.has(STEREO_SPEED_KEY)).toBe(false);
    }
  });

  it('answers fast at once with the test flag, and unavailable with the other, probing nothing', async () => {
    const probe = vi.fn(async () => null);
    expect(await measureStereo(env({ probe, forceFast: true }))).toBe('fast');
    expect(await measureStereo(env({ probe, unavailable: true }))).toBe('unavailable');
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('applyStereoOutput', () => {
  it('sends nothing for a 3D mode no longer chosen when the measurement ends', async () => {
    const sent: unknown[] = [];
    const c = { setStereoOutput: (mode: string, d: boolean) => void sent.push([mode, d]) };
    let finish!: (v: 'fast') => void;
    const slowMeasure = () => new Promise<'fast'>((r) => (finish = r));
    let chosen: string = 'side-by-side';
    const first = applyStereoOutput(c, 'side-by-side', slowMeasure, () => chosen as never);
    chosen = 'off';
    await applyStereoOutput(c, 'off', slowMeasure, () => chosen as never);
    finish('fast');
    await first;
    expect(sent).toEqual([['off', false]]);
  });

  it('sends off without measuring', async () => {
    const sent: unknown[] = [];
    const measure = vi.fn(async () => 'fast' as const);
    await applyStereoOutput({ setStereoOutput: (mode, decodable) => void sent.push([mode, decodable]) }, 'off', measure, () => 'off');
    expect(sent).toEqual([['off', false]]);
    expect(measure).not.toHaveBeenCalled();
  });

  it('sends a 3D mode as decodable for a fast device and for one not measured yet, and not for a slow one or one without the decoder', async () => {
    for (const [speed, decodable] of [['fast', true], ['unknown', true], ['slow', false], ['unavailable', false]] as const) {
      const sent: unknown[] = [];
      await applyStereoOutput({ setStereoOutput: (mode, d) => void sent.push([mode, d]) }, 'top-bottom', async () => speed, () => 'top-bottom');
      expect(sent).toEqual([['top-bottom', decodable]]);
    }
  });
});
