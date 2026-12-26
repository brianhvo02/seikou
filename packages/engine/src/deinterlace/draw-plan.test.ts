// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { drawPlan } from './draw-plan';

describe('drawPlan', () => {
  const slots = { prev: 1, cur: 2, next: 3 };

  it('weaves a frame from itself', () => {
    expect(drawPlan({ kind: 'weave' }, slots, 'tff')).toEqual({ kind: 'rows', even: 2, odd: 2 });
  });

  it('matches the fields the field order pairs', () => {
    expect(drawPlan({ kind: 'match', with: 'prev' }, slots, 'tff')).toEqual({ kind: 'rows', even: 2, odd: 1 });
    expect(drawPlan({ kind: 'match', with: 'prev' }, slots, 'bff')).toEqual({ kind: 'rows', even: 1, odd: 2 });
    expect(drawPlan({ kind: 'match', with: 'next' }, slots, 'tff')).toEqual({ kind: 'rows', even: 3, odd: 2 });
    expect(drawPlan({ kind: 'match', with: 'next' }, slots, 'bff')).toEqual({ kind: 'rows', even: 2, odd: 3 });
  });

  it('gives the frame as coded for a match whose other frame is gone', () => {
    expect(drawPlan({ kind: 'match', with: 'prev' }, { prev: null, cur: 2, next: 3 }, 'tff')).toEqual({ kind: 'rows', even: 2, odd: 2 });
    expect(drawPlan({ kind: 'match', with: 'next' }, { prev: 1, cur: 2, next: null }, 'bff')).toEqual({ kind: 'rows', even: 2, odd: 2 });
  });

  it('keeps the field asked for and interpolates the other', () => {
    expect(drawPlan({ kind: 'interpolate', field: 'top' }, slots, 'tff')).toEqual({ kind: 'field', prev: 1, cur: 2, next: 3, parity: 0, dspParity: 1, intra: false });
    expect(drawPlan({ kind: 'interpolate', field: 'bottom' }, slots, 'tff')).toEqual({ kind: 'field', prev: 1, cur: 2, next: 3, parity: 1, dspParity: 0, intra: false });
  });

  it('interpolates a stream’s first field from its own frame alone, and only that one', () => {
    expect(drawPlan({ kind: 'interpolate', field: 'top' }, { prev: null, cur: 2, next: 3 }, 'tff')).toMatchObject({ prev: 2, intra: true });
    expect(drawPlan({ kind: 'interpolate', field: 'bottom' }, { prev: null, cur: 2, next: 3 }, 'tff')).toMatchObject({ prev: 2, intra: false });
    expect(drawPlan({ kind: 'interpolate', field: 'bottom' }, { prev: null, cur: 2, next: 3 }, 'bff')).toMatchObject({ prev: 2, parity: 1, dspParity: 1, intra: true });
  });

  it('puts the frame itself in the place of a missing next one', () => {
    expect(drawPlan({ kind: 'interpolate', field: 'top' }, { prev: 1, cur: 2, next: null }, 'tff')).toMatchObject({ next: 2 });
  });
});
