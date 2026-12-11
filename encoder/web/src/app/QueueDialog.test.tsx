// SPDX-License-Identifier: LGPL-3.0-or-later
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import type { EncodeSettings, EpisodeInfo, EpisodeSources, SecondCandidate, LibraryAnswer, NasStatus, PlaylistDetail, Profile, RemuxPreview, RemuxPreviewQuery } from '../api-types';
import type { AppApi } from './app-api';
import { hasReplacesFilesNotice, takeReplacesFilesNotice } from './job-model';
import { makeJob, DEFAULT_TEST_SETTINGS } from './job-test-support';
import { QueueDialog } from './QueueDialog';

afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

const key = `f.${'a'.repeat(32)}`;
const standard: Profile = { id: 'default', name: 'Default', builtIn: true, settings: DEFAULT_TEST_SETTINGS };
const smallSettings: EncodeSettings = { ...DEFAULT_TEST_SETTINGS, crf: 32, web: true };
const small: Profile = { id: 'ab12', name: 'Small files', builtIn: false, settings: smallSettings };
const library: LibraryAnswer = {
  roots: ['/discs'],
  savedRoots: ['/discs'],
  runRoots: [],
  unreadableRoots: [],
  nas: { paired: false, scanning: false, reachable: null },
  scanning: false,
  discs: [{ key, label: 'LANTERN_HARBOR_D1', relPath: 'LANTERN_HARBOR_D1', root: '/discs', source: 'local', playlistCount: 2, recordPlaylists: [], otherPaths: [] }],
};
const playlist: PlaylistDetail = {
  id: '00001',
  durationMs: 6 * 60_000,
  chapters: [1, 2, 3, 4, 5, 6].map((index) => ({ index, startMs: (index - 1) * 60_000, lengthMs: 60_000 })),
  record: null,
};

function fakeApi(over: Partial<AppApi> = {}): AppApi {
  return {
    library: vi.fn(async () => library),
    playlist: vi.fn(async () => playlist),
    profiles: vi.fn(async () => [standard, small]),
    jobDefaults: vi.fn(async () => ({ outDir: '/data/output/LANTERN_HARBOR_D1/00001' })),
    createJob: vi.fn(async () => makeJob({ id: 'bbbbbbbbbbbbbbbb' })),
    createSession: vi.fn(async () => 'cccccccccccccccc'),
    nas: vi.fn(async (): Promise<NasStatus> => ({ paired: false })),
    episodeInfo: vi.fn(async (): Promise<EpisodeInfo | null> => null),
    ...over,
  } as unknown as AppApi;
}

const props = { discKey: key, playlistId: '00001', spec: '1-3,4-6', noSubtitles: false };

describe('QueueDialog', () => {
  it('shows the disc, its episodes, the profile summary and the default folder, and queues the job', async () => {
    const api = fakeApi();
    render(<QueueDialog api={api} {...props} />);
    await screen.findByText('LANTERN_HARBOR_D1', { selector: 'p' });
    expect(screen.getByText(/2 episodes/)).toBeTruthy();
    expect(screen.getByText(/CRF 25, preset 4, film grain 4, Opus default, with PGS/)).toBeTruthy();
    const folder = (await screen.findByLabelText('Output folder')) as HTMLInputElement;
    await waitFor(() => expect(folder.value).toBe('/data/output/LANTERN_HARBOR_D1/00001'));
    fireEvent.change(screen.getByLabelText('Settings profile'), { target: { value: 'ab12' } });
    expect(screen.getByText(/CRF 32, preset 4, film grain 4, Opus default, with PGS/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    await waitFor(() =>
      expect(api.createJob).toHaveBeenCalledWith({
        discKey: key,
        playlistId: '00001',
        episodeSpec: '1-3,4-6',
        settings: small.settings,
        outDir: '/data/output/LANTERN_HARBOR_D1/00001',
        noSubtitles: false,
      }),
    );
    await waitFor(() => expect(location.pathname).toBe('/queue/bbbbbbbbbbbbbbbb'));
  });

  it('ticks Encode without subtitles when the route says so', async () => {
    render(<QueueDialog api={fakeApi()} {...props} noSubtitles />);
    expect(((await screen.findByLabelText('Encode without subtitles')) as HTMLInputElement).checked).toBe(true);
  });

  it('shows an output folder error beside the folder', async () => {
    const api = fakeApi({
      createJob: vi.fn(async () => {
        throw new ApiError(400, 'output-not-allowed', 'That folder is inside the library.');
      }),
    });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    const folder = await screen.findByLabelText('Output folder');
    await waitFor(() => expect(folder.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText('That folder is inside the library.')).toBeTruthy();
  });

  it('shows a folder another encode uses beside the folder', async () => {
    const api = fakeApi({
      createJob: vi.fn(async () => {
        throw new ApiError(409, 'output-in-use', '/out is the output folder of another encode (SHOW_B, done). Choose another folder, such as /out-2.', { suggestedOutDir: '/out-2' });
      }),
    });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    const folder = await screen.findByLabelText('Output folder');
    await waitFor(() => expect(folder.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText(/another encode \(SHOW_B, done\)/)).toBeTruthy();
  });

  it('a re-encode that replaces earlier files leaves a notice for the job page', async () => {
    const api = fakeApi({ createJob: vi.fn(async () => ({ ...makeJob({ id: 'dddddddddddddddd' }), warning: 'replaces-files' as const })) });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    await waitFor(() => expect(location.pathname).toBe('/queue/dddddddddddddddd'));
    expect(takeReplacesFilesNotice('dddddddddddddddd')).toBe(true);
    expect(takeReplacesFilesNotice('dddddddddddddddd')).toBe(false);
  });

  it('shows any other error as an alert', async () => {
    const api = fakeApi({
      createJob: vi.fn(async () => {
        throw new ApiError(400, 'bad-setting', 'CRF must be 0 to 63.');
      }),
    });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    expect((await screen.findByRole('alert')).textContent).toContain('CRF must be 0 to 63.');
  });

  it('the dialog shows the record mismatch with its two ways out', async () => {
    const mismatch = new ApiError(409, 'record-mismatch', 'The saved choices are for other episodes.', { recordEpisodeSpec: '1-2,3-4', episodeSpec: '1-3,4-6' });
    const createJob = vi.fn().mockRejectedValueOnce(mismatch).mockResolvedValue(makeJob({ id: 'bbbbbbbbbbbbbbbb' }));
    const api = fakeApi({ createJob });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('1-2,3-4');
    expect(alert.textContent).toContain('1-3,4-6');
    // the second way out: the helper for this episode list
    fireEvent.click(screen.getByRole('button', { name: 'Open the helper' }));
    await waitFor(() => expect(api.createSession).toHaveBeenCalledWith(key, '00001', '1-3,4-6'));
    await waitFor(() => expect(location.pathname).toBe('/helper/cccccccccccccccc'));
  });

  it('Encode without subtitles on a mismatch queues the job again without subtitles', async () => {
    const mismatch = new ApiError(409, 'record-mismatch', 'x', { recordEpisodeSpec: '1-2,3-4', episodeSpec: '1-3,4-6' });
    const createJob = vi.fn().mockRejectedValueOnce(mismatch).mockResolvedValue(makeJob({ id: 'bbbbbbbbbbbbbbbb' }));
    render(<QueueDialog api={fakeApi({ createJob })} {...props} />);
    await screen.findByLabelText('Output folder');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Encode without subtitles' }));
    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(2));
    expect(createJob.mock.calls[1]![0]).toMatchObject({ noSubtitles: true });
    await waitFor(() => expect(location.pathname).toBe('/queue/bbbbbbbbbbbbbbbb'));
  });

  it('leaves the folder empty and editable, with a hint, when no folder can be suggested', async () => {
    const api = fakeApi({ jobDefaults: vi.fn(async () => Promise.reject(new ApiError(500, 'boom', 'No folder.'))) });
    render(<QueueDialog api={api} {...props} />);
    const folder = (await screen.findByLabelText('Output folder')) as HTMLInputElement;
    expect(folder.value).toBe('');
    expect(screen.getByText(/Couldn't suggest a folder; type a full path/)).toBeTruthy();
    fireEvent.change(folder, { target: { value: '/out/here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    await waitFor(() => expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ outDir: '/out/here' })));
  });

  it('falls back to the built-in Default settings when the profiles cannot be read', async () => {
    const api = fakeApi({ profiles: vi.fn(async () => Promise.reject(new ApiError(500, 'boom', 'No profiles.'))) });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    expect(screen.getByText(/CRF 25, preset 4, film grain 4, Opus default, with PGS/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    await waitFor(() => expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ settings: DEFAULT_TEST_SETTINGS })));
  });

  it('starts on the profile the route names', async () => {
    const api = fakeApi();
    render(<QueueDialog api={api} {...props} profile="ab12" />);
    await screen.findByLabelText('Output folder');
    expect((screen.getByLabelText('Settings profile') as HTMLSelectElement).value).toBe('ab12');
    fireEvent.click(screen.getByRole('button', { name: 'Queue encode' }));
    await waitFor(() => expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ settings: small.settings })));
  });

  it('runs a test encode of the ticked profiles first and opens its page', async () => {
    const createTest = vi.fn(async () => makeJob({ id: 'dddddddddddddddd', kind: 'test', cli: '' }));
    const api = fakeApi({ createTest });
    render(<QueueDialog api={api} {...props} />);
    await screen.findByLabelText('Output folder');
    const group = screen.getByRole('group', { name: 'Run a test encode first' });
    const boxes = within(group).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    fireEvent.click(within(group).getByLabelText('Small files'));
    fireEvent.click(within(group).getByRole('button', { name: 'Run test encode' }));
    await waitFor(() =>
      expect(createTest).toHaveBeenCalledWith({
        discKey: key,
        playlistId: '00001',
        episodeSpec: '1-3,4-6',
        profiles: [
          { id: 'default', name: 'Default', settings: standard.settings },
          { id: 'ab12', name: 'Small files', settings: small.settings },
        ],
        noSubtitles: false,
      }),
    );
    await waitFor(() => expect(location.pathname).toBe('/test/dddddddddddddddd'));
    expect(api.createJob).not.toHaveBeenCalled();
  });

  it('lets a test take at most three profiles and needs one', async () => {
    const many: Profile[] = [standard, small, { ...small, id: 'cd34', name: 'Tiny' }, { ...small, id: 'ef56', name: 'Huge' }];
    render(<QueueDialog api={fakeApi({ profiles: vi.fn(async () => many) })} {...props} />);
    await screen.findByLabelText('Output folder');
    const group = screen.getByRole('group', { name: 'Run a test encode first' });
    fireEvent.click(within(group).getByLabelText('Small files'));
    fireEvent.click(within(group).getByLabelText('Tiny'));
    expect((within(group).getByLabelText('Huge') as HTMLInputElement).disabled).toBe(true);
    for (const name of ['Default', 'Small files', 'Tiny']) fireEvent.click(within(group).getByLabelText(name));
    expect((within(group).getByRole('button', { name: 'Run test encode' }) as HTMLButtonElement).disabled).toBe(true);
  });

  describe('to the NAS', () => {
    const paired: NasStatus = { paired: true, host: 'nas.example', personName: 'Mika', reachable: true, encodes: 'ready' };
    const info = (anilist: EpisodeInfo['titles']): EpisodeInfo => ({ chapterNames: {}, titles: anilist, savedAt: '2026-11-09T10:00:00.000Z' });
    const both = info({ '1': { title: { source: 'anilist', anilistId: 990001 }, episode: 1, name: null }, '4': { title: { source: 'anilist', anilistId: 990001 }, episode: 2, name: null } });
    const nasRadio = () => screen.getByLabelText('The NAS (Encodes library)') as HTMLInputElement;
    const queueButton = () => screen.getByRole('button', { name: 'Queue encode' }) as HTMLButtonElement;

    it('offers the NAS only when paired, pointing to Settings otherwise', async () => {
      render(<QueueDialog api={fakeApi()} {...props} />);
      await screen.findByLabelText('Output folder');
      expect((screen.getByLabelText('A folder on this Mac') as HTMLInputElement).checked).toBe(true);
      expect(nasRadio().disabled).toBe(true);
      expect(screen.getByText(/Pair with your NAS in/).textContent).toBe('Pair with your NAS in Settings');
      expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/settings');
    });

    it('queues to the NAS with the web package off and no folder field', async () => {
      const api = fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => both), profiles: vi.fn(async () => [small]) });
      render(<QueueDialog api={api} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      expect(screen.queryByLabelText('Output folder')).toBeNull();
      expect(queueButton().disabled).toBe(false);
      fireEvent.click(queueButton());
      await waitFor(() =>
        expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ settings: { ...small.settings, web: false, destination: 'nas' } })),
      );
    });

    it('a profile that sends to the NAS starts the dialog on the NAS', async () => {
      const toNas: Profile = { ...small, settings: { ...smallSettings, destination: 'nas' } };
      const api = fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => both), profiles: vi.fn(async () => [standard, toNas]) });
      render(<QueueDialog api={api} {...props} profile="ab12" />);
      await waitFor(() => expect(nasRadio().checked).toBe(true));
      fireEvent.change(screen.getByLabelText('Settings profile'), { target: { value: 'default' } });
      expect((screen.getByLabelText('A folder on this Mac') as HTMLInputElement).checked).toBe(true);
    });

    it('a profile that sends to the NAS starts on the folder while unpaired', async () => {
      const toNas: Profile = { ...small, settings: { ...smallSettings, destination: 'nas' } };
      render(<QueueDialog api={fakeApi({ profiles: vi.fn(async () => [toNas]) })} {...props} />);
      await screen.findByLabelText('Output folder');
      expect((screen.getByLabelText('A folder on this Mac') as HTMLInputElement).checked).toBe(true);
    });

    it('holds Queue back while an episode has no AniList entry, linking to the Episodes page', async () => {
      const api = fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => info({ '1': { title: { source: 'anilist', anilistId: 990001 }, episode: 1, name: null } })) });
      render(<QueueDialog api={api} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      expect(screen.getByText('Episode 2 has no AniList entry')).toBeTruthy();
      expect(queueButton().disabled).toBe(true);
      expect(screen.getByRole('link', { name: 'Choose them on the Episodes page' }).getAttribute('href')).toBe(`/disc/${key}/00001`);
      fireEvent.click(screen.getByLabelText('A folder on this Mac'));
      expect(queueButton().disabled).toBe(false);
    });

    it('counts a suggested entry that was never saved as missing', async () => {
      const api = fakeApi({
        nas: vi.fn(async () => paired),
        playlist: vi.fn(async () => ({ ...playlist, record: { episodeSpec: '1-3,4-6', anilist: { id: 990001, title: 'Lantern Harbor' } } })),
      });
      render(<QueueDialog api={api} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      expect(screen.getByText(/Episodes 1 and 2 have a suggested AniList entry\. Confirm on the Episodes page\./)).toBeTruthy();
      expect(queueButton().disabled).toBe(true);
    });

    it('names episodes that share one AniList episode', async () => {
      const same = info({ '1': { title: { source: 'anilist', anilistId: 990001 }, episode: 1, name: null }, '4': { title: { source: 'anilist', anilistId: 990001 }, episode: 1, name: null } });
      render(<QueueDialog api={fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => same) })} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      expect(screen.getByText(/Episodes 1 and 2 are the same AniList episode/)).toBeTruthy();
      expect(queueButton().disabled).toBe(true);
    });

    it('holds Queue back while an episode is an extra, which the NAS does not keep', async () => {
      const withExtra: EpisodeInfo = { ...info({ '1': { title: { source: 'anilist', anilistId: 990001 }, episode: 1, name: null } }), extras: { '4': 'NCOP1' } };
      render(<QueueDialog api={fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => withExtra) })} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      expect(screen.getByText("Episode 2 is an extra; the NAS's Encodes library keeps episodes.")).toBeTruthy();
      expect(screen.queryByText(/has no AniList entry/)).toBeNull();
      expect(queueButton().disabled).toBe(true);
    });

    it('shows a 409 nas-extra from the backend the same way', async () => {
      const createJob = vi.fn(async () => {
        throw new ApiError(409, 'nas-extra', "Episode 2 is an extra; the NAS's Encodes library keeps episodes.", { episodes: [2] });
      });
      render(<QueueDialog api={fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => both), createJob })} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      fireEvent.click(queueButton());
      expect((await screen.findByRole('alert')).textContent).toContain("Episode 2 is an extra; the NAS's Encodes library keeps episodes.");
    });

    it('holds Queue back while encodes are not set up on the NAS', async () => {
      const off: NasStatus = { ...paired, encodes: 'not-configured' };
      render(<QueueDialog api={fakeApi({ nas: vi.fn(async () => off), episodeInfo: vi.fn(async () => both) })} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      expect(screen.getByText(/The NAS has no encodes folder/)).toBeTruthy();
      expect(queueButton().disabled).toBe(true);
    });

    it('shows a 409 nas-needs-title from the backend the same way', async () => {
      const createJob = vi.fn(async () => {
        throw new ApiError(409, 'nas-needs-title', 'Every episode needs an AniList entry.', { episodes: [2] });
      });
      render(<QueueDialog api={fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => both), createJob })} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      fireEvent.click(queueButton());
      expect((await screen.findByRole('alert')).textContent).toContain('Episode 2 has no AniList entry');
    });

    it('shows a 409 nas-duplicate-episodes from the backend, naming the episodes', async () => {
      const createJob = vi.fn(async () => {
        throw new ApiError(409, 'nas-duplicate-episodes', 'Two episodes share one.', { episodes: [1, 2] });
      });
      render(<QueueDialog api={fakeApi({ nas: vi.fn(async () => paired), episodeInfo: vi.fn(async () => both), createJob })} {...props} />);
      await screen.findByLabelText('Output folder');
      fireEvent.click(nasRadio());
      fireEvent.click(queueButton());
      expect((await screen.findByRole('alert')).textContent).toContain('Episodes 1 and 2 are the same AniList episode');
    });
  });
});

describe('QueueDialog with a remux profile', () => {
  const tail = '{res}.BluRay.Remux.{audio}.{video}-grp';
  const remux: Profile = { id: 'rm01', name: 'Remux grp', builtIn: false, settings: { kind: 'remux', tail, pgs: true } };
  const out = '/data/output/LANTERN_HARBOR_D1/00001';
  const folder = `${out}/Lantern.Road.S01.1080p.BluRay.Remux.FLAC2.0.H.264-grp`;
  const named: RemuxPreview = {
    folder,
    folderExists: false,
    files: [
      { episode: 1, path: `${folder}/Lantern.Road.S01E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv`, extra: null, exists: false },
      { episode: 2, path: `${folder}/Extras/Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv`, extra: 'NCOP1', exists: false },
    ],
    unfilled: [],
    rememberedBase: 'Lantern.Road.S01',
  };
  const preview = (answer: Partial<RemuxPreview> = {}) =>
    vi.fn(async (_d: string, _p: string, q: RemuxPreviewQuery): Promise<RemuxPreview> => (q.base === '' && answer.rememberedBase === null ? { ...named, folder: null, files: [], rememberedBase: null } : { ...named, ...answer }));
  const remuxApi = (over: Partial<AppApi> = {}) => fakeApi({ profiles: vi.fn(async () => [standard, remux]), remuxPreview: preview(), discLabel: vi.fn(async () => 'JPBD'), ...over });

  it('queues a remux with the remembered release', async () => {
    const api = remuxApi();
    render(<QueueDialog api={api} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
    expect(api.remuxPreview).toHaveBeenCalledWith(key, '00001', { episodes: '1-3,4-6', base: '', tail, out });
    fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
    await waitFor(() =>
      expect(api.createJob).toHaveBeenCalledWith({
        discKey: key,
        playlistId: '00001',
        episodeSpec: '1-3,4-6',
        settings: { ...remux.settings, destination: 'folder' },
        outDir: out,
        noSubtitles: false,
        release: 'Lantern.Road.S01',
      }),
    );
  });

  it('lists the files the remux will write', async () => {
    const api = remuxApi();
    render(<QueueDialog api={api} {...props} profile="rm01" />);
    const list = await screen.findByRole('list', { name: 'Files the remux writes' });
    expect(within(list).getByText('Lantern.Road.S01E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv')).toBeTruthy();
    expect(within(list).getByText('Extras/Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv')).toBeTruthy();
    expect(screen.getByText(folder)).toBeTruthy();
    expect(screen.queryByText('This folder exists; the remux adds to it.')).toBeNull();
    // a new release asks again
    fireEvent.change(screen.getByLabelText('Release'), { target: { value: 'Lantern.Road.S02' } });
    await waitFor(() => expect(api.remuxPreview).toHaveBeenLastCalledWith(key, '00001', { episodes: '1-3,4-6', base: 'Lantern.Road.S02', tail, out }));
  });

  it('asks for a release while none is remembered', async () => {
    render(<QueueDialog api={remuxApi({ remuxPreview: preview({ rememberedBase: null }) })} {...props} profile="rm01" />);
    expect(await screen.findByText('Type a release to see the names.')).toBeTruthy();
    expect((screen.getByLabelText('Release') as HTMLInputElement).value).toBe('');
  });

  it('says the folder exists', async () => {
    render(<QueueDialog api={remuxApi({ remuxPreview: preview({ folderExists: true }) })} {...props} profile="rm01" />);
    expect(await screen.findByText('This folder exists; the remux adds to it.')).toBeTruthy();
  });

  it('marks the files that are there already and says the remux replaces them', async () => {
    const [first, second] = named.files;
    render(<QueueDialog api={remuxApi({ remuxPreview: preview({ files: [{ ...first!, exists: true }, second!] }) })} {...props} profile="rm01" />);
    const list = await screen.findByRole('list', { name: 'Files the remux writes' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[0]!).getByText('replaces an existing file')).toBeTruthy();
    expect(within(items[1]!).queryByText('replaces an existing file')).toBeNull();
    expect(screen.getByText('Some of these files are there already, so the remux replaces them with its files.')).toBeTruthy();
  });

  it('says nothing of replacing while no file is there', async () => {
    render(<QueueDialog api={remuxApi()} {...props} profile="rm01" />);
    await screen.findByRole('list', { name: 'Files the remux writes' });
    expect(screen.queryByText('replaces an existing file')).toBeNull();
    expect(screen.queryByText(/Some of these files are there already/)).toBeNull();
  });

  it('notes a replacing remux for its page, as a re-encode', async () => {
    const createJob = vi.fn(async () => ({ ...makeJob({ id: 'rjob' }), warning: 'replaces-files' as const }));
    render(<QueueDialog api={remuxApi({ createJob })} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
    fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
    await waitFor(() => expect(hasReplacesFilesNotice('rjob')).toBe(true));
  });

  it('says a remux keeps the disc subtitles when opened to queue without them', async () => {
    render(<QueueDialog api={remuxApi()} {...props} noSubtitles profile="rm01" />);
    expect(await screen.findByText("A remux keeps the disc's subtitles; the profile's PGS setting decides them.")).toBeTruthy();
  });

  it('says nothing of subtitles for a remux opened the usual way', async () => {
    render(<QueueDialog api={remuxApi()} {...props} profile="rm01" />);
    await screen.findByLabelText('Release');
    expect(screen.queryByText(/A remux keeps the disc's subtitles/)).toBeNull();
  });

  it('names unfilled tokens', async () => {
    render(<QueueDialog api={remuxApi({ remuxPreview: preview({ unfilled: ['{audio}', '{video}'] }) })} {...props} profile="rm01" />);
    expect(await screen.findByText('{audio} and {video} are filled in when the remux reads the streams.')).toBeTruthy();
  });

  it("offers the NAS's remux folder, not its Encodes library, for a remux profile", async () => {
    const paired: NasStatus = { paired: true, host: 'nas.example', personName: 'Mika', reachable: true, encodes: 'ready' };
    const api = remuxApi({ nas: vi.fn(async () => paired) });
    render(<QueueDialog api={api} {...props} profile="rm01" />);
    await screen.findByLabelText('Release');
    expect(screen.queryByLabelText('The NAS (Encodes library)')).toBeNull();
    expect((screen.getByLabelText('The NAS (remux folder)') as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByLabelText('Encode without subtitles')).toBeNull();
    expect(screen.getByLabelText('Output folder')).toBeTruthy();
    // a remux has no test encode
    expect(screen.queryByRole('group', { name: 'Run a test encode first' })).toBeNull();
    // back to an encode profile, the choices come back
    fireEvent.change(screen.getByLabelText('Settings profile'), { target: { value: 'default' } });
    expect(screen.getByLabelText('The NAS (Encodes library)')).toBeTruthy();
    expect(screen.queryByLabelText('Release')).toBeNull();
  });

  describe('to the NAS', () => {
    const paired: NasStatus = { paired: true, host: 'nas.example', personName: 'Mika', reachable: true, encodes: 'ready' };
    const toNas: Profile = { id: 'rm02', name: 'Remux to NAS', builtIn: false, settings: { kind: 'remux', tail, pgs: true, destination: 'nas' } };
    const nasFolder = 'Lantern.Road.S01.1080p.BluRay.Remux.FLAC2.0.H.264-grp';
    const onNas: RemuxPreview = {
      ...named,
      folder: nasFolder,
      files: named.files.map((f) => ({ ...f, path: f.path.slice(out.length + 1) })),
    };
    const nasApi = (over: Partial<AppApi> = {}) =>
      remuxApi({ profiles: vi.fn(async () => [standard, remux, toNas]), nas: vi.fn(async () => paired), remuxPreview: vi.fn(async () => onNas), ...over });

    it("names against the NAS's remux folder, asks for no folder and queues to the NAS", async () => {
      const api = nasApi();
      render(<QueueDialog api={api} {...props} profile="rm02" />);
      const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
      await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
      expect((screen.getByLabelText('The NAS (remux folder)') as HTMLInputElement).checked).toBe(true);
      expect(screen.queryByLabelText('Output folder')).toBeNull();
      expect(api.remuxPreview).toHaveBeenCalledWith(key, '00001', { episodes: '1-3,4-6', base: '', tail, out: '', destination: 'nas' });
      const list = await screen.findByRole('list', { name: 'Files the remux writes' });
      expect(within(list).getByText('Lantern.Road.S01E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv')).toBeTruthy();
      expect(screen.getByText(nasFolder)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
      await waitFor(() =>
        expect(api.createJob).toHaveBeenCalledWith({
          discKey: key,
          playlistId: '00001',
          episodeSpec: '1-3,4-6',
          settings: { ...toNas.settings, destination: 'nas' },
          outDir: '',
          noSubtitles: false,
          release: 'Lantern.Road.S01',
        }),
      );
    });

    it('marks the files the NAS has and holds Queue until Replace is ticked', async () => {
      const [first, second] = onNas.files;
      const api = nasApi({ remuxPreview: vi.fn(async () => ({ ...onNas, files: [{ ...first!, exists: true }, second!] })) });
      render(<QueueDialog api={api} {...props} profile="rm02" />);
      const list = await screen.findByRole('list', { name: 'Files the remux writes' });
      const items = within(list).getAllByRole('listitem');
      expect(within(items[0]!).getByText('on the NAS already')).toBeTruthy();
      expect(within(items[1]!).queryByText('on the NAS already')).toBeNull();
      expect(screen.queryByText(/Some of these files are there already/)).toBeNull();
      const queue = screen.getByRole('button', { name: 'Queue remux' }) as HTMLButtonElement;
      expect(queue.disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('Replace them on the NAS'));
      expect(queue.disabled).toBe(false);
      fireEvent.click(queue);
      await waitFor(() => expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ replace: true, settings: { ...toNas.settings, destination: 'nas' } })));
    });

    it("shows the queue's nas-remux-exists and offers Replace", async () => {
      let refuse = true;
      const createJob = vi.fn(async () => {
        if (refuse) {
          refuse = false;
          throw new ApiError(409, 'nas-remux-exists', "The NAS's remux folder already has x.mkv. Tick Replace to replace it.", { files: ['x.mkv'] });
        }
        return makeJob({ id: 'rjob' });
      });
      const api = nasApi({ createJob });
      render(<QueueDialog api={api} {...props} profile="rm02" />);
      await screen.findByRole('list', { name: 'Files the remux writes' });
      expect(screen.queryByLabelText('Replace them on the NAS')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
      expect(await screen.findByText("The NAS's remux folder already has x.mkv. Tick Replace to replace it.")).toBeTruthy();
      const queue = screen.getByRole('button', { name: 'Queue remux' }) as HTMLButtonElement;
      expect(queue.disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('Replace them on the NAS'));
      fireEvent.click(queue);
      await waitFor(() => expect(createJob).toHaveBeenLastCalledWith(expect.objectContaining({ replace: true })));
    });

    it("forgets the queue's nas-remux-exists and the Replace tick when the release changes", async () => {
      const createJob = vi.fn(async () => {
        throw new ApiError(409, 'nas-remux-exists', "The NAS's remux folder already has x.mkv. Tick Replace to replace it.", { files: ['x.mkv'] });
      });
      render(<QueueDialog api={nasApi({ createJob })} {...props} profile="rm02" />);
      await screen.findByRole('list', { name: 'Files the remux writes' });
      fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
      fireEvent.click(await screen.findByLabelText('Replace them on the NAS'));
      fireEvent.change(screen.getByLabelText('Release'), { target: { value: 'Lantern.Road.S02' } });
      await waitFor(() => expect(screen.queryByLabelText('Replace them on the NAS')).toBeNull());
      await waitFor(() => expect((screen.getByRole('button', { name: 'Queue remux' }) as HTMLButtonElement).disabled).toBe(false));
    });

    it("shows why the NAS can't take a remux", async () => {
      const remuxPreview = vi.fn(async (): Promise<RemuxPreview> => {
        throw new ApiError(409, 'nas-remux-off', 'The NAS has no remux folder; set REMUX_MOUNT on it first.');
      });
      render(<QueueDialog api={nasApi({ remuxPreview })} {...props} profile="rm02" />);
      expect(await screen.findByText('The NAS has no remux folder; set REMUX_MOUNT on it first.')).toBeTruthy();
    });

    it('starts on the folder while unpaired, with the NAS offered only once paired', async () => {
      const api = nasApi({ nas: vi.fn(async (): Promise<NasStatus> => ({ paired: false })) });
      render(<QueueDialog api={api} {...props} profile="rm02" />);
      await screen.findByLabelText('Release');
      const nas = screen.getByLabelText('The NAS (remux folder)') as HTMLInputElement;
      expect([nas.checked, nas.disabled]).toEqual([false, true]);
      expect(screen.getByLabelText('Output folder')).toBeTruthy();
    });
  });

  it('shows bad-release beside the release', async () => {
    const createJob = vi.fn(async () => {
      throw new ApiError(400, 'bad-release', 'A release has no slashes.', { field: 'release' });
    });
    render(<QueueDialog api={remuxApi({ createJob })} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
    fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
    const message = await screen.findByText('A release has no slashes.');
    expect(message.classList.contains('field-error')).toBe(true);
    expect(release.getAttribute('aria-invalid')).toBe('true');
    expect(release.getAttribute('aria-describedby')).toContain(message.id);
  });

  it("shows the preview's bad-release beside the release and remux-unsupported in the alert", async () => {
    const remuxPreview = vi.fn(async (_d: string, _p: string, q: RemuxPreviewQuery): Promise<RemuxPreview> => {
      if (q.base === 'Bad/Name') throw new ApiError(400, 'bad-release', 'A release has no slashes.', { field: 'base' });
      if (q.base === 'Lantern.Road.S03') throw new ApiError(400, 'remux-unsupported', 'The remux does not copy VC-1 video.');
      return named;
    });
    render(<QueueDialog api={remuxApi({ remuxPreview })} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
    fireEvent.change(release, { target: { value: 'Bad/Name' } });
    const message = await screen.findByText('A release has no slashes.');
    expect(message.classList.contains('field-error')).toBe(true);
    fireEvent.change(release, { target: { value: 'Lantern.Road.S03' } });
    expect((await screen.findByRole('alert')).textContent).toBe('The remux does not copy VC-1 video.');
    expect(screen.queryByText('A release has no slashes.')).toBeNull();
  });

  it('keeps the newer names when an earlier, slower preview answers last', async () => {
    const answers: { base: string; resolve: (p: RemuxPreview) => void }[] = [];
    const remuxPreview = vi.fn(
      (_d: string, _p: string, q: RemuxPreviewQuery) => new Promise<RemuxPreview>((resolve) => answers.push({ base: q.base, resolve })),
    );
    render(<QueueDialog api={remuxApi({ remuxPreview })} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.change(release, { target: { value: 'Lantern.Road.S02' } });
    await waitFor(() => expect(answers).toHaveLength(2));
    const s02 = `${out}/Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp`;
    answers[1]!.resolve({ ...named, folder: s02, files: [] });
    expect(await screen.findByText(s02)).toBeTruthy();
    answers[0]!.resolve(named);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText(s02)).toBeTruthy();
    expect(screen.queryByText(folder)).toBeNull();
    expect(release.value).toBe('Lantern.Road.S02');
  });

  it('shows no names once the release is cleared', async () => {
    const api = remuxApi();
    render(<QueueDialog api={api} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await screen.findByText(folder);
    const asked = (api.remuxPreview as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.change(release, { target: { value: '' } });
    expect(await screen.findByText('Type a release to see the names.')).toBeTruthy();
    expect(screen.queryByText(folder)).toBeNull();
    await new Promise((r) => setTimeout(r, 400));
    expect((api.remuxPreview as ReturnType<typeof vi.fn>).mock.calls.length).toBe(asked);
    expect(screen.queryByText(folder)).toBeNull();
  });

  it("shows the preview's folder refusal beside the folder", async () => {
    const remuxPreview = vi.fn(async (_d: string, _p: string, q: RemuxPreviewQuery): Promise<RemuxPreview> => {
      if (q.out === 'relative') throw new ApiError(400, 'bad-request', 'The output folder must be an absolute path.', { field: 'out' });
      return named;
    });
    render(<QueueDialog api={remuxApi({ remuxPreview })} {...props} profile="rm01" />);
    await screen.findByText(folder);
    fireEvent.change(screen.getByLabelText('Output folder'), { target: { value: 'relative' } });
    const message = await screen.findByText('The output folder must be an absolute path.');
    expect(message.classList.contains('field-error')).toBe(true);
    const field = screen.getByLabelText('Output folder');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toContain(message.id);
    expect(screen.getByText('Type an output folder to see the names.')).toBeTruthy();
  });

  it('fills in the remembered release when no folder can be suggested', async () => {
    const api = remuxApi({ jobDefaults: vi.fn(async () => Promise.reject(new ApiError(500, 'boom', 'No folder.'))) });
    render(<QueueDialog api={api} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
    expect(api.remuxPreview).toHaveBeenCalledWith(key, '00001', { episodes: '1-3,4-6', base: '', tail, out: '' });
    expect(screen.getByText('Type an output folder to see the names.')).toBeTruthy();
  });

  it("keeps the queue's bad-release when an earlier preview answers after it", async () => {
    let late: ((p: RemuxPreview) => void) | null = null;
    let calls = 0;
    const remuxPreview = vi.fn((): Promise<RemuxPreview> => {
      calls += 1;
      return calls === 1 ? Promise.resolve(named) : new Promise<RemuxPreview>((resolve) => (late = resolve));
    });
    const createJob = vi.fn(async () => {
      throw new ApiError(400, 'bad-release', 'That release is taken.', { field: 'release' });
    });
    render(<QueueDialog api={remuxApi({ remuxPreview, createJob })} {...props} profile="rm01" />);
    const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
    await waitFor(() => expect(late).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
    expect(await screen.findByText('That release is taken.')).toBeTruthy();
    late!(named);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('That release is taken.')).toBeTruthy();
    expect(release.getAttribute('aria-invalid')).toBe('true');
  });

  it('shows remux-unsupported from the queue in the alert', async () => {
    const createJob = vi.fn(async () => {
      throw new ApiError(400, 'remux-unsupported', 'The remux does not copy VC-1 video.');
    });
    render(<QueueDialog api={remuxApi({ createJob })} {...props} profile="rm01" />);
    await waitFor(() => expect((screen.getByLabelText('Release') as HTMLInputElement).value).toBe('Lantern.Road.S01'));
    await screen.findByRole('list', { name: 'Files the remux writes' });
    fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The remux does not copy VC-1 video.');
  });

  describe('with a second release', () => {
    const usbd = (n: number, discLabel = 'LANTERN_ROAD_US_D1', label = 'USBD'): SecondCandidate => ({ discKey: `f.${'d'.repeat(32)}`, playlistId: '00002', label, discLabel, episodeSpec: `${n}-${n + 1}` });
    const withSources = (sources: EpisodeSources[]) => remuxApi({ remuxPreview: preview({ sources }) });
    const queue = () => fireEvent.click(screen.getByRole('button', { name: 'Queue remux' }));

    it('says where each episode takes its English tracks from, and that none was found', async () => {
      const api = withSources([
        { episode: 1, candidates: [usbd(1)], chosen: 0 },
        { episode: 2, candidates: [], chosen: null },
      ]);
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      expect(await screen.findByText('English tracks from LANTERN_ROAD_US_D1 (USBD), episode 1')).toBeTruthy();
      expect(screen.getByText('No second release has this episode')).toBeTruthy();
    });

    it('says nothing about a missing second release for a disc with no release label', async () => {
      const api = remuxApi({ discLabel: vi.fn(async () => null), remuxPreview: preview({ sources: [{ episode: 1, candidates: [], chosen: null }] }) });
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      await screen.findByRole('list', { name: 'Files the remux writes' });
      expect(screen.queryByText('No second release has this episode')).toBeNull();
    });

    it('says nothing for an extra', async () => {
      const info: EpisodeInfo = { chapterNames: {}, titles: {}, extras: { '4': 'NCOP1' }, savedAt: '2026-11-09T10:00:00.000Z' };
      const api = remuxApi({ episodeInfo: vi.fn(async () => info), remuxPreview: preview({ sources: [{ episode: 1, candidates: [usbd(1)], chosen: 0 }, { episode: 2, candidates: [], chosen: null }] }) });
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      await screen.findByText('English tracks from LANTERN_ROAD_US_D1 (USBD), episode 1');
      expect(screen.queryByText('No second release has this episode')).toBeNull();
    });

    it('sends no choice for an episode with one candidate', async () => {
      const api = withSources([{ episode: 1, candidates: [usbd(1)], chosen: 0 }]);
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      await screen.findByText('English tracks from LANTERN_ROAD_US_D1 (USBD), episode 1');
      queue();
      await waitFor(() => expect(api.createJob).toHaveBeenCalled());
      expect(api.createJob).toHaveBeenCalledWith(expect.not.objectContaining({ second: expect.anything() }));
    });

    it('asks which release when an episode has several, and sends the choice', async () => {
      const two = [usbd(1, 'LANTERN_ROAD_US_D1', 'USBD'), { ...usbd(1, 'LANTERN_ROAD_US_ED_D1', 'USED'), discKey: `f.${'e'.repeat(32)}`, playlistId: '00003' }];
      const api = withSources([{ episode: 1, candidates: two, chosen: null }]);
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      const select = (await screen.findByLabelText('Second release for episode 1')) as HTMLSelectElement;
      await screen.findByRole('list', { name: 'Files the remux writes' });
      expect((screen.getByRole('button', { name: 'Queue remux' }) as HTMLButtonElement).disabled).toBe(true);
      expect([...select.options].map((o) => o.textContent)).toEqual(['Choose a release', 'LANTERN_ROAD_US_D1 (USBD)', 'LANTERN_ROAD_US_ED_D1 (USED)', 'No second release']);
      fireEvent.change(select, { target: { value: '1' } });
      queue();
      await waitFor(() => expect(api.createJob).toHaveBeenCalled());
      expect((api.createJob as ReturnType<typeof vi.fn>).mock.calls[0]![0].second).toEqual({ '1': { discKey: `f.${'e'.repeat(32)}`, playlistId: '00003' } });
    });

    it('offers the release picked last time, and sends it unless the owner changes it', async () => {
      const two = [usbd(1, 'LANTERN_ROAD_US_D1', 'USBD'), { ...usbd(1, 'LANTERN_ROAD_US_ED_D1', 'USED'), discKey: `f.${'e'.repeat(32)}`, playlistId: '00003' }];
      const api = withSources([{ episode: 1, candidates: two, chosen: 1 }]);
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      const select = (await screen.findByLabelText('Second release for episode 1')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('1'));
      await screen.findByRole('list', { name: 'Files the remux writes' });
      expect((screen.getByRole('button', { name: 'Queue remux' }) as HTMLButtonElement).disabled).toBe(false);
      queue();
      await waitFor(() => expect(api.createJob).toHaveBeenCalled());
      expect((api.createJob as ReturnType<typeof vi.fn>).mock.calls[0]![0].second).toEqual({ '1': { discKey: `f.${'e'.repeat(32)}`, playlistId: '00003' } });
    });

    it('sends null when the owner takes no second release for an episode', async () => {
      const two = [usbd(1), { ...usbd(1, 'LANTERN_ROAD_US_ED_D1', 'USED'), discKey: `f.${'e'.repeat(32)}` }];
      const api = withSources([{ episode: 1, candidates: two, chosen: null }]);
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      fireEvent.change(await screen.findByLabelText('Second release for episode 1'), { target: { value: 'none' } });
      await screen.findByRole('list', { name: 'Files the remux writes' });
      queue();
      await waitFor(() => expect(api.createJob).toHaveBeenCalled());
      expect((api.createJob as ReturnType<typeof vi.fn>).mock.calls[0]![0].second).toEqual({ '1': null });
    });

    it("shows the queue's refusals of a pairing in the alert", async () => {
      const createJob = vi.fn(async () => {
        throw new ApiError(409, 'second-mixed', 'Episodes 2 have no second release while the others do.', { episodes: [2] });
      });
      const api = remuxApi({ createJob, remuxPreview: preview({ sources: [{ episode: 1, candidates: [usbd(1)], chosen: 0 }, { episode: 2, candidates: [], chosen: null }] }) });
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      await screen.findByRole('list', { name: 'Files the remux writes' });
      queue();
      expect((await screen.findByRole('alert')).textContent).toBe('Episodes 2 have no second release while the others do.');
    });

    it('turns pairing off in the preview, and shows no lines, for a profile without the switch', async () => {
      const off: Profile = { ...remux, settings: { kind: 'remux', tail, pgs: true, second: false } };
      const api = remuxApi({ profiles: vi.fn(async () => [standard, off]), remuxPreview: preview({ sources: [] }) });
      render(<QueueDialog api={api} {...props} profile="rm01" />);
      await screen.findByRole('list', { name: 'Files the remux writes' });
      expect(api.remuxPreview).toHaveBeenCalledWith(key, '00001', { episodes: '1-3,4-6', base: '', tail, out, second: false });
      expect(screen.queryByText('No second release has this episode')).toBeNull();
    });

    it('still offers the remembered release when the names are refused', async () => {
      const remuxPreview = vi.fn(async (_d: string, _p: string, q: RemuxPreviewQuery): Promise<RemuxPreview> => {
        if (q.episodes !== '') throw new ApiError(400, 'bad-record', 'The saved subtitle choices are for another episode list.');
        return { ...named, folder: null, files: [], rememberedBase: 'Lantern.Road.S01' };
      });
      render(<QueueDialog api={remuxApi({ remuxPreview })} {...props} profile="rm01" />);
      const release = (await screen.findByLabelText('Release')) as HTMLInputElement;
      await waitFor(() => expect(release.value).toBe('Lantern.Road.S01'));
      // the names are asked for again with the remembered release, so the refusal goes and comes back
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The saved subtitle choices are for another episode list.'));
    });
  });
});

describe('QueueDialog with a batch', () => {
  const keyB = `f.${'b'.repeat(32)}`;
  const withTwo: LibraryAnswer = {
    ...library,
    nas: { paired: true, scanning: false, reachable: true },
    discs: [...library.discs, { ...library.discs[0]!, key: keyB, label: 'LANTERN_HARBOR_D2', relPath: 'LANTERN_HARBOR_D2' }],
  };
  const batch = [
    { discKey: key, playlistId: '00001', episodeSpec: '1-3,4-6', only: [2] },
    { discKey: keyB, playlistId: '00002', episodeSpec: '1-3,4-6', only: [1, 2] },
  ];
  const paired: NasStatus = { paired: true, host: 'nas.example', personName: 'Owner', reachable: true, encodes: 'ready' } as unknown as NasStatus;

  it('queues the jobs in order with one profile to the NAS, and goes on after a refusal', async () => {
    const createJob = vi
      .fn()
      .mockResolvedValueOnce(makeJob({ id: 'bbbbbbbbbbbbbbbb' }))
      .mockRejectedValueOnce(new ApiError(409, 'nas-needs-title', 'Episode 2 needs a title and number.', { episodes: [2] }));
    const api = fakeApi({ library: vi.fn(async () => withTwo), nas: vi.fn(async () => paired), createJob });
    render(<QueueDialog api={api} batch={batch} />);
    await screen.findByText('LANTERN_HARBOR_D1');
    fireEvent.change(screen.getByLabelText('Settings profile'), { target: { value: 'ab12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue 2 encodes' }));
    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(2));
    const nas = { ...small.settings, web: false, destination: 'nas' };
    expect(createJob).toHaveBeenNthCalledWith(1, { discKey: key, playlistId: '00001', episodeSpec: '1-3,4-6', only: [2], settings: nas, outDir: '', noSubtitles: false });
    expect(createJob).toHaveBeenNthCalledWith(2, { discKey: keyB, playlistId: '00002', episodeSpec: '1-3,4-6', only: [1, 2], settings: nas, outDir: '', noSubtitles: false });
    expect((await screen.findByRole('alert')).textContent).toBe('LANTERN_HARBOR_D2 was refused: Episode 2 needs a title and number.');
    // the page stays, and what is left can be tried again
    expect(location.pathname).not.toBe('/queue');
    expect(screen.getByRole('button', { name: 'Queue the 1 left' })).toBeTruthy();
  });

  it('goes to the queue once every job is queued', async () => {
    const api = fakeApi({ library: vi.fn(async () => withTwo), nas: vi.fn(async () => paired) });
    render(<QueueDialog api={api} batch={batch} />);
    await screen.findByText('LANTERN_HARBOR_D1');
    fireEvent.click(screen.getByRole('button', { name: 'Queue 2 encodes' }));
    await waitFor(() => expect(location.pathname).toBe('/queue'));
  });

  it('leaves remux profiles out of the batch dialog', async () => {
    const remux: Profile = { id: 'rm01', name: 'Remux grp', builtIn: false, settings: { kind: 'remux', tail: '{res}.BluRay.Remux.{audio}.{video}', pgs: true } };
    const api = fakeApi({ library: vi.fn(async () => withTwo), nas: vi.fn(async () => paired), profiles: vi.fn(async () => [remux, standard, small]) });
    render(<QueueDialog api={api} batch={batch} profile="rm01" />);
    await screen.findByText('LANTERN_HARBOR_D1');
    const select = screen.getByLabelText('Settings profile') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Default', 'Small files']);
    expect(select.value).toBe('default');
  });

  it('cannot queue without a pairing', async () => {
    render(<QueueDialog api={fakeApi({ library: vi.fn(async () => withTwo) })} batch={batch} />);
    await screen.findByText('LANTERN_HARBOR_D1');
    expect((screen.getByRole('button', { name: 'Queue 2 encodes' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

