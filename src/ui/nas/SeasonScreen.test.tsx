// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DiscRef, DiscSlot, EditionSummary, FansubAlignment, FansubTitleState, SeasonDetail, StoredSubtitle } from '@seikou/nas/nas-api';
import type { NasClient } from './nas-client';
import { DiscList, SeasonScreen } from './SeasonScreen';
import { seasonLabel } from './title-model';
import { languageTag } from './subtitle-model';
import { EditionReloadError } from './edition-model';

afterEach(cleanup);

const SEASON: SeasonDetail = {
  id: 's1', label: 'Season 1', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: 'a:1', discs: [], extras: [], editions: [],
  episodes: [
    { number: 1, name: null, runtimeMin: 24, discId: 'd1', playlistId: '00001' },
    { number: 2, name: null, runtimeMin: 24, discId: 'd1', playlistId: '00002' },
  ],
};

const track = (id: string, trackName: string, episode: number, alignment: FansubAlignment): StoredSubtitle => ({
  id, name: `GroupA ${trackName}`, language: 'en', offsetMs: 0, fileName: `${id}.ass`, fileSize: 10, fonts: [],
  attachment: { kind: 'episode', discKey: 'f.k', playlistId: '0000' + episode, titleId: 't1', seasonId: 's1', episode },
  uploadedAt: 1,
  source: { kind: 'fansub', group: 'GroupA', tracker: 'x', rank: 'best', toshoFileId: 1, track: 0, trackName, alignment, linedUpOn: { discKey: 'f.k', playlistId: '0000' + episode } },
});

const NEVER_RUN: FansubTitleState = { titleId: 't1', lastRunAt: null, running: false, nothingFound: false, seasons: {}, episodes: {} };
const RAN: FansubTitleState = {
  titleId: 't1', lastRunAt: Date.now(), running: false, nothingFound: false,
  seasons: { s1: { bestGroup: 'GroupA', usedGroups: [{ group: 'GroupA', rank: 'best' }] } },
  episodes: { 's1#1': { status: 'attached' }, 's1#2': { status: 'not-found', reason: 'no-release' } },
};

function fakeNas(over: Partial<Record<string, unknown>> = {}): NasClient {
  return {
    titleProgress: vi.fn(async () => ({})),
    subtitlesForTitle: vi.fn(async () => []),
    fansubTitle: vi.fn(async () => NEVER_RUN),
    runFansubs: vi.fn(async () => RAN),
    undeleteFansubs: vi.fn(async () => {}),
    realignFansub: vi.fn(),
    originalFansubTiming: vi.fn(),
    manifest: vi.fn(),
    ...over,
  } as unknown as NasClient;
}

const show = (nas: NasClient, owner: boolean): void => {
  render(
    <SeasonScreen
      nas={nas} titleId="t1" seriesName="Starfall Wanderer" heading="Season 1" season={SEASON} seasonIds={['s1']}
      onBack={() => {}} onOpen={() => {}} owner={owner ? { nas, tmdb: false, onChanged: () => {} } : undefined}
    />,
  );
};

describe('a part of a season', () => {
  it('title shows Season N · Part M', async () => {
    const nas = fakeNas();
    const part = { ...SEASON, seasonNumber: 2, part: 1 };
    render(<SeasonScreen nas={nas} titleId="t1" seriesName="Ember Blade" heading={seasonLabel(part)} season={part} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} />);
    const screenEl = await screen.findByTestId('season-screen');
    expect(within(screenEl).getByRole('heading', { level: 2 }).textContent).toContain('Season 2 · Part 1');
  });
});

describe('fansubs on the season screen', () => {
  it('shows a guest no fansub line', async () => {
    const nas = fakeNas();
    show(nas, false);
    await screen.findByTestId('season-screen');
    expect(screen.queryByTestId('fansub-line')).toBeNull();
    expect(nas.fansubTitle).not.toHaveBeenCalled();
  });

  it('offers an owner Find fansubs on a title that never ran', async () => {
    show(fakeNas(), true);
    const button = await screen.findByTestId('fansub-run');
    expect(button.textContent).toBe('Find fansubs');
  });

  it('marks the rows with chips and what lined up after a run', async () => {
    const subs = [track('a', 'Full', 1, { kind: 'offset', offsetMs: 800, confidence: 1 }), track('b', 'Signs', 1, { kind: 'offset', offsetMs: 800, confidence: 1 })];
    const nas = fakeNas({ subtitlesForTitle: vi.fn(async () => subs) });
    show(nas, true);
    fireEvent.click(await screen.findByTestId('fansub-run'));
    await waitFor(() => expect(screen.getByTestId('fansub-line').textContent).toContain('GroupA (SeaDex best)'));
    const rows = screen.getAllByTestId('episode-row').map((r) => r.closest('li')!);
    expect(within(rows[0]!).getAllByTestId('fansub-chip').map((c) => c.textContent)).toEqual(['Full', 'Signs']);
    const mark = within(rows[0]!).getByTestId('fansub-mark');
    expect(mark.textContent).toBe('lined up · +0.8 s');
    expect(mark.getAttribute('data-tone')).toBe('ok');
    expect(within(rows[1]!).getByTestId('fansub-mark').textContent).toBe('not found');
    expect(screen.getByTestId('fansub-run').textContent).toBe('Find fansubs again');
  });

  it('drops the mark when the panel switches a track to its original timing', async () => {
    let subs = [track('a', 'Full', 1, { kind: 'offset', offsetMs: 800, confidence: 1 })];
    const nas = fakeNas({
      fansubTitle: vi.fn(async () => RAN),
      subtitlesForTitle: vi.fn(async () => subs),
      originalFansubTiming: vi.fn(async (id: string) => {
        subs = [track(id, 'Full', 1, { kind: 'original' })];
        return subs[0]!;
      }),
    });
    show(nas, true);
    const item = (): HTMLElement => screen.getAllByTestId('episode-row')[0]!.closest('li')!;
    await screen.findAllByTestId('episode-row');
    await waitFor(() => expect(within(item()).queryByTestId('fansub-mark')).not.toBeNull());
    fireEvent.click(within(item()).getByTestId('fansub-open'));
    fireEvent.click(await screen.findByTestId('fansub-original'));
    await waitFor(() => expect(nas.originalFansubTiming).toHaveBeenCalledWith('a'));
    await waitFor(() => expect(within(item()).queryByTestId('fansub-mark')).toBeNull());
    expect(within(item()).getAllByTestId('fansub-chip')).toHaveLength(1);
  });

  it('plays on a row tap and opens the fansubs from the button beside it', async () => {
    const opened: string[] = [];
    const nas = fakeNas({ fansubTitle: vi.fn(async () => RAN), subtitlesForTitle: vi.fn(async () => [track('a', 'Full', 1, { kind: 'offset', offsetMs: 0, confidence: 1 })]) });
    render(
      <SeasonScreen nas={nas} titleId="t1" seriesName="S" heading="Season 1" season={SEASON} seasonIds={['s1']} onBack={() => {}} onOpen={(d) => opened.push(d.name)} owner={{ nas, tmdb: false, onChanged: () => {} }} />,
    );
    const open = (await screen.findAllByTestId('fansub-open'))[0]!;
    expect(open.getAttribute('aria-label')).toBe('Fansubs for episode 1');
    fireEvent.click(screen.getAllByTestId('episode-row')[0]!);
    expect(opened).toHaveLength(1);
    expect(screen.queryByTestId('fansub-panel')).toBeNull();
    fireEvent.click(open);
    expect(await screen.findByTestId('fansub-panel')).toBeTruthy();
    expect(screen.queryByTestId('fansub-play')).toBeNull();
  });

  it('asks before bringing back deleted tracks, and only after a deletion in this session', async () => {
    const nas = fakeNas({ fansubTitle: vi.fn(async () => RAN) });
    show(nas, true);
    fireEvent.click(await screen.findByTestId('fansub-run'));
    await waitFor(() => expect(nas.runFansubs).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Bring back the tracks you deleted?')).toBeNull();
  });
});

describe('＋ Subtitles: Anime Tosho', () => {
  it("offers the search where the NAS takes a chosen release, starting from the series' name", async () => {
    const searchTosho = vi.fn(async () => []);
    const nas = fakeNas({ fansubTitle: vi.fn(async () => ({ ...NEVER_RUN, takesChosen: true })), searchTosho });
    show(nas, true);
    fireEvent.click(await screen.findByTestId('subtitle-add'));
    fireEvent.click(await screen.findByTestId('subtitle-upload-tosho'));
    expect(await screen.findByTestId('tosho-choose')).toBeTruthy();
    expect(searchTosho).toHaveBeenCalledWith('Starfall Wanderer', 't1');
    fireEvent.click(screen.getByTestId('subtitle-upload-files-instead'));
    expect(screen.getByTestId('subtitle-upload-files')).toBeTruthy();
  });

  it('offers none on an older NAS', async () => {
    show(fakeNas(), true);
    fireEvent.click(await screen.findByTestId('subtitle-add'));
    await screen.findByTestId('subtitle-upload-files');
    await Promise.resolve();
    expect(screen.queryByTestId('subtitle-upload-tosho')).toBeNull();
  });
});

describe('re-filed discs', () => {
  const copy = { discId: 'd1', root: 'Anime', folder: 'Willow Gate S2 Disc 1', displayName: null };
  const reread = { ...SEASON, discs: [{ number: 1, label: 'Disc 1', copies: [copy], rereadReason: 'Filed as Season 2 of Willow Gate Season 2', episodes: null }] };
  const render1 = (owner: boolean): void => {
    const nas = fakeNas();
    render(
      <SeasonScreen nas={nas} titleId="t1" seriesName="Willow Gate" heading="Season 2" season={reread} seasonIds={['s1']}
        onBack={() => {}} onOpen={() => {}} owner={owner ? { nas, tmdb: false, onChanged: () => {} } : undefined} />,
    );
  };

  it('a re-read disc shows Re-filed with its reason to owners', async () => {
    render1(true);
    fireEvent.click(await screen.findByRole('tab', { name: /Discs/ }));
    const mark = await screen.findByTestId('disc-refiled');
    expect(mark.textContent).toContain('Re-filed');
    expect(mark.textContent).toContain('Filed as Season 2 of Willow Gate Season 2');
  });

  it('shows a viewer no mark', async () => {
    render1(false);
    fireEvent.click(await screen.findByRole('tab', { name: /Discs/ }));
    await screen.findAllByTestId('disc-card');
    expect(screen.queryByTestId('disc-refiled')).toBeNull();
  });
});

describe('where a disc is listed', () => {
  const copy = { discId: 'd1', root: 'Anime', folder: 'Lantern Road Vol.5', displayName: null };
  const withDisc = { ...SEASON, discs: [{ number: 5, label: 'Vol.5', copies: [copy], rereadReason: null, episodes: null }] };
  const show1 = (owner: boolean): void => {
    const nas = fakeNas();
    render(
      <SeasonScreen nas={nas} titleId="t1" seriesName="Lantern Road" heading="Season 1" season={withDisc} seasonIds={['s1']}
        onBack={() => {}} onOpen={() => {}} owner={owner ? { nas, tmdb: false, onChanged: () => {} } : undefined} />,
    );
  };

  it('offers an owner Where this disc is listed on a series season’s disc copy', async () => {
    show1(true);
    fireEvent.click(await screen.findByRole('tab', { name: /Discs/ }));
    expect(screen.getByRole('button', { name: 'Where Lantern Road Vol.5 is listed' }).textContent).toBe('Where this disc is listed…');
  });

  it('offers a guest no such button', async () => {
    show1(false);
    fireEvent.click(await screen.findByRole('tab', { name: /Discs/ }));
    await screen.findAllByTestId('disc-card');
    expect(screen.queryByTestId('disc-listings')).toBeNull();
  });
});

describe('editions', () => {
  const copy = (id: string, folder: string): DiscRef => ({ discId: id, root: 'Anime', folder, displayName: null });
  const slot = (n: number, id: string, folder: string, episodes: DiscSlot['episodes']): DiscSlot => ({ number: n, label: `Disc ${n}`, copies: [copy(id, folder)], rereadReason: null, episodes });
  const edition = (key: string, label: string, audio: string[], subtitles: string[], shown: boolean, preferred: boolean): EditionSummary => ({
    key, label, region: null, publisher: null, catalogueNumbers: [], languages: { audio, subtitles }, discCount: 2, preferred, shown,
  });
  const JP = edition('set:jp', 'Japan · 6 discs', ['jpn'], [], true, true);
  const US = edition('set:us', 'US · 2 discs', ['jpn', 'eng'], ['eng'], false, false);
  const japan: SeasonDetail = {
    ...SEASON, episodes: null,
    discs: [slot(2, 'jp2', 'Paper Kite Vol.2', { first: 7, last: 12 }), slot(3, 'jp3', 'Paper Kite Vol.3', { first: 13, last: 13 })],
    editions: [JP, US],
  };
  const us: SeasonDetail = { ...japan, discs: [slot(1, 'us1', 'Paper Kite US Disc 1', { first: 1, last: 13 })], editions: [{ ...JP, shown: false }, { ...US, shown: true }] };

  it('disc rows show their episode range', async () => {
    render(<SeasonScreen nas={fakeNas()} titleId="t1" seriesName="Paper Kite" heading="Season 1" season={japan} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} />);
    const cards = await screen.findAllByTestId('disc-card');
    expect(cards.map((c) => c.querySelector('.title-row-name')!.textContent)).toEqual(['Disc 2 · Episodes 7–12', 'Disc 3 · Episode 13']);
  });

  it('a season with one edition shows no switch', async () => {
    const one = { ...SEASON, discs: [slot(1, 'd1', 'Kiln Road Disc 1', { first: 1, last: 2 })] };
    render(<SeasonScreen nas={fakeNas()} titleId="t1" seriesName="Kiln Road" heading="Season 1" season={one} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} onPickEdition={async () => {}} />);
    await screen.findByTestId('season-screen');
    expect(screen.queryByTestId('edition-switch')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Discs/ }));
    expect(screen.getByTestId('disc-card').querySelector('.title-row-name')!.textContent).toBe('Disc 1 · Episodes 1–2');
  });

  it('the switch saves the pick and shows that edition', async () => {
    const picked: (string | null)[] = [];
    const nas = fakeNas();
    const props = { nas, titleId: 't1', seriesName: 'Paper Kite', heading: 'Season 1', seasonIds: ['s1'], onBack: () => {}, onOpen: () => {} };
    const { rerender } = render(<SeasonScreen {...props} season={japan} onPickEdition={async (e) => void picked.push(e.key)} />);
    const options = await screen.findAllByTestId('edition-option');
    expect(options.map((o) => o.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(options.map((o) => within(o).getByTestId('edition-label').textContent)).toEqual(['Japan · 6 discs', 'US · 2 discs']);
    expect(options.map((o) => within(o).getByTestId('edition-languages').textContent)).toEqual(['Japanese only', 'English dub, English subs']);
    fireEvent.click(options[1]!);
    await waitFor(() => expect(picked).toEqual(['set:us']));
    // the title comes back with the picked edition shown
    rerender(<SeasonScreen {...props} season={us} onPickEdition={async (e) => void picked.push(e.key)} />);
    expect(screen.getAllByTestId('edition-option').map((o) => o.getAttribute('aria-checked'))).toEqual(['false', 'true']);
    expect(screen.getAllByTestId('disc-copy').map((c) => c.querySelector('.disc-copy-folder')!.textContent)).toEqual(['Paper Kite US Disc 1']);
    // picking the shown edition again sends nothing
    fireEvent.click(screen.getAllByTestId('edition-option')[1]!);
    expect(picked).toEqual(['set:us']);
  });

  it("tags an episode only with the uploads on the shown edition's discs", async () => {
    const withEpisodes = { ...japan, episodes: [{ number: 7, name: null, runtimeMin: 24, discId: 'jp2', playlistId: '00001' }] };
    const upload = (id: string, language: string, discKey: string): StoredSubtitle => ({
      id, name: id, language, offsetMs: 0, fileName: `${id}.srt`, fileSize: 1, fonts: [], uploadedAt: 1,
      attachment: { kind: 'episode', discKey, playlistId: '00001', titleId: 't1', seasonId: 's1', episode: 7 },
    });
    const nas = fakeNas({
      subtitlesForTitle: vi.fn(async () => [upload('a', 'en', 'd.jp2'), upload('b', 'fr', 'd.us1')]),
      // no streams to hash: a disc's key is its id
      manifest: vi.fn(async () => ({ files: [] })),
    });
    render(<SeasonScreen nas={nas} titleId="t1" seriesName="Paper Kite" heading="Season 1" season={withEpisodes} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} onPickEdition={async () => {}} />);
    await waitFor(() => expect(screen.getAllByTestId('episode-subtitle-tag').map((t) => t.textContent)).toEqual([languageTag('en')]));
  });

  it('says the title did not reload when the pick saved but the reload failed', async () => {
    render(<SeasonScreen nas={fakeNas()} titleId="t1" seriesName="Paper Kite" heading="Season 1" season={japan} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} onPickEdition={async () => Promise.reject(new EditionReloadError(new Error('The NAS is offline.')))} />);
    fireEvent.click((await screen.findAllByTestId('edition-option'))[1]!);
    const error = await screen.findByTestId('edition-error');
    expect(error.textContent).toBe('Your edition is saved, but the title couldn’t reload. The NAS is offline.');
    expect(error.textContent).not.toContain('couldn’t be changed');
  });

  it('reads an AniList title’s editions with Japanese as the original, whatever the stream order', async () => {
    const swapped = { ...japan, editions: [JP, { ...US, languages: { audio: ['eng', 'jpn'], subtitles: ['eng'] } }] };
    render(<SeasonScreen nas={fakeNas()} titleId="anilist:900" seriesName="Paper Kite" heading="Season 1" season={swapped} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} onPickEdition={async () => {}} />);
    expect((await screen.findAllByTestId('edition-languages')).map((l) => l.textContent)).toEqual(['Japanese only', 'English dub, English subs']);
  });

  it('a season with one edition listed shows no switch', async () => {
    render(<SeasonScreen nas={fakeNas()} titleId="t1" seriesName="Paper Kite" heading="Season 1" season={{ ...japan, editions: [JP] }} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} onPickEdition={async () => {}} />);
    await screen.findByTestId('season-screen');
    expect(screen.queryByTestId('edition-switch')).toBeNull();
  });

  it('says why a pick failed', async () => {
    render(<SeasonScreen nas={fakeNas()} titleId="t1" seriesName="Paper Kite" heading="Season 1" season={japan} seasonIds={['s1']} onBack={() => {}} onOpen={() => {}} onPickEdition={async () => Promise.reject(new Error('The NAS is offline.'))} />);
    fireEvent.click((await screen.findAllByTestId('edition-option'))[1]!);
    expect((await screen.findByTestId('edition-error')).textContent).toContain('The NAS is offline.');
  });
});

describe('disc languages', () => {
  const copy = (discId: string, more: Partial<DiscRef>): DiscRef => ({ discId, root: 'media5', folder: `Starfall Wanderer/${discId}`, displayName: null, dynamicRange: null, ...more });

  it("shows each copy's languages, marked", () => {
    const slot: DiscSlot = { number: 1, label: 'Disc 1', rereadReason: null, episodes: null, copies: [copy('JP', {}), copy('US', { languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] } })] };
    render(<DiscList season={SEASON} discs={[slot]} onOpen={() => {}} />);
    const copies = screen.getAllByTestId('disc-copy');
    expect(within(copies[0]!).queryByTestId('disc-languages')).toBeNull();
    const row = within(copies[1]!).getByTestId('disc-languages').textContent;
    expect(row).toContain('Japanese (audio)');
    expect(row).toContain('English (audio and subtitles)');
  });
});

describe('a disc of more than one film', () => {
  const copy: DiscRef = { discId: 'BOTH', root: 'media5', folder: 'Paper Kite Films', displayName: null, dynamicRange: null };

  it("opens the film's playlist where the slot names one, else the disc", () => {
    const onOpen = vi.fn();
    const slot = (playlistId?: string): DiscSlot => ({ number: null, label: 'Paper Kite Films', rereadReason: null, episodes: null, copies: [copy], ...(playlistId ? { playlistId } : {}) });
    render(<DiscList season={SEASON} discs={[slot('00002')]} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId('disc-copy'));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'BOTH' }), '00002');
    cleanup();
    render(<DiscList season={SEASON} discs={[slot()]} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId('disc-copy'));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'BOTH' }), undefined);
  });
});
