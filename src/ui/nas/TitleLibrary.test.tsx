// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { TitleSummary } from '@seikou/nas/nas-api';
import type { NasClient } from './nas-client';
import { TitleCard, TitleRow } from './TitleLibrary';

afterEach(cleanup);

const nas = { art: vi.fn() } as unknown as NasClient;

const title = (more: Partial<TitleSummary>): TitleSummary => ({
  id: 'anilist:1', kind: 'series', names: { english: 'Starfall Wanderer', romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2024, seasons: 1, discs: 2, addedAt: 0, own: false, ...more,
});

describe('a title\'s languages', () => {
  const languages = { audio: ['jpn', 'eng'], subtitles: ['eng'] };

  it('shows a card two-letter chips, audio first, each named in full', () => {
    render(<ul><TitleCard nas={nas} title={title({ languages })} onOpen={() => {}} /></ul>);
    const chips = within(screen.getByTestId('title-language-chips')).getAllByTitle(/: /);
    expect(chips.map((c) => c.textContent!.slice(0, 2))).toEqual(['JA', 'EN', 'EN']);
    expect(chips[0]!.getAttribute('title')).toBe('Japanese: audio');
    expect(chips[2]!.getAttribute('title')).toBe('English: subtitles');
  });

  it('spells the languages out on a row of the list', () => {
    render(<ul><TitleRow nas={nas} title={title({ languages })} onOpen={() => {}} /></ul>);
    expect(screen.getByTestId('disc-languages').textContent).toContain('English (audio and subtitles)');
  });

  it('shows nothing for a title whose languages are unknown', () => {
    render(<ul><TitleCard nas={nas} title={title({})} onOpen={() => {}} /><TitleRow nas={nas} title={title({})} onOpen={() => {}} /></ul>);
    expect(screen.queryByTestId('title-language-chips')).toBeNull();
    expect(screen.queryByTestId('disc-languages')).toBeNull();
  });
});
