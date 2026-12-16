// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TitleSummary } from '@seikou/nas/nas-api';
import type { TitleOffer } from '@seikou/nas/offers';
import { FilterBar } from './FilterBar';

afterEach(cleanup);

const offer = (audio: string[], subtitles: string[], country: string | null): TitleOffer => ({ audio, subtitles, country });
const title = (id: string, offers?: TitleOffer[]): TitleSummary => ({
  id, kind: 'series', names: { english: id, romaji: null, native: null, synonyms: [], display: null },
  poster: null, year: 2024, seasons: 1, discs: 1, addedAt: 0, own: false, ...(offers ? { offers } : {}),
});

const TITLES = [
  title('a', [offer(['jpn'], ['eng'], 'JP')]),
  title('b', [offer(['jpn', 'eng'], ['eng'], 'US')]),
  title('c', [offer(['eng'], [], 'US')]),
];

const optionTexts = (testId: string): string[] => [...(screen.getByTestId(testId) as HTMLSelectElement).options].map((o) => o.textContent ?? '');

describe('FilterBar', () => {
  it('lists each picker with Any first and every entry with its count', () => {
    render(<FilterBar titles={TITLES} filters={{}} onChange={() => {}} />);
    expect(screen.getByLabelText('Audio')).toBe(screen.getByTestId('filter-audio'));
    expect(screen.getByLabelText('Subtitles')).toBe(screen.getByTestId('filter-subtitles'));
    expect(screen.getByLabelText('Country')).toBe(screen.getByTestId('filter-country'));
    expect(optionTexts('filter-audio')).toEqual(['Any', 'English (2)', 'Japanese (2)']);
    expect(optionTexts('filter-subtitles')).toEqual(['Any', 'English (2)']);
    expect(optionTexts('filter-country')).toEqual(['Any', 'Japan (1)', 'United States (2)']);
    expect(screen.queryByTestId('filter-clear')).toBeNull();
  });

  it('calls onChange with the value picked, keeping the others, and with it gone on Any', () => {
    const onChange = vi.fn();
    const { rerender } = render(<FilterBar titles={TITLES} filters={{ country: 'US' }} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('filter-audio'), { target: { value: 'jpn' } });
    expect(onChange).toHaveBeenLastCalledWith({ country: 'US', audio: 'jpn' });
    rerender(<FilterBar titles={TITLES} filters={{ country: 'US', audio: 'jpn' }} onChange={onChange} />);
    expect((screen.getByTestId('filter-audio') as HTMLSelectElement).value).toBe('jpn');
    fireEvent.change(screen.getByTestId('filter-country'), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ audio: 'jpn' });
  });

  it('counts with the other filters as they are', () => {
    render(<FilterBar titles={TITLES} filters={{ country: 'US' }} onChange={() => {}} />);
    expect(optionTexts('filter-audio')).toEqual(['Any', 'English (2)', 'Japanese (1)']);
  });

  it('offers Clear filters once one is set, which clears them all', () => {
    const onChange = vi.fn();
    render(<FilterBar titles={TITLES} filters={{ audio: 'jpn', subtitles: 'eng' }} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('filter-clear'));
    expect(screen.getByTestId('filter-clear').textContent).toBe('Clear filters');
    expect(onChange).toHaveBeenCalledWith({});
  });

  it('shows a set value no title has, with no titles', () => {
    render(<FilterBar titles={TITLES} filters={{ audio: 'fra' }} onChange={() => {}} />);
    expect((screen.getByTestId('filter-audio') as HTMLSelectElement).value).toBe('fra');
    expect(optionTexts('filter-audio')).toContain('French (0)');
  });

  it('shows nothing over titles with no offers and no filter set', () => {
    const { container } = render(<FilterBar titles={[title('x')]} filters={{}} onChange={() => {}} />);
    expect(container.innerHTML).toBe('');
  });
});
