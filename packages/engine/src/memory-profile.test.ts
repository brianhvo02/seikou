import { describe, expect, it } from 'vitest';
import { isConstrained, MEMORY_PROFILES } from './memory-profile';

describe('MEMORY_PROFILES', () => {
  it('constrained halves the frame queue for 4K streams only', () => {
    expect(MEMORY_PROFILES.constrained.maxQueuedFrames(3840)).toBe(4);
    expect(MEMORY_PROFILES.constrained.maxQueuedFrames(1920)).toBe(8);
  });

  it('desktop keeps the original limits', () => {
    const d = MEMORY_PROFILES.desktop;
    expect(d.maxQueuedFrames(3840)).toBe(8);
    expect([d.igPreloadLimitBytes, d.assEventCacheBytes, d.assLayerCacheBytes, d.assMaskCacheBytes, d.maxTextSupersampling]).toEqual([512 * 2 ** 20, 128 * 2 ** 20, 128 * 2 ** 20, 64 * 2 ** 20, 8]);
  });

  it("gives the BD-J worker's NAS reads their own small read-ahead (ruling R20)", () => {
    expect(MEMORY_PROFILES.desktop.bdjRemoteReadAheadBytes).toBe(16 * 2 ** 20);
    expect(MEMORY_PROFILES.constrained.bdjRemoteReadAheadBytes).toBe(8 * 2 ** 20);
    for (const p of Object.values(MEMORY_PROFILES)) expect(p.bdjRemoteReadAheadBytes).toBeLessThan(p.remoteReadAheadBytes);
  });

  it("the television's profile is the constrained one with lossless sound", () => {
    const { maxQueuedFrames: tvFrames, losslessAudio: tvLossless, ...tv } = MEMORY_PROFILES['constrained-lossless'];
    const { maxQueuedFrames: phoneFrames, losslessAudio: phoneLossless, ...phone } = MEMORY_PROFILES.constrained;
    expect(tv).toEqual(phone);
    expect([tvFrames(1920), tvFrames(3840)]).toEqual([phoneFrames(1920), phoneFrames(3840)]);
    expect([tvLossless, phoneLossless, MEMORY_PROFILES.desktop.losslessAudio]).toEqual([true, false, true]);
  });
});

describe('isConstrained', () => {
  it("is true of the phone's profile and of the television's", () => {
    expect([isConstrained('constrained'), isConstrained('constrained-lossless')]).toEqual([true, true]);
  });

  it('is false of the desktop', () => {
    expect(isConstrained('desktop')).toBe(false);
  });
});
