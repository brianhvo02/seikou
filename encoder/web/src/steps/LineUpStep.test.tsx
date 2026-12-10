// SPDX-License-Identifier: LGPL-3.0-or-later
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useCallback, useReducer, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerSnapshot } from '@seikou/engine';
import { ApiError, type HelperApi } from '../api';
import type { AlignAnswer, EpisodesAnswer, FansubAlignment, ReleaseAnswer, SessionInfo, TitleHit } from '../api-types';
import { initialState, reduce, type HelperAction } from '../helper-model';
import type { PlayerLike } from '../player/use-controller';
import { LineUpStep } from './LineUpStep';
import { sessionKey } from './lineup-model';

const hit: TitleHit = { alId: 900101, title: 'Lantern Harbor', nativeTitle: null, year: 2021, format: 'TV', episodes: 2, poster: null };
const release: ReleaseAnswer = {
  key: 'tosho-11',
  source: 'tosho',
  label: 'GroupA release',
  group: 'GroupA',
  files: [
    {
      id: 'f1',
      name: 'Lantern Harbor - 01.mkv',
      tracks: [
        { id: '2', name: 'Full dialogue', language: 'eng', path: 'a/1/2.ass', kind: 'full', dialogueLines: 300 },
        { id: '3', name: 'Signs and songs', language: 'eng', path: 'a/1/3.ass', kind: 'signs', dialogueLines: 20 },
      ],
    },
    { id: 'f2', name: 'Lantern Harbor - 02.mkv', tracks: [{ id: '2', name: 'Full dialogue', language: 'eng', path: 'a/2/2.ass', kind: 'full', dialogueLines: 280 }] },
  ],
  fonts: [{ name: 'Harbor Sans.ttf', path: 'fonts/harbor.ttf' }],
  match: {
    rows: [
      { episode: 1, fileId: 'f1', candidates: ['f1'] },
      { episode: 2, fileId: 'f2', candidates: ['f2'] },
    ],
    unmatched: [],
  },
};

const session = (toolsReady = true): SessionInfo => ({ discKey: 'f.abc', label: 'HARBOR_1', playlistId: '00000', episodeSpec: '1-3,4-5', toolsReady });
const episodes: EpisodesAnswer = {
  episodes: [
    { index: 1, startUs: 0, durationUs: 60_000_000, chapters: [{ startUs: 0 }] },
    { index: 2, startUs: 60_000_000, durationUs: 40_000_000, chapters: [{ startUs: 60_000_000 }] },
  ],
  audio: [{ pid: 4352, codingType: 0x80, language: 'jpn' }],
  pgCount: 0,
};

const ASS = '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,Hello\n';

function fakeApi(align: HelperApi['align'], lineUpFetch: HelperApi['lineUpFetch'] = async () => null): HelperApi {
  const notCalled = () => Promise.reject(new Error('not expected'));
  return {
    session: notCalled,
    episodes: notCalled,
    searchTitles: notCalled,
    episodeTitles: notCalled,
    seadex: notCalled,
    searchTosho: notCalled,
    fetchRelease: notCalled,
    download: notCalled,
    cancelDownload: notCalled,
    upload: notCalled,
    release: notCalled,
    align: vi.fn(align),
    lineUpFetch: vi.fn(lineUpFetch),
    subtitleUrl: vi.fn((episode: number, rel: string, file: string, track: string, timing: FansubAlignment) => `/sub/${episode}/${rel}/${file}/${track}/${timing.kind}`),
    fontUrl: vi.fn((rel: string, name: string) => `/font/${rel}/${encodeURIComponent(name)}`),
    record: notCalled,
    saveRecord: notCalled,
    episodeInfo: vi.fn(async () => null),
    saveEpisodeInfo: notCalled,
    remoteDisc: vi.fn(async (discKey: string) => ({ kind: 'remote' as const, base: `http://127.0.0.1/api/discs/${discKey}/`, token: 'tok', manifest: { discId: 'x', name: 'HARBOR_1', files: [], inline: {} } })),
  };
}

const answer = (alignment: FansubAlignment): AlignAnswer => ({
  alignment,
  trackId: '2',
  speech: [{ fromMs: 6_200, toMs: 8_200 }],
  dialogue: [{ fromMs: 5_000, toMs: 7_000 }],
});

/** A stand-in for the engine's controller: it records calls and keeps the subtitle file's offset as the engine would. */
/**
 * Waits until the preview takes a nudge: the nudge buttons are enabled. `setSubtitleStart` is called a render before
 * that, so a key pressed as soon as it has been called can still be ignored.
 */
async function previewReady(): Promise<void> {
  await waitFor(() => expect((screen.getByRole('button', { name: 'Later by 42 ms' }) as HTMLButtonElement).disabled).toBe(false));
}

function fakeController() {
  let snapshot = { timeUs: 0, durationUs: 100_000_000, engineState: 'playing', subtitles: null } as unknown as PlayerSnapshot;
  const listeners = new Set<() => void>();
  const update = (next: Partial<PlayerSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const l of listeners) l();
  };
  const textOf = (offsetMs: number, name: string) =>
    ({ pg: [], selected: 'text', scale: 1, text: { files: [{ name, format: 'ass', cues: 1, startUs: 0, offsetMs }], missingFonts: [], episodeStarts: [] } }) as PlayerSnapshot['subtitles'];
  const controller = {
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getSnapshot: () => snapshot,
    attachCanvas: vi.fn(),
    resize: vi.fn(),
    startAudio: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    openRemote: vi.fn(),
    loadSubtitleFiles: vi.fn(async (files: readonly File[]) => {
      update({ subtitles: textOf(0, files[0]!.name) });
    }),
    setSubtitleStart: vi.fn(),
    shiftSubtitleFile: vi.fn((file: number, deltaMs: number) => {
      const current = snapshot.subtitles?.text?.files[file];
      if (current) update({ subtitles: textOf(current.offsetMs + deltaMs, current.name) });
    }),
  } satisfies PlayerLike;
  return controller;
}

/** A second release, the user's own files, with its own file for episode 2 and its own font. */
const other: ReleaseAnswer = {
  key: 'own-7',
  source: 'local',
  label: 'Own files',
  group: 'Own',
  files: [{ id: 'g2', name: 'Own - 02.ass', tracks: [{ id: '1', name: 'Own dialogue', language: 'eng', path: 'own/g2/1.ass', kind: 'full', dialogueLines: 250 }] }],
  fonts: [{ name: 'Own Serif.otf', path: 'fonts/own.otf' }],
  match: { rows: [{ episode: 2, fileId: 'g2', candidates: ['g2'] }], unmatched: [] },
};

function Harness({
  api,
  controller,
  tools = true,
  after = [],
  onAction,
  control,
  lineUp = 'line-up',
  info,
  first = release,
}: {
  api: HelperApi;
  controller: PlayerLike;
  tools?: boolean;
  /** The answer to the line-up question already given for the session; null when it has not been asked. */
  lineUp?: 'line-up' | 'original' | null;
  /** The session, when not the default one. */
  info?: SessionInfo;
  after?: readonly HelperAction[];
  /** The release pooled first, when not `release`. */
  first?: ReleaseAnswer;
  onAction?: (action: HelperAction) => void;
  /** Filled with the harness's dispatch, so a test can change the state while the step is on screen. */
  control?: { dispatch?: (action: HelperAction) => void };
}) {
  const sessionInfo = info ?? session(tools);
  const [state, dispatch] = useReducer(reduce, initialState(), (s) => {
    const withTitle = reduce(s, { type: 'setTitle', title: hit });
    const pooled = reduce(withTitle, { type: 'addRelease', release: first, from: 'tosho' });
    const answered = lineUp === null ? pooled : reduce(pooled, { type: 'chooseLineUp', session: sessionKey(session(tools)), choice: lineUp });
    return reduce(after.reduce(reduce, answered), { type: 'goTo', step: 3 });
  });
  // stable, as the page's dispatch is: a step effect that depends on it must not restart at every render
  const onActionNow = useRef(onAction);
  onActionNow.current = onAction;
  const send = useCallback((action: HelperAction) => {
    onActionNow.current?.(action);
    dispatch(action);
  }, []);
  if (control) control.dispatch = dispatch;
  return <LineUpStep api={api} state={state} dispatch={send} session={sessionInfo} episodes={episodes} controller={controller} />;
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => new Response(url.startsWith('/font/') ? new Uint8Array([0, 1, 0, 0]) : ASS)),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LineUpStep', () => {
  it('shows the shift and places the track at the episode start', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    expect(await screen.findByText('Shifted +1.20 s, confident')).toBeTruthy();
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    expect(api.align).toHaveBeenCalledWith(1, 'tosho-11', 'f1', expect.anything());
    const files = controller.loadSubtitleFiles.mock.calls.at(-1)![0];
    expect(files.map((f) => f.name.slice(f.name.lastIndexOf('.')))).toEqual(['.ass', '.ttf']);
    expect(files[1]!.name).toBe('Harbor Sans.ttf');
    // the track the backend lined up on, retimed with what it found
    expect(api.subtitleUrl).toHaveBeenLastCalledWith(1, 'tosho-11', 'f1', '2', { kind: 'offset', offsetMs: 1200, confidence: 0.92 });
    // the disc opens at the first line's retimed start
    await waitFor(() => expect(controller.openRemote).toHaveBeenCalled());
    const start = controller.openRemote.mock.calls[0]![4];
    expect(start).toEqual({ playlistId: '00000', timeUs: 6_200_000, hdmv: null, playback: null });
  });

  it('] nudges by 42 ms and { by -10 ms', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalled());
    await previewReady();
    act(() => {
      fireEvent.keyDown(window, { key: ']' });
    });
    expect(controller.shiftSubtitleFile).toHaveBeenLastCalledWith(0, 42);
    act(() => {
      fireEvent.keyDown(window, { key: '{' });
    });
    expect(controller.shiftSubtitleFile).toHaveBeenLastCalledWith(0, -10);
    expect(controller.shiftSubtitleFile).toHaveBeenCalledTimes(2);
    expect(screen.getByText('+0.032 s')).toBeTruthy();
  });

  describe('the typed nudge', () => {
    const setup = async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      render(<Harness api={api} controller={controller} />);
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalled());
      await previewReady();
      return { controller, field: screen.getByRole('textbox', { name: 'Nudge in seconds' }) as HTMLInputElement };
    };

    it('shows the nudge and takes typed seconds on Enter', async () => {
      const { controller, field } = await setup();
      expect(field.value).toBe('0.000');
      field.focus();
      fireEvent.change(field, { target: { value: '1.25' } });
      act(() => {
        fireEvent.keyDown(field, { key: 'Enter' });
      });
      expect(controller.shiftSubtitleFile).toHaveBeenLastCalledWith(0, 1250);
      expect(field.value).toBe('+1.250');
    });

    it('says what it reads and puts the value back when the text is unreadable', async () => {
      const { controller, field } = await setup();
      field.focus();
      fireEvent.change(field, { target: { value: 'abc' } });
      expect(screen.getByText('Seconds, like 1.25 or -0.5')).toBeTruthy();
      act(() => {
        fireEvent.blur(field);
      });
      expect(field.value).toBe('0.000');
      expect(controller.shiftSubtitleFile).not.toHaveBeenCalled();
    });

    it('puts the value back on Escape', async () => {
      const { controller, field } = await setup();
      field.focus();
      fireEvent.change(field, { target: { value: '3' } });
      act(() => {
        fireEvent.keyDown(field, { key: 'Escape' });
      });
      expect(field.value).toBe('0.000');
      expect(controller.shiftSubtitleFile).not.toHaveBeenCalled();
    });

    it('is not moved by the nudge keys while it has focus, and follows the buttons', async () => {
      const { controller, field } = await setup();
      field.focus();
      act(() => {
        fireEvent.keyDown(field, { key: ']' });
      });
      expect(controller.shiftSubtitleFile).not.toHaveBeenCalled();
      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'Later by 42 ms' }));
      });
      expect(field.value).toBe('+0.042');
    });
  });

  it('nudge keys work with the track switch focused but not while typing', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalled());
    await previewReady();
    const radio = screen.getAllByRole('radio')[0]!;
    radio.focus();
    act(() => {
      fireEvent.keyDown(radio, { key: ']' });
    });
    expect(controller.shiftSubtitleFile).toHaveBeenLastCalledWith(0, 42);
    const text = document.createElement('input');
    text.type = 'text';
    document.body.append(text);
    text.focus();
    act(() => {
      fireEvent.keyDown(text, { key: ']' });
    });
    expect(controller.shiftSubtitleFile).toHaveBeenCalledTimes(1);
    text.remove();
  });

  it('shows the reason and keeps original timing when alignment is none', async () => {
    const api = fakeApi(async () => answer({ kind: 'none', reason: 'no-speech' }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    expect(await screen.findByText('Could not line up: too little dialogue')).toBeTruthy();
    await waitFor(() => expect(controller.loadSubtitleFiles).toHaveBeenCalled());
    expect(api.subtitleUrl).toHaveBeenLastCalledWith(1, 'tosho-11', 'f1', '2', { kind: 'original' });
  });

  it("says what it fetches from the NAS while the episode's clips arrive, then lines up", async () => {
    let finish: (a: AlignAnswer) => void = () => {};
    const api = fakeApi(
      () => new Promise<AlignAnswer>((resolve) => (finish = resolve)),
      async () => ({ bytesDone: 1_500_000, bytes: 5_031_936 }),
    );
    render(<Harness api={api} controller={fakeController()} />);
    expect(await screen.findByText('Fetching from the NAS (1.5 of 5.0 MB)')).toBeTruthy();
    expect(api.lineUpFetch).toHaveBeenCalledWith(1, expect.anything());
    act(() => finish(answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 })));
    expect(await screen.findByText('Shifted +1.20 s, confident')).toBeTruthy();
    expect(screen.queryByText(/Fetching from the NAS/)).toBeNull();
  });

  it('without tools it previews at original timing with the VapourSynth message', async () => {
    const api = fakeApi(async () => {
      throw new Error('not expected');
    });
    const controller = fakeController();
    render(<Harness api={api} controller={controller} tools={false} />);
    expect(await screen.findByText(/needs VapourSynth with BestSource/)).toBeTruthy();
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    expect(api.align).not.toHaveBeenCalled();
    expect(api.subtitleUrl).toHaveBeenLastCalledWith(1, 'tosho-11', 'f1', '2', { kind: 'original' });
  });

  it('a tools-missing answer says the same and previews at original timing', async () => {
    const api = fakeApi(async () => {
      throw new ApiError(503, 'tools-missing', 'VapourSynth is missing.');
    });
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    expect(await screen.findByText(/needs VapourSynth with BestSource/)).toBeTruthy();
    await waitFor(() => expect(controller.loadSubtitleFiles).toHaveBeenCalled());
    expect(api.subtitleUrl).toHaveBeenLastCalledWith(1, 'tosho-11', 'f1', '2', { kind: 'original' });
  });

  it('accepting moves to the next episode, which is lined up in turn and sought to', async () => {
    const api = fakeApi(async (episode) => (episode === 1 ? answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }) : answer({ kind: 'split', parts: [{ fromMs: 0, offsetMs: 1200 }, { fromMs: 724_000, offsetMs: 840 }], confidence: 0.8 })));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
    expect(await screen.findByText('Split at 12:04: +1.20 s, then +0.84 s')).toBeTruthy();
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 60_000_000));
    expect(controller.seek).toHaveBeenLastCalledWith(60_000_000 + 6_200_000);
    expect(controller.openRemote).toHaveBeenCalledTimes(1);
  });

  it('the last episode reads Accept, and accepting it says every episode is lined up', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    expect(screen.queryByText(/Every episode is lined up/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 60_000_000));
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect((await screen.findByRole('status', { name: /Every episode is lined up/ })).textContent).toMatch(/Save for encoding/);
  });

  it('episode 2 from another release aligns and previews that release\'s file', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    const after: HelperAction[] = [
      { type: 'addRelease', release: other, from: 'local' },
      { type: 'chooseFile', episode: 2, releaseKey: 'own-7', fileId: 'g2' },
    ];
    render(<Harness api={api} controller={controller} after={after} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 60_000_000));
    expect(api.align).toHaveBeenLastCalledWith(2, 'own-7', 'g2', expect.anything());
    expect(api.subtitleUrl).toHaveBeenLastCalledWith(2, 'own-7', 'g2', '1', { kind: 'offset', offsetMs: 1200, confidence: 0.92 });
    expect(api.fontUrl).toHaveBeenCalledWith('own-7', 'Own Serif.otf');
    const files = controller.loadSubtitleFiles.mock.calls.at(-1)![0];
    expect(files.map((f) => f.name)).toEqual(['Episode 2 - Own dialogue.ass', 'Own Serif.otf']);
  });

  it('Previous episode returns with its nudge kept', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    await previewReady();
    act(() => {
      fireEvent.keyDown(window, { key: ']' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenLastCalledWith(0, 60_000_000));
    expect(screen.getByText('0.000 s')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Previous episode' }));
    expect(screen.getByRole('heading', { name: 'Episode 1' })).toBeTruthy();
    expect(screen.getByText('+0.042 s')).toBeTruthy();
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenLastCalledWith(0, 0));
    // the preview goes back to episode 1's first line, and the engine's file is put at the kept nudge again
    expect(controller.seek).toHaveBeenLastCalledWith(6_200_000);
    await waitFor(() => expect(controller.getSnapshot().subtitles?.text?.files[0]?.offsetMs).toBe(42));
    // episode 1 was lined up already: it is not asked again
    expect(api.align).toHaveBeenCalledTimes(2);
  });

  it('Previous episode is disabled on the first', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    render(<Harness api={api} controller={controller} />);
    await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
    expect((screen.getByRole('button', { name: 'Previous episode' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Previous episode' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('Back goes to step 2', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    const onAction = vi.fn();
    render(<Harness api={api} controller={controller} onAction={onAction} />);
    const back = await screen.findByRole('button', { name: 'Back' });
    const accept = screen.getByRole('button', { name: 'Accept, next episode' });
    expect(back.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(back);
    expect(onAction).toHaveBeenCalledWith({ type: 'goTo', step: 2 });
  });

  it('choosing an episode\'s file again puts back the answer found for it without asking again', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const controller = fakeController();
    const onAction = vi.fn();
    const control: { dispatch?: (action: HelperAction) => void } = {};
    render(<Harness api={api} controller={controller} onAction={onAction} control={control} />);
    await waitFor(() => expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'setTiming', episode: 1 })));
    onAction.mockClear();
    // the same file chosen again drops the episode's timing
    act(() => control.dispatch!({ type: 'chooseFile', episode: 1, releaseKey: 'tosho-11', fileId: 'f1' }));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith({ type: 'setTiming', episode: 1, alignment: { kind: 'offset', offsetMs: 1200, confidence: 0.92 } }));
    expect(api.align).toHaveBeenCalledTimes(1);
  });

  describe('the line-up question', () => {
    const question = () => screen.queryByRole('alertdialog', { name: "Line up the subtitles against the disc's audio?" });

    it('asks before anything is lined up or opened', async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      render(<Harness api={api} controller={controller} lineUp={null} />);
      const dialog = await screen.findByRole('alertdialog');
      expect(question()).toBe(dialog);
      expect(dialog.textContent).toMatch(/can take a while/);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Line up' }));
      // Escape is not an answer
      act(() => {
        fireEvent.keyDown(window, { key: 'Escape' });
      });
      expect(question()).toBeTruthy();
      expect(api.align).not.toHaveBeenCalled();
      expect(controller.openRemote).not.toHaveBeenCalled();
    });

    it('Line up lines this episode up, and the next episode without asking again', async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      render(<Harness api={api} controller={controller} lineUp={null} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Line up' }));
      expect(await screen.findByText('Shifted +1.20 s, confident')).toBeTruthy();
      expect(question()).toBeNull();
      expect(api.align).toHaveBeenCalledWith(1, 'tosho-11', 'f1', expect.anything());
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
      fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
      await waitFor(() => expect(api.align).toHaveBeenCalledWith(2, 'tosho-11', 'f2', expect.anything()));
      expect(question()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Line up this episode' })).toBeNull();
    });

    it("Use the release's timing lines nothing up, and Line up this episode lines up that episode alone", async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      render(<Harness api={api} controller={controller} lineUp={null} />);
      fireEvent.click(await screen.findByRole('button', { name: "Use the release's timing" }));
      expect(question()).toBeNull();
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
      expect(api.subtitleUrl).toHaveBeenLastCalledWith(1, 'tosho-11', 'f1', '2', { kind: 'original' });
      expect(screen.getByText("Using the release's own timing")).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Accept, next episode' }));
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 60_000_000));
      expect(question()).toBeNull();
      expect(api.subtitleUrl).toHaveBeenLastCalledWith(2, 'tosho-11', 'f2', '2', { kind: 'original' });
      expect(api.align).not.toHaveBeenCalled();
      // episode 2 alone, on request
      fireEvent.click(screen.getByRole('button', { name: 'Line up this episode' }));
      expect(await screen.findByText('Shifted +1.20 s, confident')).toBeTruthy();
      expect(api.align).toHaveBeenCalledTimes(1);
      expect(api.align).toHaveBeenCalledWith(2, 'tosho-11', 'f2', expect.anything());
      await waitFor(() => expect(api.subtitleUrl).toHaveBeenLastCalledWith(2, 'tosho-11', 'f2', '2', { kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      expect(screen.queryByRole('button', { name: 'Line up this episode' })).toBeNull();
      // the session's answer stays: episode 1 is not lined up on going back
      fireEvent.click(screen.getByRole('button', { name: 'Previous episode' }));
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenLastCalledWith(0, 0));
      expect(api.align).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Line up this episode' })).toBeTruthy();
    });

    it('moves focus to the episode heading after Line up', async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      render(<Harness api={api} controller={fakeController()} lineUp={null} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Line up' }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Episode 1' })));
    });

    it("moves focus to Line up this episode after the release's timing", async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      render(<Harness api={api} controller={fakeController()} lineUp={null} />);
      fireEvent.click(await screen.findByRole('button', { name: "Use the release's timing" }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Line up this episode' })));
    });

    it('a restored episode neither asks nor offers Line up this episode before the session is answered', async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      const after: HelperAction[] = [
        { type: 'setTiming', episode: 1, alignment: { kind: 'offset', offsetMs: 900, confidence: 0.9 } },
        { type: 'accept', episode: 1 },
        { type: 'setTiming', episode: 2, alignment: { kind: 'offset', offsetMs: 900, confidence: 0.9 } },
      ];
      render(<Harness api={api} controller={controller} lineUp={null} after={after} />);
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalled());
      expect(screen.getByText('Shifted +0.90 s, confident')).toBeTruthy();
      expect(question()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Line up this episode' })).toBeNull();
      expect(api.align).not.toHaveBeenCalled();
    });

    it('is not asked when lining up cannot run here', async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      render(<Harness api={api} controller={controller} tools={false} lineUp={null} />);
      expect(await screen.findByText(/needs VapourSynth with BestSource/)).toBeTruthy();
      await waitFor(() => expect(controller.setSubtitleStart).toHaveBeenCalledWith(0, 0));
      expect(question()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Line up this episode' })).toBeNull();
      expect(api.align).not.toHaveBeenCalled();
    });

    it('is asked again for another session', async () => {
      const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
      const controller = fakeController();
      render(<Harness api={api} controller={controller} lineUp="original" info={{ ...session(), discKey: 'f.def', label: 'HARBOR_2' }} />);
      expect(await screen.findByRole('alertdialog')).toBe(question());
      expect(api.align).not.toHaveBeenCalled();
    });
  });
});

/** `release` downloading: the files `done` names are in, the others still to come. */
function downloadingRelease(done: readonly string[], tracksDone = 0): ReleaseAnswer {
  return {
    ...release,
    files: release.files.map((f) => (done.includes(f.id) ? f : { ...f, tracks: [] })),
    download: {
      key: release.key,
      state: 'running',
      files: release.files.map((f) => ({ id: f.id, state: done.includes(f.id) ? 'done' : 'running', tracks: f.tracks.length, tracksDone: done.includes(f.id) ? f.tracks.length : tracksDone })),
    },
  };
}

describe('LineUpStep downloads', () => {
  it('an episode on screen waiting for its subtitles lines up as soon as they arrive', async () => {
    const api = fakeApi(async () => answer({ kind: 'offset', offsetMs: 1200, confidence: 0.92 }));
    const control: { dispatch?: (action: HelperAction) => void } = {};
    render(<Harness api={api} controller={fakeController()} first={downloadingRelease(['f2'], 1)} control={control} />);
    // episode 2 is in, so the step opens; episode 1 is still downloading
    fireEvent.click(screen.getByRole('button', { name: /Episode 1/ }));
    expect(await screen.findByText('Downloading subtitles…')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Subtitles of episode 1' }).getAttribute('value')).toBe('1');
    expect(api.align).not.toHaveBeenCalledWith(1, expect.anything(), expect.anything(), expect.anything());
    act(() => control.dispatch!({ type: 'updateDownload', answer: downloadingRelease(['f1', 'f2']) }));
    await waitFor(() => expect(api.align).toHaveBeenCalledWith(1, 'tosho-11', 'f1', expect.anything()));
    expect(await screen.findByText('Shifted +1.20 s, confident')).toBeTruthy();
  });

  it("another file's progress does not restart a line-up that is running", async () => {
    const signals: AbortSignal[] = [];
    const api = fakeApi((_e, _r, _f, signal) => {
      if (signal) signals.push(signal);
      return new Promise<AlignAnswer>(() => {});
    });
    const control: { dispatch?: (action: HelperAction) => void } = {};
    render(<Harness api={api} controller={fakeController()} first={downloadingRelease(['f1'], 0)} control={control} />);
    await waitFor(() => expect(api.align).toHaveBeenCalledTimes(1));
    act(() => control.dispatch!({ type: 'updateDownload', answer: downloadingRelease(['f1'], 1) }));
    await new Promise((r) => setTimeout(r, 20));
    expect(api.align).toHaveBeenCalledTimes(1);
    expect(signals[0]!.aborted).toBe(false);
  });
});
