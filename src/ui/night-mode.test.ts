// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { NIGHT_MODE_KEY, NightModeSetting } from './night-mode';

function storage(initial: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(initial));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as unknown as Storage;
}

describe('NightModeSetting', () => {
  it('is off with nothing saved, and off when storage is unavailable', () => {
    expect(new NightModeSetting({ storage: () => storage() }).get()).toBe(false);
    expect(new NightModeSetting({ storage: () => null }).get()).toBe(false);
    const throwing = new NightModeSetting({ storage: () => { throw new Error('denied'); } });
    expect(throwing.get()).toBe(false);
    throwing.choose(true);
    expect(throwing.get()).toBe(true); // holds for this page
  });

  it('saves "on" and removes the key for off', () => {
    const s = storage();
    const setting = new NightModeSetting({ storage: () => s });
    setting.choose(true);
    expect(s.getItem(NIGHT_MODE_KEY)).toBe('on');
    expect(new NightModeSetting({ storage: () => s }).get()).toBe(true);
    setting.choose(false);
    expect(s.getItem(NIGHT_MODE_KEY)).toBeNull();
  });

  it('tells its listeners on a change', () => {
    const setting = new NightModeSetting({ storage: () => storage() });
    let calls = 0;
    const stop = setting.subscribe(() => calls++);
    setting.choose(true);
    stop();
    setting.choose(false);
    expect(calls).toBe(1);
  });
});
