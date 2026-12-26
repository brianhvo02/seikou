// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { INITIAL_SNAPSHOT, type PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { MASKED_TEXT, isPlaying, playOperation, popupOperation, speed } from './transport-model';

const at = (over: Partial<PlayerSnapshot>): PlayerSnapshot => ({ ...INITIAL_SNAPSHOT, engineState: 'playing', stillHeld: false, scanRate: 0, ...over });

describe('Play/Pause', () => {
  it('pauses a film that plays or buffers', () => {
    expect(playOperation(at({}))).toBe('pauseOn');
    expect(playOperation(at({ engineState: 'buffering' }))).toBe('pauseOn');
  });
  it('resumes a paused film, and releases a held still that is not paused', () => {
    expect(playOperation(at({ engineState: 'paused' }))).toBe('pauseOff');
    expect(playOperation(at({ stillHeld: true }))).toBe('stillOff');
  });
  it('needs no operation while scanning or idle', () => {
    expect(playOperation(at({ scanRate: 8 }))).toBeNull();
    expect(playOperation(at({ scanRate: 0.25 }))).toBeNull();
    expect(playOperation(at({ engineState: 'idle' }))).toBeNull();
  });
  it('shows Play, not Pause, in slow motion and in a still', () => {
    expect(isPlaying(at({}))).toBe(true);
    expect(isPlaying(at({ engineState: 'buffering' }))).toBe(true);
    expect(isPlaying(at({ scanRate: 0.25 }))).toBe(false);
    expect(isPlaying(at({ stillHeld: true }))).toBe(false);
    expect(isPlaying(at({ engineState: 'paused' }))).toBe(false);
  });
});

describe('Pop-up', () => {
  it('closes the menu only when one is up and the disc has a pop-up', () => {
    expect(popupOperation({ menuActive: true, popupAvailable: true })).toBe('popupOff');
    expect(popupOperation({ menuActive: true, popupAvailable: false })).toBe('popupOn');
    expect(popupOperation({ menuActive: false, popupAvailable: true })).toBe('popupOn');
  });
});

describe('the speed', () => {
  it('says the rate and which way, and nothing at normal speed', () => {
    expect(speed(8)).toEqual({ forward: true, slow: false, rate: '×8' });
    expect(speed(-2)).toEqual({ forward: false, slow: false, rate: '×2' });
    expect(speed(0.25)).toEqual({ forward: true, slow: true, rate: '×1/4' });
    expect(speed(0)).toBeNull();
  });
});

describe('a masked control', () => {
  it('says why', () => expect(MASKED_TEXT).toBe("The disc doesn't allow this here"));
});
