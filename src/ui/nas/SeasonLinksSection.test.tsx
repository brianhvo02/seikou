// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SeasonLinkItem, SeasonLinks } from '@seikou/nas/nas-api';
import { SeasonLinksSection } from './SeasonLinksSection';

afterEach(cleanup);

const conflict: SeasonLinkItem = {
  titleId: 'anilist:1',
  titleName: 'Ember Blade',
  prequel: { id: 'anilist:1', name: 'Ember Blade Season 3', label: { season: 3, part: null } },
  entry: { id: 'anilist:2', name: 'Ember Blade Season 3 Part 2', label: { season: 4, part: 2 } },
  tmdb: { prequel: { tv: 77, season: 3 }, entry: { tv: 77, season: 3 } },
  mapping: 'same',
  marker: 'Part 2',
  owner: null,
};

function fake(state: SeasonLinks) {
  let current = state;
  const setSeasonLink = vi.fn(async (id: string, as: 'part' | 'season' | null) => {
    const all = [...current.conflicts, ...current.decided];
    const it = all.find((x) => x.entry.id === id)!;
    const moved = { ...it, owner: as };
    current = {
      conflicts: as === null ? [moved] : [],
      decided: as === null ? [] : [moved],
    };
  });
  const seasonLinks = vi.fn(async () => current);
  return { setSeasonLink, seasonLinks };
}

it('lists a conflict with its signals and two buttons, and a click saves it and moves it to Decided', async () => {
  const admin = fake({ conflicts: [conflict], decided: [] });
  render(<SeasonLinksSection nas={{ admin }} />);
  expect((await screen.findByTestId('season-link')).textContent).toContain('Ember Blade Season 3 → Ember Blade Season 3 Part 2');
  expect(screen.getByTestId('season-link-signals').textContent).toBe('TMDB: same season · Name: “Part 2”');
  expect(screen.getByTestId('season-link-part').textContent).toBe('Part of Season 3');
  expect(screen.getByTestId('season-link-season').textContent).toBe('Its own season');
  fireEvent.click(screen.getByTestId('season-link-part'));
  await waitFor(() => expect(screen.getByText('Nothing to check')).toBeTruthy());
  expect(admin.setSeasonLink).toHaveBeenCalledWith('anilist:2', 'part');
  const decided = screen.getByTestId('season-links-decided') as HTMLDetailsElement;
  expect(decided.open).toBe(false);
  expect(decided.textContent).toContain('Ember Blade Season 3 Part 2');
});

it('undoes a decided link with null', async () => {
  const admin = fake({ conflicts: [], decided: [{ ...conflict, owner: 'season' }] });
  render(<SeasonLinksSection nas={{ admin }} />);
  fireEvent.click(await screen.findByTestId('season-link-undo'));
  await waitFor(() => expect(admin.setSeasonLink).toHaveBeenCalledWith('anilist:2', null));
  await waitFor(() => expect(screen.getAllByTestId('season-link-part')).toHaveLength(1));
});

it('shows Nothing to check for an empty list and an error when a save fails', async () => {
  const empty = { seasonLinks: async () => ({ conflicts: [], decided: [] }), setSeasonLink: async () => {} };
  render(<SeasonLinksSection nas={{ admin: empty }} />);
  expect(await screen.findByText('Nothing to check')).toBeTruthy();
  cleanup();
  const admin = {
    seasonLinks: async () => ({ conflicts: [conflict], decided: [] }),
    setSeasonLink: async () => {
      throw new Error('boom');
    },
  };
  render(<SeasonLinksSection nas={{ admin }} />);
  fireEvent.click(await screen.findByTestId('season-link-season'));
  expect((await screen.findByTestId('season-links-error')).textContent).toBe("Couldn't save the season link: boom");
});

it('offers the opposite choice on a decided link and keeps a conflict whose save failed', async () => {
  const admin = fake({ conflicts: [], decided: [{ ...conflict, owner: 'season' }] });
  render(<SeasonLinksSection nas={{ admin }} />);
  await screen.findByTestId('season-links-decided');
  expect(screen.getByTestId('season-link-change').textContent).toBe('Part of Season 3');
  fireEvent.click(screen.getByTestId('season-link-change'));
  await waitFor(() => expect(admin.setSeasonLink).toHaveBeenCalledWith('anilist:2', 'part'));
  cleanup();
  const partDecided = fake({ conflicts: [], decided: [{ ...conflict, owner: 'part' }] });
  render(<SeasonLinksSection nas={{ admin: partDecided }} />);
  await screen.findByTestId('season-links-decided');
  expect(screen.getByTestId('season-link-change').textContent).toBe('Its own season');
  fireEvent.click(screen.getByTestId('season-link-change'));
  await waitFor(() => expect(partDecided.setSeasonLink).toHaveBeenCalledWith('anilist:2', 'season'));
});

it('keeps the item in conflicts when the save fails, and says so when only the reload fails', async () => {
  const failing = {
    seasonLinks: async () => ({ conflicts: [conflict], decided: [] }),
    setSeasonLink: async () => {
      throw new Error('boom');
    },
  };
  render(<SeasonLinksSection nas={{ admin: failing }} />);
  fireEvent.click(await screen.findByTestId('season-link-part'));
  await screen.findByTestId('season-links-error');
  expect(screen.getAllByTestId('season-link')).toHaveLength(1);
  cleanup();
  let calls = 0;
  const reload = {
    seasonLinks: async () => {
      if (calls++ > 0) throw new Error('offline');
      return { conflicts: [conflict], decided: [] };
    },
    setSeasonLink: async () => {},
  };
  render(<SeasonLinksSection nas={{ admin: reload }} />);
  fireEvent.click(await screen.findByTestId('season-link-part'));
  expect((await screen.findByTestId('season-links-error')).textContent).toBe("Saved, but couldn't reload the list: offline");
});
