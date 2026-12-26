// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import type { DiscPlaces, PlaybackPlace } from '@seikou/nas/nas-api';
import { PLACE_TIMEOUT_MS } from '../../src/ui/nas/nas-client';
import { KeptTexts } from './kept-text';

const place = { discKey: 'f.lantern', playlistId: '00000', settings: { textFiles: [], textOn: false, textScale: 1 } } as unknown as PlaybackPlace;

describe('KeptTexts', () => {
  it('waits for the places no longer than a send may take', async () => {
    const nas = { putPlace: vi.fn(async () => 'stored' as const), playbackPlaces: vi.fn(async () => null) };
    await new KeptTexts(nas).putPlace(place);
    expect(nas.playbackPlaces).toHaveBeenCalledWith('f.lantern', { timeoutMs: PLACE_TIMEOUT_MS });
    expect(nas.putPlace).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the device is paired again while it asks', async () => {
    let answer = (_: DiscPlaces | null): void => {};
    const nas = { putPlace: vi.fn(async () => 'stored' as const), playbackPlaces: () => new Promise<DiscPlaces | null>((resolve) => (answer = resolve)) };
    const texts = new KeptTexts(nas);
    const sent = texts.putPlace(place);
    texts.clear();
    answer(null);
    await expect(sent).rejects.toThrow();
    expect(nas.putPlace).not.toHaveBeenCalled();
  });
});
