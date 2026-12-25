// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readVisualizer, saveVisualizer, VISUALIZER_KEY } from './visualizer';

function stubStorage(initial: Record<string, string> = {}): Map<string, string> {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
  return data;
}
function stubMotion(reduce: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)' }));
}

beforeEach(() => stubMotion(false));
afterEach(() => vi.unstubAllGlobals());

describe('the Visualizer setting', () => {
  it('is Beam by default', () => {
    stubStorage();
    expect(readVisualizer()).toBe('beam');
  });

  it('is Off by default when reduced motion is asked for, and a saved choice still wins', () => {
    stubMotion(true);
    stubStorage();
    expect(readVisualizer()).toBe('off');
    stubStorage({ [VISUALIZER_KEY]: 'score' });
    expect(readVisualizer()).toBe('score');
  });

  it('saves a choice under bluray-web:visualizer and reads it back', () => {
    const data = stubStorage();
    for (const mode of ['score', 'off', 'beam'] as const) {
      saveVisualizer(mode);
      expect(data.get('bluray-web:visualizer')).toBe(mode);
      expect(readVisualizer()).toBe(mode);
    }
  });

  it('ignores a saved value that is not one of the three', () => {
    stubStorage({ [VISUALIZER_KEY]: 'sparkle' });
    expect(readVisualizer()).toBe('beam');
  });

  it('works without storage', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(readVisualizer()).toBe('beam');
    expect(() => saveVisualizer('score')).not.toThrow();
  });
});

describe('VisualizerSetting', () => {
  it('holds the read choice, saves a pick and tells its listeners', async () => {
    const data = stubStorage({ [VISUALIZER_KEY]: 'score' });
    const { VisualizerSetting } = await import('./visualizer');
    const setting = new VisualizerSetting();
    expect(setting.get()).toBe('score');
    const seen = vi.fn();
    const stop = setting.subscribe(seen);
    setting.choose('off');
    expect(setting.get()).toBe('off');
    expect(data.get(VISUALIZER_KEY)).toBe('off');
    expect(seen).toHaveBeenCalledTimes(1);
    stop();
    setting.choose('beam');
    expect(seen).toHaveBeenCalledTimes(1);
  });
});
