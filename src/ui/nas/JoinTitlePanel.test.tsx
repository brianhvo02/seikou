// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TitleSummary } from '@seikou/nas/nas-api';
import { joinCandidates, JoinTitlePanel } from './JoinTitlePanel';

afterEach(cleanup);

// Every title here is made up.
const title = (id: string, english: string, kind: TitleSummary['kind'] = 'series', year = 2020): TitleSummary => ({
  id, kind, names: { english, romaji: null, native: null, synonyms: [], display: null }, poster: null, year, seasons: 1, discs: 1, addedAt: 1, own: false,
});
const SELF = title('anilist:1', 'Willow Gate');
const LIBRARY = [SELF, title('anilist:7', 'Harbour Lights', 'series', 2019), title('anilist:9', 'Quiet Orchard'), title('anilist:12', 'Lantern Road', 'movie'), title('tmdb:tv:4', 'Salt Road'), title('anilist:5~split', 'Harbour Lights Side')];

function show(joinTitles = vi.fn(async () => 'anilist:1~>anilist:7')) {
  const onJoined = vi.fn();
  const onCancel = vi.fn();
  render(<JoinTitlePanel nas={{ titles: async () => LIBRARY, admin: { joinTitles } }} title={SELF} onJoined={onJoined} onCancel={onCancel} />);
  return { joinTitles, onJoined, onCancel };
}

describe('joinCandidates', () => {
  it('offers the other AniList series, by name, narrowed by every word typed', () => {
    expect(joinCandidates(LIBRARY, SELF.id, '').map((t) => t.id)).toEqual(['anilist:7', 'anilist:9']);
    expect(joinCandidates(LIBRARY, SELF.id, 'lights harb').map((t) => t.id)).toEqual(['anilist:7']);
    expect(joinCandidates(LIBRARY, SELF.id, 'nothing')).toEqual([]);
  });
});

describe('JoinTitlePanel', () => {
  it('joins the picked title after this one, and tells the screen which comes first', async () => {
    const t = show();
    fireEvent.click(await screen.findByTestId('join-pick-anilist:7'));
    expect((screen.getByTestId('join-after') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId('join-confirm'));
    await waitFor(() => expect(t.onJoined).toHaveBeenCalledWith('anilist:1'));
    expect(t.joinTitles).toHaveBeenCalledWith('anilist:1', 'anilist:7');
  });

  it('joins this title after the picked one when that comes first', async () => {
    const t = show();
    fireEvent.click(await screen.findByTestId('join-pick-anilist:7'));
    fireEvent.click(screen.getByTestId('join-before'));
    fireEvent.click(screen.getByTestId('join-confirm'));
    await waitFor(() => expect(t.onJoined).toHaveBeenCalledWith('anilist:7'));
    expect(t.joinTitles).toHaveBeenCalledWith('anilist:7', 'anilist:1');
  });

  it("can't join before a title is picked, shows the NAS's refusal, and cancels", async () => {
    const t = show(vi.fn(async () => { throw new Error("These two can't be joined."); }));
    await screen.findByTestId('join-pick-anilist:7');
    expect((screen.getByTestId('join-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('join-search'), { target: { value: 'orchard' } });
    expect(screen.queryByTestId('join-pick-anilist:7')).toBeNull();
    fireEvent.click(screen.getByTestId('join-pick-anilist:9'));
    fireEvent.click(screen.getByTestId('join-confirm'));
    expect((await screen.findByRole('alert')).textContent).toBe("These two can't be joined.");
    expect(t.onJoined).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('join-cancel'));
    expect(t.onCancel).toHaveBeenCalled();
  });
});
