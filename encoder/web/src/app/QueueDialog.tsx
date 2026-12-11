// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useId, useState, type FormEvent } from 'react';
import { ApiError } from '../api';
import type { ChapterInfo, EncodeDestination, EncodeSettings, EpisodeInfo, EpisodeSources, NasStatus, NewJob, Profile, RemuxPreview } from '../api-types';
import { noteReplacesFiles } from './job-model';
import { MAX_TEST_PROFILES, testSummary } from './test-model';
import type { AppApi } from './app-api';
import { formatLength } from './DiscPage';
import { episodeRows, episodesPhrase, extraEpisodes, missingTitles, savedExtra, sharedTitles, suggestedTitles } from './episode-info-model';
import { episodeLengths, episodesOf, fromSpec } from './grouping';
import { useDocumentTitle } from './place';
import { Link, navigate, routeHref, type Route, type SeasonRef } from './router';
import { profileSummary, STARTING_SETTINGS } from './SettingsPage';

/** What the dialog needs: the backend client and what the route named. */
export interface SingleQueueProps {
  /** The backend client. */
  readonly api: AppApi;
  /** No batch: this dialog queues the one encode its route named. */
  readonly batch?: undefined;
  /** The library disc. */
  readonly discKey: string;
  /** Five-digit name of the playlist. */
  readonly playlistId: string;
  /** The episode list, as `--episodes` takes it. */
  readonly spec: string;
  /** Whether the "Encode without subtitles" box starts ticked. */
  readonly noSubtitles: boolean;
  /** The profile to start with, by id; the first profile when left out or unknown. */
  readonly profile?: string | undefined;
}

/** One job of a batch: a disc's playlist and episode list, and the 1-based episodes of it still to encode (every one when left out). */
export interface BatchJob {
  readonly discKey: string;
  readonly playlistId: string;
  readonly episodeSpec: string;
  readonly only?: readonly number[];
}

/** A batch: the jobs a season's Queue made, queued in order with one profile to the NAS's Encodes library. */
export interface BatchQueueProps {
  readonly api: AppApi;
  readonly batch: readonly BatchJob[];
  /** The profile to start with, by id; the first profile when left out or unknown. */
  readonly profile?: string | undefined;
  /** The season page the batch was made on, which its links lead back to. */
  readonly from?: SeasonRef | undefined;
}

/** What the dialog takes: the one encode its route named, or a batch. */
export type QueueDialogProps = SingleQueueProps | BatchQueueProps;

interface Loaded {
  readonly label: string | null;
  readonly chapters: readonly ChapterInfo[];
  readonly profiles: readonly Profile[];
  /** False when the backend could not suggest an output folder. */
  readonly folderSuggested: boolean;
  /** The pairing with the NAS; null when the app could not say. */
  readonly nas: NasStatus | null;
  /** The saved episode info (null when none is saved), or `unreadable` when it could not be read. */
  readonly info: EpisodeInfo | null | 'unreadable';
  /** The disc's release label; null when it has none (or it could not be read), and an unlabelled disc never pairs. */
  readonly discLabel: string | null;
  /** The show of the saved subtitle record, which the Episodes page suggests for every episode. */
  readonly recordShow: { readonly id: number } | null;
}

/** What a NAS encode lacks before it can be queued, or what the backend said it lacks. */
interface NasNeeds {
  /** Episodes marked as extras, which the NAS's Encodes library does not keep. */
  readonly extras: readonly number[];
  /** Episodes with no AniList entry. */
  readonly missing: readonly number[];
  /** Episodes whose entry is only a suggestion the Episodes page has not saved. */
  readonly suggested: readonly number[];
  /** Groups of episodes that share one AniList episode. */
  readonly shared: readonly (readonly number[])[];
}

const NO_NEEDS: NasNeeds = { extras: [], missing: [], suggested: [], shared: [] };

const hasNeeds = (n: NasNeeds): boolean => n.extras.length > 0 || n.missing.length > 0 || n.suggested.length > 0 || n.shared.length > 0;

const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);

/** The lines that say what a NAS encode lacks: "Episode 2 has no AniList entry" and the like. */
function needLines(n: NasNeeds): string[] {
  const has = (list: readonly number[]): string => (list.length === 1 ? 'has' : 'have');
  return [
    ...(n.extras.length > 0 ? [`${episodesPhrase(n.extras)} ${n.extras.length === 1 ? 'is an extra' : 'are extras'}; the NAS's Encodes library keeps episodes.`] : []),
    ...(n.missing.length > 0 ? [`${episodesPhrase(n.missing)} ${has(n.missing)} no AniList entry`] : []),
    ...(n.suggested.length > 0 ? [`${episodesPhrase(n.suggested)} ${has(n.suggested)} a suggested AniList entry. Confirm on the Episodes page.`] : []),
    ...n.shared.filter((g) => g.length > 0).map((g) => `${episodesPhrase(g)} ${g.length === 1 ? 'shares' : 'are'} the same AniList episode. The NAS keeps one file for each.`),
  ];
}

/** The profile list used when the profiles cannot be read: the built-in Default alone. */
const FALLBACK_PROFILES: readonly Profile[] = [{ id: 'default', name: 'Default', builtIn: true, settings: STARTING_SETTINGS }];

/** A 409 that says the saved subtitle choices are for another episode list. */
interface Mismatch {
  readonly recordSpec: string;
  readonly spec: string;
}

/** The codes of refusals about the output folder, which are shown beside the folder. */
const FOLDER_ERRORS: ReadonlySet<string> = new Set(['output-not-absolute', 'output-not-allowed', 'output-in-use']);

const text = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);

/** What the dialog says above Queue remux when a file it writes is there already, as an encode's page says it for a re-encode. */
export const REPLACES_LINE = 'Some of these files are there already, so the remux replaces them with its files.';

/** How long the remux name preview waits after the last change before it asks, in milliseconds. */
export const PREVIEW_DELAY_MS = 300;

/** A profile that makes encodes, with its settings known to be an encode's. */
type EncodeProfile = Profile & { readonly settings: EncodeSettings };

const makesEncodes = (p: Profile): p is EncodeProfile => p.settings.kind === 'encode';

/** "{audio} is filled in…", "{audio} and {video} are filled in…": the tokens a remux fills only once it reads the streams. */
export function unfilledNote(tokens: readonly string[]): string {
  const list = tokens.length === 1 ? tokens[0]! : `${tokens.slice(0, -1).join(', ')} and ${tokens[tokens.length - 1]!}`;
  return `${list} ${tokens.length === 1 ? 'is' : 'are'} filled in when the remux reads the streams.`;
}

/** A file's path as the preview lists it: from inside the release folder, so an extra reads `Extras/<name>`. */
const inFolder = (path: string, folder: string): string => (path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path);

/**
 * One episode's second release: where its English tracks come from (`English tracks from <disc> (<label>), episode <n>`),
 * that no second release has it (said only for a disc with a release label, since an unlabelled disc never pairs), or a select to pick one when several do. Nothing until the preview has answered for it.
 */
function SecondRelease({ source, labelled, episode, choice, disabled, onChoose }: { readonly source: EpisodeSources | undefined; readonly labelled: boolean; readonly episode: number; readonly choice: string; readonly disabled: boolean; readonly onChoose: (value: string) => void }) {
  const id = useId();
  if (source === undefined) return null;
  const { candidates } = source;
  if (candidates.length === 0) return !labelled ? null : <span className="hint remux-second">No second release has this episode</span>;
  const [only] = candidates;
  if (candidates.length === 1) return <span className="hint remux-second">{`English tracks from ${only!.discLabel} (${only!.label}), episode ${episode}`}</span>;
  return (
    <span className="remux-second">
      <label className="visually-hidden" htmlFor={id}>{`Second release for episode ${episode}`}</label>
      <select id={id} value={choice} disabled={disabled} onChange={(e) => onChoose(e.target.value)}>
        <option value="">Choose a release</option>
        {candidates.map((c, i) => (
          <option key={`${c.discKey}/${c.playlistId}`} value={String(i)}>
            {`${c.discLabel} (${c.label})`}
          </option>
        ))}
        <option value="none">No second release</option>
      </select>
    </span>
  );
}

/**
 * The page that queues an encode or a remux: the disc, playlist and episode list the route named, a settings profile (with its
 * settings in one line), where the episodes go (a folder on this Mac, the profile's choice by default, or the paired NAS's
 * Encodes library, offered only when paired), the output folder for a folder (the backend's default, editable) and
 * "Encode without subtitles". To the NAS, Queue waits until no episode is an extra, every episode has a saved AniList
 * entry, no two share one, and the NAS keeps encodes, saying what is missing with a link to the Episodes page; the
 * backend's 409 `nas-extra`, `nas-needs-title` and `nas-duplicate-episodes` are shown the same way. Queue
 * encode makes the job and goes to its page (which says once when the job re-encodes into an earlier encode's files). A
 * refusal about the folder (another encode's folder among them) shows beside the folder, any other as an alert;
 * when the saved subtitle choices are for another episode list the alert says both lists and offers to encode without
 * subtitles or to open the helper for this list.
 *
 * With a remux profile (no "Encode without subtitles") the release goes to a folder or, when paired, the NAS's remux
 * folder (the profile's choice by default), and the dialog asks for the release base, filled in with the one remembered
 * for the show. To the NAS it asks for no folder, names the files against the NAS's remux folder, marks those the NAS
 * has already and holds Queue until "Replace them on the NAS" is ticked (sent as `replace`); the NAS's refusal
 * (`nas-remux-off`) shows as the preview's alert, and the queue's `nas-remux-exists` (the NAS took a file since the
 * preview) as an alert with the Replace tick offered. It shows the folder and the files
 * the remux will write (asked again `PREVIEW_DELAY_MS` after the release, folder or episodes change), says when the
 * folder exists and which tokens are filled in only when the remux reads the streams. A refused release shows beside
 * the release, any other refusal of the names as an alert. Under each episode that is not an extra it says where the
 * remux takes the episode's English tracks from, or lets the owner pick a second release when several have it (Queue
 * waits for the pick, and the picks go to the queue). A profile without a second release's tracks shows none.
 */
function SingleQueueDialog({ api, discKey, playlistId, spec, noSubtitles: startNoSubtitles, profile: startProfile }: SingleQueueProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [profileId, setProfileId] = useState('default');
  const [outDir, setOutDir] = useState('');
  const [noSubtitles, setNoSubtitles] = useState(startNoSubtitles);
  const [busy, setBusy] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [alertText, setAlertText] = useState<string | null>(null);
  const [mismatch, setMismatch] = useState<Mismatch | null>(null);
  const [testIds, setTestIds] = useState<readonly string[]>([]);
  const [testError, setTestError] = useState<string | null>(null);
  const [destination, setDestination] = useState<EncodeDestination>('folder');
  /** What the backend said a NAS encode lacks, from its last refusal. */
  const [refusedNeeds, setRefusedNeeds] = useState<NasNeeds | null>(null);
  /** A remux's release base; null until the first preview has offered the remembered one. */
  const [release, setRelease] = useState<string | null>(null);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [preview, setPreview] = useState<RemuxPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  /** Where each episode's English tracks could come from, from the last preview that gave them. */
  const [sources, setSources] = useState<readonly EpisodeSources[]>([]);
  /** The second release picked for an episode that has several: a candidate's index, `none`, or nothing yet. */
  const [choices, setChoices] = useState<Readonly<Record<number, string>>>({});
  /** The preview's refusal of the output folder (a folder that is not a full path yet), shown beside the folder. */
  const [previewFolderError, setPreviewFolderError] = useState<string | null>(null);
  /** The names (`namesKey`) the Replace tick of a remux to the NAS was given for, some of whose files the NAS has already. */
  const [replaceFor, setReplaceFor] = useState<string | null>(null);
  /** The names the queue refused for files the NAS has (`nas-remux-exists`), which the preview may not have shown yet. */
  const [refusedFor, setRefusedFor] = useState<string | null>(null);
  const profile = loaded === null ? undefined : (loaded.profiles.find((p) => p.id === profileId) ?? loaded.profiles[0]);
  /** The remux profile's tail, or null for an encode profile. */
  const tail = profile?.settings.kind === 'remux' ? profile.settings.tail : null;
  /** Whether this is a remux to the paired NAS's remux folder. */
  const remuxToNas = tail !== null && destination === 'nas' && loaded?.nas?.paired === true;
  const what = tail === null ? 'an encode' : 'a remux';
  /** Whether the remux profile has "Add a second release's tracks" off. */
  const noSecond = profile?.settings.kind === 'remux' && profile.settings.second === false;
  useDocumentTitle(loaded?.label ? `${loaded.label} · queue ${what}` : `Queue ${what} · Seikou encoder`);

  // The preview follows what was typed: none while the release is cleared, and none without a folder once the release
  // is filled in (before that it is asked with no folder, which answers the remembered base alone). The last names stay
  // until the next answer; an answer to a request made before the last change is dropped, and a success never clears
  // an error the queue answered.
  // A refusal for files the NAS has, and the tick that answers it, belong to the names they were given for: each holds
  // only while what names the files stays as it was. (Clearing them in the effect below could undo a tick made in the
  // moment the names arrived.)
  const namesKey = JSON.stringify([discKey, playlistId, spec, tail, release, remuxToNas ? '' : outDir.trim(), noSecond, remuxToNas]);
  const replace = replaceFor === namesKey;
  const refusedExisting = refusedFor === namesKey;

  useEffect(() => {
    // a remux to the NAS is named against the NAS's remux folder, with no folder here
    const out = remuxToNas ? '' : outDir.trim();
    setPreviewError(null);
    setPreviewFolderError(null);
    if (tail === null || release === '' || (out === '' && release !== null && !remuxToNas)) {
      setPreview(null);
      if (tail === null) setSources([]);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      const pairing = noSecond ? { second: false as const } : {};
      const where = remuxToNas ? { destination: 'nas' as const } : {};
      api.remuxPreview(discKey, playlistId, { episodes: spec, base: (release ?? '').trim(), tail, out, ...pairing, ...where }).then(
        (answer) => {
          if (!live) return;
          setPreview(answer);
          setSources(answer.sources ?? []);
          setRelease((r) => r ?? answer.rememberedBase ?? '');
        },
        (e: unknown) => {
          if (!live) return;
          setPreview(null);
          setSources([]);
          // A refusal of the names carries no remembered release, so it is asked for on its own (no episodes to refuse).
          if (release === null) {
            api.remuxPreview(discKey, playlistId, { episodes: '', base: '', tail, out: '', ...pairing }).then(
              (answer) => live && setRelease((r) => r ?? answer.rememberedBase ?? ''),
              () => live && setRelease((r) => r ?? ''),
            );
          }
          const message = e instanceof Error ? e.message : String(e);
          const field = e instanceof ApiError ? e.details.field : undefined;
          if (field === 'base') setReleaseError(message);
          else if (field === 'out') setPreviewFolderError(message);
          else setPreviewError(message);
        },
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, discKey, playlistId, spec, tail, release, outDir, noSecond, remuxToNas]);

  useEffect(() => {
    let live = true;
    // The folder suggestion and the profiles are only conveniences: when one fails the dialog still works.
    Promise.all([
      api.library(),
      api.playlist(discKey, playlistId),
      api.profiles().then(
        (p) => (p.length > 0 ? p : FALLBACK_PROFILES),
        () => FALLBACK_PROFILES,
      ),
      api.jobDefaults(discKey, playlistId).then(
        (d) => d.outDir as string | null,
        () => null,
      ),
      api.nas().then(
        (n): NasStatus | null => n,
        () => null,
      ),
      api.episodeInfo(discKey, playlistId).then(
        (i): EpisodeInfo | null | 'unreadable' => i,
        () => 'unreadable' as const,
      ),
      Promise.resolve()
        .then(() => api.discLabel(discKey))
        .then(
          (l): string | null => l,
          () => null,
        ),
    ]).then(
      ([library, playlist, profiles, suggested, nas, info, discLabel]) => {
        if (!live) return;
        setLoaded({
          label: library.discs.find((d) => d.key === discKey)?.label ?? null,
          chapters: playlist.chapters,
          profiles,
          folderSuggested: suggested !== null,
          nas,
          info,
          discLabel,
          recordShow: playlist.record?.anilist ?? null,
        });
        const first = profiles.find((p) => p.id === startProfile) ?? profiles[0];
        setProfileId(first?.id ?? 'default');
        setDestination(first?.settings.destination === 'nas' && nas?.paired === true ? 'nas' : 'folder');
        const firstEncode = first !== undefined && makesEncodes(first) ? first : profiles.find(makesEncodes);
        setTestIds(firstEncode === undefined ? [] : [firstEncode.id]);
        setOutDir(suggested ?? '');
      },
      (e: unknown) => {
        if (live) setLoadError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [api, discKey, playlistId, startProfile]);

  if (loadError !== null) {
    return (
      <main className="content wide">
        <p className="error" role="alert">
          {loadError}
        </p>
        <p>
          <Link to={{ kind: 'episodes', discKey, playlistId }}>Back to the episodes</Link>
        </p>
      </main>
    );
  }
  if (loaded === null) {
    return (
      <main className="content wide">
        <p className="muted">Reading the disc…</p>
      </main>
    );
  }

  const remux = tail !== null;
  const shownFolderError = folderError ?? (remux ? previewFolderError : null);
  const encodeProfiles = loaded.profiles.filter(makesEncodes);
  const grouping = fromSpec(spec, loaded.chapters.length);
  const episodes = grouping === null ? [] : episodesOf(grouping, loaded.chapters.length);
  const lengths = episodeLengths(episodes, loaded.chapters.map((c) => c.lengthMs));
  const label = loaded.label ?? 'This disc';
  const paired = loaded.nas?.paired === true ? loaded.nas : null;
  const toNas = !remux && destination === 'nas' && paired !== null;
  /** Whether the NAS has some of the remux's files already, which needs the Replace tick. */
  const onNasAlready = remuxToNas && (refusedExisting || (preview !== null && preview.files.some((f) => f.exists)));
  const rows = loaded.info === 'unreadable' ? null : episodeRows(episodes.map((e, i) => ({ index: i + 1, first: e.from })), loaded.info, loaded.recordShow);
  const needs: NasNeeds = rows === null ? NO_NEEDS : { extras: extraEpisodes(rows), missing: missingTitles(rows), suggested: suggestedTitles(rows), shared: sharedTitles(rows) };
  const encodesOff = paired?.encodes === 'not-configured';
  const nasBlocked = toNas && (hasNeeds(needs) || encodesOff);
  const isExtra = (i: number): boolean => rows?.[i] !== undefined && savedExtra(rows[i]!);
  /** The episodes (1-based) that have several second releases to pick from. */
  const asked = !remux || noSecond ? [] : sources.filter((src) => src.candidates.length > 1 && src.episode >= 1 && src.episode <= episodes.length && !isExtra(src.episode - 1));
  /** The pick for an episode with several second releases: the owner's in this dialog, else the one the preview offers (the pick saved last time). */
  const choiceOf = (src: EpisodeSources): string => choices[src.episode] ?? (src.chosen === null ? '' : String(src.chosen));
  const unchosen = asked.some((src) => choiceOf(src) === '');
  /** The picks made in the selects, as the queue takes them; nothing when no select was used. */
  const secondChoices = (): NewJob['second'] => {
    const picked: Record<string, { discKey: string; playlistId: string } | null> = {};
    for (const src of asked) {
      const choice = choiceOf(src);
      if (choice === 'none') picked[String(src.episode)] = null;
      else {
        const c = src.candidates[Number(choice)];
        if (c !== undefined) picked[String(src.episode)] = { discKey: c.discKey, playlistId: c.playlistId };
      }
    }
    return Object.keys(picked).length === 0 ? undefined : picked;
  };

  const choose = (next: string): void => {
    setProfileId(next);
    const picked = loaded.profiles.find((p) => p.id === next);
    if (picked !== undefined) setDestination(picked.settings.destination === 'nas' && paired !== null ? 'nas' : 'folder');
  };

  const submit = async (without: boolean): Promise<void> => {
    if (profile === undefined) return;
    setBusy(true);
    setFolderError(null);
    setAlertText(null);
    setMismatch(null);
    setRefusedNeeds(null);
    setReleaseError(null);
    const s = profile.settings;
    try {
      const second = s.kind === 'remux' ? secondChoices() : undefined;
      const job = await api.createJob(
        s.kind === 'remux'
          ? {
              discKey,
              playlistId,
              episodeSpec: spec,
              settings: { ...s, destination: remuxToNas ? 'nas' : 'folder' },
              outDir: remuxToNas ? '' : outDir.trim(),
              noSubtitles: false,
              release: (release ?? '').trim(),
              ...(second === undefined ? {} : { second }),
              ...(remuxToNas && onNasAlready && replace ? { replace: true } : {}),
            }
          : {
              discKey,
              playlistId,
              episodeSpec: spec,
              settings: toNas ? { ...s, web: false, destination: 'nas' } : { ...s, destination: 'folder' },
              outDir: toNas ? '' : outDir.trim(),
              noSubtitles: without,
            },
      );
      if (job.warning === 'replaces-files') noteReplacesFiles(job.id);
      navigate(routeHref({ kind: 'job', jobId: job.id }, location.search));
    } catch (e) {
      setBusy(false);
      if (!(e instanceof ApiError)) return setAlertText(e instanceof Error ? e.message : String(e));
      if (e.code === 'record-mismatch') return setMismatch({ recordSpec: text(e.details.recordEpisodeSpec, '?'), spec: text(e.details.episodeSpec, spec) });
      if (FOLDER_ERRORS.has(e.code)) return setFolderError(e.message);
      if (e.code === 'bad-release' && e.details.field === 'release') return setReleaseError(e.message);
      // the NAS took files since the preview: the alert names them and the Replace tick is offered
      if (e.code === 'nas-remux-exists') setRefusedFor(namesKey);
      if (e.code === 'nas-extra') return setRefusedNeeds({ ...NO_NEEDS, extras: numbers(e.details.episodes) });
      if (e.code === 'nas-needs-title') return setRefusedNeeds({ ...NO_NEEDS, missing: numbers(e.details.episodes) });
      if (e.code === 'nas-duplicate-episodes') return setRefusedNeeds({ ...NO_NEEDS, shared: [numbers(e.details.episodes)] });
      setAlertText(e.message);
    }
  };

  const openHelper = (): void => {
    setBusy(true);
    api.createSession(discKey, playlistId, spec).then(
      (id) => navigate(routeHref({ kind: 'helper', sessionId: id }, location.search)),
      (e: unknown) => {
        setBusy(false);
        setAlertText(e instanceof Error ? e.message : String(e));
      },
    );
  };

  const toggleTest = (id: string): void =>
    setTestIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : ids.length < MAX_TEST_PROFILES ? [...ids, id] : ids));

  const runTest = async (): Promise<void> => {
    const chosen = encodeProfiles.filter((p) => testIds.includes(p.id));
    if (chosen.length === 0) return;
    setBusy(true);
    setTestError(null);
    try {
      const job = await api.createTest({
        discKey,
        playlistId,
        episodeSpec: spec,
        profiles: chosen.map((p) => ({ id: p.id, name: p.name, settings: p.settings })),
        noSubtitles,
      });
      navigate(routeHref({ kind: 'test', jobId: job.id }, location.search));
    } catch (e) {
      setBusy(false);
      setTestError(e instanceof Error ? e.message : String(e));
    }
  };

  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    void submit(noSubtitles);
  };

  return (
    <main className="content wide queue-dialog">
      <p className="crumb">
        <Link to={{ kind: 'library' }}>Library</Link> / <Link to={{ kind: 'disc', discKey }}>{label}</Link> /{' '}
        <Link to={{ kind: 'episodes', discKey, playlistId }}>Episodes</Link>
      </p>
      <h1 className="page-title disc-title">{remux ? 'Queue a remux' : 'Queue an encode'}</h1>
      <p className="queue-disc">{label}</p>
      <p className="muted">
        Playlist <span className="num">{playlistId}</span>, {episodes.length} {episodes.length === 1 ? 'episode' : 'episodes'} (
        <span className="num">{spec}</span>)
      </p>
      {episodes.length > 0 && (
        <ol className="episode-summary" aria-label="Episodes to encode">
          {episodes.map((ep, i) => (
            <li key={ep.from}>
              <span className="episode-name">Episode {i + 1}</span>
              <span className="num">{formatLength(lengths[i] ?? 0)}</span>
              <span className="muted">{ep.from === ep.to ? `chapter ${ep.from}` : `chapters ${ep.from} to ${ep.to}`}</span>
              {remux && !noSecond && !isExtra(i) && (
                <SecondRelease
                  source={sources.find((src) => src.episode === i + 1)}
                  labelled={loaded.discLabel !== null}
                  episode={i + 1}
                  choice={((src) => (src === undefined ? '' : choiceOf(src)))(sources.find((src) => src.episode === i + 1))}
                  disabled={busy}
                  onChoose={(value) => setChoices((c) => ({ ...c, [i + 1]: value }))}
                />
              )}
            </li>
          ))}
        </ol>
      )}

      <form className="queue-form" onSubmit={onSubmit}>
        <div className="field">
          <label className="field-label" htmlFor="queue-profile">
            Settings profile
          </label>
          <select id="queue-profile" value={profileId} disabled={busy} onChange={(e) => choose(e.target.value)}>
            {loaded.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {profile !== undefined && <span className="hint">{profileSummary(profile.settings)}</span>}
        </div>

        {!remux && encodeProfiles.length > 0 && (
          <fieldset className="field queue-test" aria-labelledby="queue-test-legend">
            <legend className="field-label" id="queue-test-legend">
              Run a test encode first
            </legend>
            <span className="hint">
              Encodes five short stretches of the first episode with each ticked profile (up to {MAX_TEST_PROFILES}), so you can watch them side by side
              and compare the size each would make.
            </span>
            <div className="queue-test-profiles">
              {encodeProfiles.map((p) => {
                const ticked = testIds.includes(p.id);
                return (
                  <div key={p.id} className="queue-test-profile">
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={ticked}
                        disabled={busy || (!ticked && testIds.length >= MAX_TEST_PROFILES)}
                        aria-describedby={`queue-test-${p.id}`}
                        onChange={() => toggleTest(p.id)}
                      />
                      <span>{p.name}</span>
                    </label>
                    <span className="hint" id={`queue-test-${p.id}`}>
                      {testSummary(p.settings)}
                    </span>
                  </div>
                );
              })}
            </div>
            {testError !== null && (
              <span className="error field-error" role="alert">
                {testError}
              </span>
            )}
            <div className="actions">
              <button type="button" className="quiet" disabled={busy || testIds.length === 0} onClick={() => void runTest()}>
                Run test encode
              </button>
            </div>
          </fieldset>
        )}

        {remux ? (
          <div className="field">
            <label className="field-label" htmlFor="queue-release">
              Release
            </label>
            <input
              id="queue-release"
              type="text"
              className="num"
              value={release ?? ''}
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              aria-invalid={releaseError !== null}
              aria-describedby={releaseError !== null ? 'queue-release-error' : 'queue-release-hint'}
              onChange={(e) => {
                setRelease(e.target.value);
                setReleaseError(null);
              }}
            />
            {releaseError !== null ? (
              <span className="error field-error" id="queue-release-error" role="alert">
                {releaseError}
              </span>
            ) : (
              <span className="hint" id="queue-release-hint">
                The show and season, such as <span className="num">Lantern.Road.S01</span>. The folder and the files start with it.
              </span>
            )}
          </div>
        ) : null}

        {remux ? (
          <fieldset className="field queue-destination" aria-labelledby="queue-remux-destination-legend">
            <legend className="field-label" id="queue-remux-destination-legend">
              Where the remux goes
            </legend>
            <label className="check">
              <input type="radio" name="queue-remux-destination" checked={!remuxToNas} disabled={busy} onChange={() => setDestination('folder')} />
              <span>A folder on this Mac</span>
            </label>
            <label className="check">
              <input
                type="radio"
                name="queue-remux-destination"
                checked={remuxToNas}
                disabled={busy || paired === null}
                aria-describedby="queue-remux-nas-hint"
                onChange={() => setDestination('nas')}
              />
              <span>The NAS (remux folder)</span>
            </label>
            <span className="hint queue-destination-hint" id="queue-remux-nas-hint">
              {paired === null ? (
                <>
                  Pair with your NAS in <Link to={{ kind: 'settings' }}>Settings</Link>
                </>
              ) : (
                <>
                  Each episode is uploaded to <span className="num">{paired.host}</span>'s remux folder once it is remuxed, then removed from this Mac,
                  before the next is remuxed.
                </>
              )}
            </span>
          </fieldset>
        ) : (
          <fieldset className="field queue-destination" aria-labelledby="queue-destination-legend">
            <legend className="field-label" id="queue-destination-legend">
              Where the episodes go
            </legend>
            <label className="check">
              <input type="radio" name="queue-destination" checked={!toNas} disabled={busy} onChange={() => setDestination('folder')} />
              <span>A folder on this Mac</span>
            </label>
            <label className="check">
              <input
                type="radio"
                name="queue-destination"
                checked={toNas}
                disabled={busy || paired === null}
                aria-describedby="queue-nas-hint"
                onChange={() => setDestination('nas')}
              />
              <span>The NAS (Encodes library)</span>
            </label>
            <span className="hint queue-destination-hint" id="queue-nas-hint">
              {paired === null ? (
                <>
                  Pair with your NAS in <Link to={{ kind: 'settings' }}>Settings</Link>
                </>
              ) : (
                <>
                  Each episode is uploaded to <span className="num">{paired.host}</span> as {paired.personName} once it is encoded, then removed from this
                  Mac. No web package is made.
                </>
              )}
            </span>
          </fieldset>
        )}

        {toNas ? (
          <>
            {!paired.reachable && <p className="warn">The NAS isn't answering right now. The encode is queued anyway and waits for it.</p>}
            {nasBlocked && (
              <div className="queue-needs">
                <p>Before this can go to the NAS:</p>
                <ul>
                  {encodesOff && <li>The NAS has no encodes folder: ENCODES_MOUNT isn't set in its .env. Set it and restart the NAS.</li>}
                  {needLines(needs).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                {hasNeeds(needs) && (
                  <p>
                    <Link to={{ kind: 'episodes', discKey, playlistId }}>Choose them on the Episodes page</Link>
                  </p>
                )}
              </div>
            )}
            {loaded.info === 'unreadable' && <p className="warn">Couldn't read the episodes' AniList choices. Queueing checks them.</p>}
          </>
        ) : remuxToNas ? null : (
          <div className="field">
            <label className="field-label" htmlFor="queue-out">
              Output folder
            </label>
            <input
              id="queue-out"
              type="text"
              className="num"
              value={outDir}
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              aria-invalid={shownFolderError !== null}
              aria-describedby={shownFolderError !== null ? 'queue-out-error' : 'queue-out-hint'}
              onChange={(e) => {
                setOutDir(e.target.value);
                setFolderError(null);
              }}
            />
            {shownFolderError !== null ? (
              <span className="error field-error" id="queue-out-error" role="alert">
                {shownFolderError}
              </span>
            ) : (
              <span className="hint" id="queue-out-hint">
                {loaded.folderSuggested
                  ? 'A full path. The episodes are written here, and the folder is made if it is missing.'
                  : "Couldn't suggest a folder; type a full path. The folder is made if it is missing."}
              </span>
            )}
          </div>
        )}

        {remux && (
          <section className="field remux-names" aria-labelledby="queue-names-heading">
            <h2 className="field-label" id="queue-names-heading">
              What the remux writes
            </h2>
            {previewError !== null ? (
              <p className="error" role="alert">
                {previewError}
              </p>
            ) : release === '' ? (
              <p className="muted">Type a release to see the names.</p>
            ) : !remuxToNas && (outDir.trim() === '' || previewFolderError !== null) ? (
              <p className="muted">Type an output folder to see the names.</p>
            ) : preview === null ? (
              <p className="muted">Reading the names…</p>
            ) : preview.folder === null ? (
              <p className="muted">Type a release to see the names.</p>
            ) : (
              <>
                <p className="num remux-folder">{preview.folder}</p>
                {remuxToNas && <p className="hint">In the NAS's remux folder.</p>}
                <ul className="remux-files" aria-label="Files the remux writes">
                  {preview.files.map((f) => (
                    <li key={f.episode}>
                      <span className="num">{inFolder(f.path, preview.folder!)}</span>
                      {f.exists && <span className="hint remux-replaces">{remuxToNas ? 'on the NAS already' : 'replaces an existing file'}</span>}
                    </li>
                  ))}
                </ul>
                {preview.folderExists && <p className="warn">{remuxToNas ? 'This folder is on the NAS; the remux adds to it.' : 'This folder exists; the remux adds to it.'}</p>}
                {preview.unfilled.length > 0 && <p className="hint">{unfilledNote(preview.unfilled)}</p>}
              </>
            )}
          </section>
        )}

        {remux && noSubtitles && <p className="hint">A remux keeps the disc's subtitles; the profile's PGS setting decides them.</p>}

        {!remux && (
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={noSubtitles} disabled={busy} onChange={(e) => setNoSubtitles(e.target.checked)} />
              <span>Encode without subtitles</span>
            </label>
            <span className="hint">Leave out the subtitle choices saved for this playlist. The disc's own picture subtitles follow the profile.</span>
          </div>
        )}

        {mismatch !== null && (
          <div className="queue-mismatch" role="alert">
            <p>
              The saved subtitle choices are for episodes <span className="num">{mismatch.recordSpec}</span>, and this {remux ? 'remux' : 'encode'} is for{' '}
              <span className="num">{mismatch.spec}</span>.
            </p>
            <div className="actions">
              {!remux && (
                <button type="button" className="quiet" disabled={busy} onClick={() => void submit(true)}>
                  Encode without subtitles
                </button>
              )}
              <button type="button" className="quiet" disabled={busy} onClick={openHelper}>
                Open the helper
              </button>
            </div>
          </div>
        )}
        {refusedNeeds !== null && (
          <div className="queue-needs" role="alert">
            <ul>
              {needLines(refusedNeeds).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <p>
              <Link to={{ kind: 'episodes', discKey, playlistId }}>Fix them on the Episodes page</Link>
            </p>
          </div>
        )}
        {alertText !== null && (
          <p className="error" role="alert">
            {alertText}
          </p>
        )}

        {onNasAlready && (
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={replace} disabled={busy} onChange={(e) => setReplaceFor(e.target.checked ? namesKey : null)} />
              <span>Replace them on the NAS</span>
            </label>
            <span className="hint">The NAS keeps the files it has unless you tick this.</span>
          </div>
        )}
        {remux && !remuxToNas && preview !== null && preview.files.some((f) => f.exists) && (
          <p className="warn">{REPLACES_LINE}</p>
        )}
        <div className="form-actions">
          <button
            type="submit"
            className="primary"
            disabled={busy || profile === undefined || episodes.length === 0 || nasBlocked || (remux && ((release ?? '').trim() === '' || unchosen || (onNasAlready && !replace)))}
          >
            {busy ? 'Queueing…' : remux ? 'Queue remux' : 'Queue encode'}
          </button>
          <Link to={{ kind: 'episodes', discKey, playlistId }} className="quiet-link">
            Back to the episodes
          </Link>
        </div>
      </form>
    </main>
  );
}

/** What a batch shows of one of its jobs. */
type BatchResult = { readonly state: 'queued' } | { readonly state: 'refused'; readonly message: string };

/**
 * Queues a batch of jobs, one per disc, with one encode profile (a remux profile is not offered: a remux goes to a
 * folder) and the NAS's Encodes library as the destination.
 * The jobs go in order; a refusal is shown beside the disc it belongs to and the rest are still queued. What was
 * refused can be tried again once its cause is fixed.
 */
function BatchQueueDialog({ api, batch, profile: startProfile, from }: BatchQueueProps) {
  const back: Route = from !== undefined ? { kind: 'season', ...from } : { kind: 'library' };
  const backText = from !== undefined ? 'Back to the season' : 'Back to the library';
  const [loaded, setLoaded] = useState<{ profiles: readonly EncodeProfile[]; labels: ReadonlyMap<string, string>; nas: NasStatus | null } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [profileId, setProfileId] = useState('default');
  const [results, setResults] = useState<ReadonlyMap<number, BatchResult>>(new Map());
  const [busy, setBusy] = useState(false);
  useDocumentTitle('Queue encodes · Seikou encoder');

  useEffect(() => {
    let live = true;
    Promise.all([
      api.library(),
      api.profiles().then(
        (p) => (p.length > 0 ? p : FALLBACK_PROFILES),
        () => FALLBACK_PROFILES,
      ),
      api.nas().then(
        (n): NasStatus | null => n,
        () => null,
      ),
    ]).then(
      ([library, profiles, nas]) => {
        if (!live) return;
        // a remux goes to a folder only, so the NAS batch offers encode profiles alone
        const encodes = profiles.filter(makesEncodes);
        setLoaded({ profiles: encodes, labels: new Map(library.discs.map((d) => [d.key, d.label])), nas });
        setProfileId((encodes.find((p) => p.id === startProfile) ?? encodes[0])?.id ?? 'default');
      },
      (e: unknown) => {
        if (live) setLoadError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [api, startProfile]);

  if (loadError !== null) {
    return (
      <main className="content wide">
        <p className="error" role="alert">
          {loadError}
        </p>
        <p>
          <Link to={back}>{backText}</Link>
        </p>
      </main>
    );
  }
  if (loaded === null) {
    return (
      <main className="content wide">
        <p className="muted">Reading the discs…</p>
      </main>
    );
  }

  const profile = loaded.profiles.find((p) => p.id === profileId) ?? loaded.profiles[0];
  const paired = loaded.nas?.paired === true ? loaded.nas : null;
  const encodesOff = paired?.encodes === 'not-configured';
  const labelOf = (job: BatchJob): string => loaded.labels.get(job.discKey) ?? 'A disc';
  const waiting = batch.flatMap((_, i) => (results.get(i)?.state === 'queued' ? [] : [i]));
  const refused = batch.filter((_, i) => results.get(i)?.state === 'refused').length;

  const run = async (): Promise<void> => {
    if (profile === undefined || paired === null) return;
    setBusy(true);
    const settings = { ...profile.settings, web: false, destination: 'nas' as const };
    const next = new Map(results);
    for (const i of waiting) {
      const job = batch[i]!;
      try {
        await api.createJob({
          discKey: job.discKey,
          playlistId: job.playlistId,
          episodeSpec: job.episodeSpec,
          ...(job.only !== undefined ? { only: job.only } : {}),
          settings,
          outDir: '',
          noSubtitles: false,
        });
        next.set(i, { state: 'queued' });
      } catch (e) {
        next.set(i, { state: 'refused', message: e instanceof Error ? e.message : String(e) });
      }
      setResults(new Map(next));
    }
    setBusy(false);
    if (batch.every((_, i) => next.get(i)?.state === 'queued')) navigate(routeHref({ kind: 'queue' }, location.search));
  };

  const count = waiting.length;
  return (
    <main className="content wide queue-dialog">
      <p className="crumb">
        <Link to={back}>{from !== undefined ? 'Season' : 'Library'}</Link>
      </p>
      <h1 className="page-title disc-title">Queue {batch.length === 1 ? 'an encode' : `${batch.length} encodes`}</h1>
      <p className="muted">Each goes to the NAS's Encodes library with the same settings, one after another.</p>
      <ol className="episode-summary queue-batch" aria-label="Encodes to queue">
        {batch.map((job, i) => {
          const result = results.get(i);
          return (
            <li key={`${job.discKey}:${job.playlistId}`} className={result?.state === 'refused' ? 'queue-batch-refused' : undefined}>
              <span className="episode-name">{labelOf(job)}</span>
              <span className="num">{job.only !== undefined ? episodesPhrase(job.only) : 'Every episode'}</span>
              {result === undefined && <span className="muted">Not queued yet</span>}
              {result?.state === 'queued' && <span className="muted">Queued</span>}
              {result?.state === 'refused' && (
                <span className="error" role="alert">
                  {labelOf(job)} was refused: {result.message}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <form
        className="queue-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <div className="field">
          <label className="field-label" htmlFor="queue-profile">
            Settings profile
          </label>
          <select id="queue-profile" value={profileId} disabled={busy} onChange={(e) => setProfileId(e.target.value)}>
            {loaded.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {profile !== undefined && <span className="hint">{profileSummary(profile.settings)}</span>}
        </div>
        {paired === null && (
          <p className="warn">
            Pair with your NAS in <Link to={{ kind: 'settings' }}>Settings</Link> first.
          </p>
        )}
        {encodesOff && <p className="warn">The NAS has no encodes folder: ENCODES_MOUNT isn't set in its .env.</p>}
        {paired !== null && !paired.reachable && <p className="warn">The NAS isn't answering right now. The encodes are queued anyway and wait for it.</p>}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy || profile === undefined || paired === null || encodesOff || count === 0}>
            {busy ? 'Queueing…' : refused > 0 ? `Queue the ${count} left` : `Queue ${count === 1 ? 'encode' : `${count} encodes`}`}
          </button>
          <Link to={back} className="quiet-link">
            {backText}
          </Link>
        </div>
      </form>
    </main>
  );
}

/**
 * The page that queues encodes: one the route named (`SingleQueueDialog`), or with `batch` the jobs a season's Queue
 * made (`BatchQueueDialog`).
 */
export function QueueDialog(props: QueueDialogProps) {
  return props.batch !== undefined ? <BatchQueueDialog api={props.api} batch={props.batch} profile={props.profile} from={props.from} /> : <SingleQueueDialog {...props} />;
}
