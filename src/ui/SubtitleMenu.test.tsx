// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FansubBatch, ToshoReleaseFiles, ToshoSearchResult } from '@seikou/nas/nas-api';
import type { SubtitlesState } from '@seikou/engine/controller/player-controller';
import { SubtitleMenu, type SubtitleBatch } from './SubtitleMenu';
import type { ToshoSearch } from './ToshoSearch';

afterEach(cleanup);

const subtitles: SubtitlesState = { pg: [], text: null, selected: 'off', scale: 1 };
const results: ToshoSearchResult[] = [
  { id: 7001, title: '[GroupA] Starfall Wanderer (BD 1080p)', date: 1_700_000_000, seadex: 'best' },
  { id: 7002, title: '[GroupB] Starfall Wanderer (WEB 1080p)', date: 1_600_000_000, seadex: null },
];
const files: ToshoReleaseFiles['files'] = [
  { id: 7101, name: 'ep1.mkv', episode: 1, tracks: [{ track: 1, language: 'spa', name: 'Completo' }, { track: 0, language: 'eng', name: 'Full' }] },
  { id: 7102, name: 'ep2.mkv', episode: 2, tracks: [{ track: 0, language: 'eng', name: 'Full' }] },
];
const listing = (matchedFileId: number | null): ToshoReleaseFiles => ({ release: results[0]!, files, matchedFileId });

function menu(search: Partial<ToshoSearch> | null) {
  const full: ToshoSearch | null = search && {
    query: 'Starfall Wanderer',
    search: vi.fn(async () => results),
    release: vi.fn(async () => listing(7101)),
    pick: vi.fn(async () => true),
    pickStage: vi.fn(async () => 'none' as const),
    otherEpisodes: vi.fn(async () => 0),
    startBatch: vi.fn(async () => undefined),
    active: null,
    ...search,
  };
  const view = render(
    <SubtitleMenu
      subtitles={subtitles} isMasked={() => false} chapters={[]} nowUs={0} showingFile={null} search={full}
      onSelect={() => {}} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={() => {}} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
    />,
  );
  fireEvent.click(screen.getByTestId('subtitle-menu'));
  return { search: full, view };
}

const trackNames = (): string[] => screen.getAllByTestId(/^tosho-track-/).map((b) => b.textContent ?? '');

describe('SubtitleMenu: Search Anime Tosho', () => {
  it('shows the entry only when the menu has a search', () => {
    menu(null);
    expect(screen.queryByTestId('subtitle-tosho')).toBeNull();
    cleanup();
    menu({});
    expect(screen.getByTestId('subtitle-tosho').textContent).toBe('Search Anime Tosho…');
  });

  it("searches with the box's words, badges SeaDex releases, and lists the matched file's tracks, English first", async () => {
    const { search } = menu({});
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    expect((screen.getByTestId('tosho-query') as HTMLInputElement).value).toBe('Starfall Wanderer');
    expect(await screen.findByTestId('tosho-release-7001')).toBeTruthy();
    expect(search!.search).toHaveBeenCalledWith('Starfall Wanderer');
    expect(screen.getByTestId('tosho-release-7001').textContent).toContain('SeaDex best');
    expect(screen.getByTestId('tosho-release-7002').textContent).not.toContain('SeaDex');
    fireEvent.click(screen.getByTestId('tosho-release-7001'));
    await waitFor(() => expect(trackNames()).toEqual(['English · Full', 'Spanish · Completo']));
    expect(search!.release).toHaveBeenCalledWith(7001);
    expect(screen.getByTestId('tosho-back').textContent).toContain('Episode 1');
  });

  it('lists the files first when no file matched the episode, and Back goes up a step at a time', async () => {
    menu({ release: vi.fn(async () => listing(null)) });
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    fireEvent.click(await screen.findByTestId('tosho-release-7001'));
    fireEvent.click(await screen.findByTestId('tosho-file-7102'));
    await waitFor(() => expect(trackNames()).toEqual(['English · Full']));
    fireEvent.click(screen.getByTestId('tosho-back'));
    expect(await screen.findByTestId('tosho-file-7101')).toBeTruthy();
    fireEvent.click(screen.getByTestId('tosho-back'));
    expect(await screen.findByTestId('tosho-release-7002')).toBeTruthy();
    fireEvent.click(screen.getByTestId('tosho-back'));
    expect(screen.getByTestId('subtitle-tosho')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('subtitle-tosho'));
  });

  it("shows the pick's bar while it goes, then checks the track", async () => {
    let finish!: (placed: boolean) => void;
    const pick = vi.fn(() => new Promise<boolean>((r) => (finish = r)));
    const { search, view } = menu({ pick });
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    fireEvent.click(await screen.findByTestId('tosho-release-7001'));
    fireEvent.click(await screen.findByTestId('tosho-track-7101-0'));
    expect(pick).toHaveBeenCalledWith(7001, 7101, { track: 0, language: 'eng', name: 'Full' }, expect.anything(), expect.anything());
    expect(screen.getByRole('progressbar', { name: 'Subtitle pick' }).getAttribute('aria-valuetext')).toBe('Downloading');
    finish(true);
    await waitFor(() => expect(screen.queryByTestId('tosho-status')).toBeNull());
    // the player marks the pick active once it is the text set
    view.rerender(
      <SubtitleMenu
        subtitles={subtitles} isMasked={() => false} chapters={[]} nowUs={0} showingFile={null} search={{ ...search!, active: { fileId: 7101, track: 0 } }}
        onSelect={() => {}} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={() => {}} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
      />,
    );
    expect(screen.getByTestId('tosho-track-7101-0').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('tosho-track-7101-1').getAttribute('aria-checked')).toBe('false');
  });

  it('searches again with Enter in the box, and reaches the results with the arrow keys', async () => {
    const { search } = menu({});
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    const box = screen.getByTestId('tosho-query') as HTMLInputElement;
    await screen.findByTestId('tosho-release-7001');
    fireEvent.change(box, { target: { value: 'Starfall' } });
    fireEvent.submit(box.form!);
    await waitFor(() => expect(search!.search).toHaveBeenLastCalledWith('Starfall'));
    box.focus();
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('tosho-release-7001'));
  });

  it('waits with an empty box when there are no words to search with', async () => {
    const { search } = menu({ query: '' });
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    expect((screen.getByTestId('tosho-query') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('tosho-message')).toBeNull();
    expect(search!.search).not.toHaveBeenCalled();
  });

  it('keeps the focus on the picked track while it lines up, and takes no second pick meanwhile', async () => {
    let finish!: (placed: boolean) => void;
    const pick = vi.fn(() => new Promise<boolean>((r) => (finish = r)));
    menu({ pick });
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    fireEvent.click(await screen.findByTestId('tosho-release-7001'));
    const full = await screen.findByTestId('tosho-track-7101-0');
    full.focus();
    fireEvent.click(full);
    expect(document.activeElement).toBe(full);
    expect(full.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(screen.getByTestId('tosho-track-7101-1'));
    expect(pick).toHaveBeenCalledTimes(1);
    finish(true);
    await waitFor(() => expect(screen.queryByTestId('tosho-status')).toBeNull());
    expect(document.activeElement).toBe(full);
  });

  it("says so when Anime Tosho can't be reached", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    menu({ search: vi.fn(async () => { throw new Error('offline'); }) });
    fireEvent.click(screen.getByTestId('subtitle-tosho'));
    await waitFor(() => expect(screen.getByTestId('tosho-message').textContent).toBe("Couldn't reach Anime Tosho."));
    warn.mockRestore();
  });
});

describe('SubtitleMenu: a season batch', () => {
  const batch = (state: FansubBatch['state']): FansubBatch => ({
    id: 'b1',
    state,
    items: Array.from({ length: 11 }, (_, i) => ({
      episode: i + 2,
      discKey: 'd',
      playlistId: '00001',
      status: i < 5 ? ('ready' as const) : i === 5 ? ('failed' as const) : ('queued' as const),
      ...(i === 5 ? { reason: 'unavailable' as const } : {}),
    })),
  });
  const draw = (row: SubtitleBatch | null) =>
    render(
      <SubtitleMenu
        subtitles={subtitles} isMasked={() => false} chapters={[]} nowUs={0} showingFile={null} batch={row}
        onSelect={() => {}} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={() => {}} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
      />,
    );

  it('shows a running batch with its bar, its counts and Stop', () => {
    const onStop = vi.fn();
    draw({ batch: batch('running'), onStop, onDismiss: vi.fn() });
    fireEvent.click(screen.getByTestId('subtitle-menu'));
    const row = screen.getByTestId('subtitle-batch');
    expect(row.textContent).toContain('Subtitles for 11 episodes');
    const bar = screen.getByRole('progressbar', { name: 'Subtitles for 11 episodes' }) as HTMLProgressElement;
    expect(bar.value).toBe(5);
    expect(bar.max).toBe(11);
    expect(screen.getByTestId('subtitle-batch-text').textContent).toBe('5 ready · 1 failed');
    expect(row.textContent).toContain("Episode 7: couldn't reach Anime Tosho");
    expect(screen.queryByRole('menuitem', { name: 'Dismiss' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('keeps a finished batch until Dismiss', () => {
    const onDismiss = vi.fn();
    const view = draw({ batch: batch('done'), onStop: vi.fn(), onDismiss });
    fireEvent.click(screen.getByTestId('subtitle-menu'));
    expect(screen.getByTestId('subtitle-batch')).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Stop' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    view.rerender(
      <SubtitleMenu
        subtitles={subtitles} isMasked={() => false} chapters={[]} nowUs={0} showingFile={null} batch={null}
        onSelect={() => {}} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={() => {}} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
      />,
    );
    expect(screen.queryByTestId('subtitle-batch')).toBeNull();
  });
});

describe('SubtitleMenu: other tracks of a picked MKV', () => {
  it('lists them and picks one by its track number', () => {
    const pick = vi.fn();
    const track = (number: number, language: string) => ({ number, kind: 'ass' as const, name: null, language, isDefault: false, isForced: false, dialogueLines: 1, text: '' });
    render(
      <SubtitleMenu
        subtitles={subtitles} isMasked={() => false} chapters={[]} nowUs={0} showingFile={null}
        mkvTracks={[{ source: 'Show 01.mkv', track: track(3, 'jpn'), current: true }, { source: 'Show 01.mkv', track: track(5, 'eng'), current: false }]} onPickMkvTrack={pick}
        onSelect={() => {}} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={() => {}} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('subtitle-menu'));
    const rows = screen.getAllByTestId('mkv-track');
    expect(rows.map((r) => r.getAttribute('data-track'))).toEqual(['3', '5']);
    expect((rows[0] as HTMLButtonElement).disabled).toBe(true);
    expect(rows[0]!.getAttribute('aria-current')).toBe('true');
    fireEvent.click(rows[1]!);
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ track: expect.objectContaining({ number: 5 }) }));
  });
});

describe('SubtitleMenu: text subtitles (TextST)', () => {
  const draw = (state: SubtitlesState, onTextStStyle = vi.fn(), onSelect = vi.fn()) => {
    render(
      <SubtitleMenu
        subtitles={state} isMasked={() => false} chapters={[]} nowUs={0} showingFile={null}
        onSelect={onSelect} onTextStStyle={onTextStStyle} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={() => {}} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('subtitle-menu'));
    return { onTextStStyle, onSelect };
  };
  const base: SubtitlesState = { pg: [{ index: 3, language: 'eng' }, { index: 4, language: 'fra' }], text: null, selected: { pg: 3 }, scale: 1 };

  it('lists a text subtitle stream among the disc tracks by language, and picks it as a track', () => {
    const { onSelect } = draw(base);
    expect(screen.getByTestId('subtitle-pg-4').textContent).toBe('French');
    fireEvent.click(screen.getByTestId('subtitle-pg-4'));
    expect(onSelect).toHaveBeenCalledWith({ kind: 'pg', stream: 4 });
  });

  it('greys out a track the player cannot show, with its codec named', () => {
    const { onSelect } = draw({ ...base, pg: [...base.pg, { index: 5, language: 'eng', name: 'Signs', playable: false, codec: 'Lumen' }] });
    const row = screen.getByTestId('subtitle-pg-5') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.textContent).toBe('Signs · English · Lumen');
    fireEvent.click(row);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('has no Text style group without style labels', () => {
    draw(base);
    expect(screen.queryByTestId('textst-style-group')).toBeNull();
    expect(screen.queryByTestId('textst-style-default')).toBeNull();
  });

  it('lists the disc default and each label, marks the chosen one and picks by index', () => {
    const { onTextStStyle } = draw({ ...base, textStStyleLabels: ['Larger text', 'Higher', 'Style 3'], textStStyle: 1 });
    expect(screen.getByTestId('textst-style-group').textContent).toBe('Text style');
    expect(screen.getByTestId('textst-style-default').textContent).toBe('As the disc sets it');
    expect(screen.getByTestId('textst-style-default').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('textst-style-1').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('textst-style-0').textContent).toBe('Larger text');
    fireEvent.click(screen.getByTestId('textst-style-0'));
    expect(onTextStStyle).toHaveBeenCalledWith(0);
  });

  it('picks the disc default as null', () => {
    const { onTextStStyle } = draw({ ...base, textStStyleLabels: ['Larger text'], textStStyle: 0 });
    fireEvent.click(screen.getByTestId('textst-style-default'));
    expect(onTextStStyle).toHaveBeenCalledWith(null);
  });
});

describe('a typed delay', () => {
  const withFiles: SubtitlesState = {
    ...subtitles,
    selected: 'text',
    text: { files: [{ name: 'ep1.ass', format: 'ass', cues: 300, startUs: 0, offsetMs: 400 }, { name: 'ep2.ass', format: 'ass', cues: 310, startUs: 1_440_000_000, offsetMs: 0 }], missingFonts: [], episodeStarts: [0, 1_440_000_000] },
  };
  const draw = (onShift: (file: number, deltaMs: number) => void): void => {
    render(
      <SubtitleMenu
        subtitles={withFiles} isMasked={() => false} chapters={[]} nowUs={0} showingFile={0}
        onSelect={() => {}} onLoadFiles={() => {}} onAddFonts={() => {}} onShift={onShift} onStart={() => {}} onScale={() => {}} onRemove={() => {}} onOpenChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('subtitle-menu'));
  };

  it('shows each file\'s delay, and sets the one typed on Enter', () => {
    const onShift = vi.fn();
    draw(onShift);
    expect(screen.getByTestId('subtitle-offset').textContent).toBe('+0.4 s');
    fireEvent.click(screen.getByTestId('subtitle-offset-1'));
    const field = screen.getByTestId('subtitle-offset-1-input') as HTMLInputElement;
    expect(field.value).toBe('0.0');
    fireEvent.change(field, { target: { value: '-1.25' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onShift).toHaveBeenCalledWith(1, -1250);
    expect(screen.queryByTestId('subtitle-offset-1-input')).toBeNull();
  });

  it('moves a file from its delay to the one typed, and leaves it on Escape or unreadable text', () => {
    const onShift = vi.fn();
    draw(onShift);
    fireEvent.click(screen.getByTestId('subtitle-offset'));
    fireEvent.change(screen.getByTestId('subtitle-offset-input'), { target: { value: '900ms' } });
    fireEvent.blur(screen.getByTestId('subtitle-offset-input'));
    expect(onShift).toHaveBeenCalledWith(0, 500);
    onShift.mockClear();
    fireEvent.click(screen.getByTestId('subtitle-offset'));
    fireEvent.change(screen.getByTestId('subtitle-offset-input'), { target: { value: '2' } });
    fireEvent.keyDown(screen.getByTestId('subtitle-offset-input'), { key: 'Escape' });
    fireEvent.click(screen.getByTestId('subtitle-offset'));
    fireEvent.change(screen.getByTestId('subtitle-offset-input'), { target: { value: 'later' } });
    fireEvent.keyDown(screen.getByTestId('subtitle-offset-input'), { key: 'Enter' });
    expect(onShift).not.toHaveBeenCalled();
  });
});
