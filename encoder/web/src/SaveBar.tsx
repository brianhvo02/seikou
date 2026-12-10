// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useRef, useState, type Dispatch, type ReactNode } from 'react';
import { ApiError, type HelperApi } from './api';
import type { EpisodesAnswer, RecordAnswer, RecordRelease, ReleaseAnswer, SessionInfo, SubtitleRecord } from './api-types';
import { navigate, routeHref } from './app/router';
import { currentForm, fromRecord, unreadyChoices, releaseOf, toRecord, type HelperAction, type HelperState } from './helper-model';
import { DOWNLOAD_POLL_MS } from './use-downloads';

/** What the save bar needs. `session` and `episodes` are null until the page has loaded them. */
export interface SaveBarProps {
  /** The backend client. */
  readonly api: HelperApi;
  /** The page's state, which Save writes. */
  readonly state: HelperState;
  /** Applies an action; a restored record arrives as `load`, a successful save as `saved`. */
  readonly dispatch: Dispatch<HelperAction>;
  /** The run, or null while it loads. */
  readonly session: SessionInfo | null;
  /** The run's episodes, or null while they load. */
  readonly episodes: EpisodesAnswer | null;
  /** Buttons shown before Save, such as Details. */
  readonly children?: ReactNode;
}

/** A line under the bar: what happened, and whether it went wrong. */
interface Status {
  readonly ok: boolean;
  readonly text: string;
}

/** The message of a failure. */
function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A saved time as the user's clock shows it, such as `10:04`. */
function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** A saved date and time as the user's calendar shows it. */
function dateTimeOf(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/** The Anime Tosho id a release key names (`tosho-<id>`), or null for the user's own files. */
function toshoIdOf(key: string): number | null {
  const m = /^tosho-(\d+)$/.exec(key);
  return m ? Number(m[1]) : null;
}

/** Why Save is off while an episode's chosen file is still downloading. */
const WAITING_TEXT = 'Waiting for subtitles to download';

/** Why Save is off while an episode's chosen file failed to download. */
const failedText = (label: string): string => `${label} did not download; try again on the Releases step, or choose another file`;

/** Whether a release answer's download is still to finish. */
function stillDownloading(answer: ReleaseAnswer): boolean {
  return answer.download?.state === 'queued' || answer.download?.state === 'running';
}

/**
 * `answer` once its download is complete or failed: asked again every second (`HelperApi.download`; a download the
 * backend forgot is read as the stored release). Null when `live` turns false meanwhile.
 */
async function completed(api: HelperApi, answer: ReleaseAnswer, offset: number, live: () => boolean): Promise<ReleaseAnswer | null> {
  let release = answer;
  while (stillDownloading(release)) {
    await new Promise((r) => setTimeout(r, DOWNLOAD_POLL_MS));
    if (!live()) return null;
    try {
      release = await api.download(answer.key, offset);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
      release = { ...(await api.release(answer.key, offset)), download: null };
    }
  }
  return live() ? release : null;
}

/** Said with the line about replacing saved choices when a queued or interrupted encode uses them. */
const QUEUED_JOBS_WARNING = 'A queued encode uses the current choices; it will stop with a mismatch unless you queue it again.';

/**
 * Save for encoding, and what the saved record says when the page loads. Once the run is known it asks for the saved
 * record and, when there is one, for each of its releases again, and restores the record with the releases that came
 * back (`fromRecord`), unless the user has already changed something. When one of the record's releases or some of its
 * cached files are gone, it names each such release and offers "Fetch <release> again", which fetches it from Anime
 * Tosho, puts it back in the pool and restores the saved choices of the episodes that use it (`restoreRelease`),
 * leaving the rest of the page as the user has it; the user's own files cannot be fetched, so it asks to add them
 * again. While an episode with no file now had tracks from a saved release that is missing and not back in the pool,
 * Save is off, because it would write the record without its tracks. Save is also off while an episode's chosen file is
 * not downloaded, and says why: "Waiting for subtitles to download", or, when its download failed, that the release
 * did not download and to try again or choose another file. A saved record whose release is still downloading (the
 * download queue is shared with other sessions) is restored only once that release is complete, the load holding the
 * download meanwhile (and Save off); one that fails, or had already failed when the page loaded, is treated as gone. A release fetched again is waited for the same
 * way before the saved choices are restored, so episodes whose files come last get theirs back too; a failed download
 * says why. Either wait, when the page goes, lets go of the download it held. When the disc's playlist has choices saved for
 * another episode list (said on load, or by a save the backend refused for it), a line says so and that saving here
 * replaces them (and, when a queued or interrupted encode uses them, that it will stop with a mismatch), and only then does Save ask the backend to replace them. Save writes `toRecord` of the state and
 * answers "Saved at <time>" or the server's message. "Queue encode" opens the queue dialog for the run's playlist and episode
 * list; it is on once a record is saved and nothing has changed since. Renders the button row (with `children` first) and, below it, the status
 * and any missing release.
 */
export function SaveBar({ api, state, dispatch, session, episodes, children }: SaveBarProps) {
  const [status, setStatus] = useState<Status | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SubtitleRecord | null>(null);
  const [missing, setMissing] = useState<RecordAnswer['missing']>([]);
  // ids of the saved record's releases the backend no longer holds
  const [goneIds, setGoneIds] = useState<readonly string[]>([]);
  // id of the release being fetched again
  const [fetching, setFetching] = useState<string | null>(null);
  // the episode list another save of this playlist was made for; while it is shown, Save replaces that save
  const [otherSpec, setOtherSpec] = useState<string | null>(null);
  // how many queued or interrupted encodes use the choices that save would replace
  const [queuedJobs, setQueuedJobs] = useState(0);
  // whether the saved record waits for a release's download before it is restored
  const [restoring, setRestoring] = useState(false);
  const dirty = useRef(state.dirty);
  dirty.current = state.dirty;
  const mounted = useRef(true);
  // the release Fetch again holds while it waits for its download; let go of at once if the page goes
  const fetchingKey = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (fetchingKey.current !== null) api.cancelDownload(fetchingKey.current).catch(() => undefined);
      fetchingKey.current = null;
    };
  }, [api]);

  useEffect(() => {
    if (episodes === null) return;
    let live = true;
    // releases this load holds while it waits for their downloads
    const held: string[] = [];
    void (async () => {
      let answer: RecordAnswer;
      try {
        answer = await api.record();
      } catch (e) {
        if (live) setStatus({ ok: false, text: `The saved choices could not be loaded. ${messageOf(e)}` });
        return;
      }
      if (!live) return;
      if (answer.error) {
        setStatus({ ok: false, text: 'The saved choices for this disc could not be read, so the helper starts fresh. Saving replaces them.' });
        return;
      }
      if (answer.otherEpisodeSpec !== undefined) {
        setOtherSpec(answer.otherEpisodeSpec);
        setQueuedJobs(answer.queuedJobs ?? 0);
      }
      if (answer.record === null) return;
      const record = currentForm(answer.record);
      const offset = record.anilist?.episodeOffset ?? 0;
      const asked = await Promise.all(record.releases.map((r) => api.release(r.id, offset).catch((): ReleaseAnswer | null => null)));
      if (!live) return;
      // a release still downloading is waited for (holding it, so it is not cancelled meanwhile): restored before its
      // files are in, its episodes would find no file and later take every track with no timing
      const waitingFor = record.releases.filter((_, i) => asked[i] !== null && stillDownloading(asked[i]!));
      if (waitingFor.length > 0) {
        setRestoring(true);
        setStatus({ ok: true, text: `Waiting for ${waitingFor.map((r) => r.label).join(', ')} to download before restoring the saved choices.` });
      }
      const answers = await Promise.all(
        record.releases.map(async (r, i): Promise<ReleaseAnswer | null> => {
          const first = asked[i] ?? null;
          const toshoId = toshoIdOf(r.id);
          // a download that already failed lacks the files it did not do: gone, so Fetch again is offered
          if (first?.download?.state === 'failed') {
            api.cancelDownload(r.id).catch(() => undefined);
            return null;
          }
          if (first === null || !stillDownloading(first) || toshoId === null) return first;
          try {
            held.push(r.id);
            const done = await completed(api, await api.fetchRelease(toshoId, offset), offset, () => live);
            // the page went: the cleanup let go of it at once (a cancel now could drop a new page's hold)
            if (done === null) return null;
            if (done.download?.state === 'failed') {
              api.cancelDownload(r.id).catch(() => undefined);
              return null;
            }
            return done;
          } catch {
            if (live) api.cancelDownload(r.id).catch(() => undefined);
            return null;
          }
        }),
      );
      // the wait is over: a release restored is the pool's to let go of, one that failed was let go of above
      held.length = 0;
      setRestoring(false);
      if (!live) return;
      const found = answers.filter((a): a is ReleaseAnswer => a !== null);
      const gone = record.releases.filter((_, i) => answers[i] === null).map((r) => r.id);
      setSaved(record);
      setMissing(answer.missing);
      setGoneIds(gone);
      if (dirty.current) {
        setStatus({ ok: true, text: `Choices saved ${dateTimeOf(record.savedAt)} were found after you started. Reload the page to go back to them.` });
        return;
      }
      dispatch({ type: 'load', state: fromRecord(record, found, episodes) });
      const when = dateTimeOf(record.savedAt);
      const partly = gone.length > 0;
      setStatus({ ok: true, text: partly ? `Restored what was saved ${when}, except ${gone.length === 1 ? 'a release' : 'some releases'}.` : `Restored the choices saved ${when}.` });
    })();
    return () => {
      // a page gone while it waited lets go of the downloads it held (a restored release is the pool's now)
      for (const key of held) api.cancelDownload(key).catch(() => undefined);
      live = false;
    };
  }, [api, dispatch, episodes]);

  const save = async () => {
    if (session === null || episodes === null) return;
    setSaving(true);
    try {
      const stored = await api.saveRecord(toRecord(state, session, episodes), otherSpec !== null);
      setOtherSpec(null);
      setQueuedJobs(0);
      dispatch({ type: 'saved' });
      setSaved(stored);
      setMissing([]);
      setGoneIds([]);
      setStatus({ ok: true, text: `Saved at ${timeOf(stored.savedAt)}` });
    } catch (e) {
      const spec = e instanceof ApiError && e.code === 'other-episode-spec' ? e.details.episodeSpec : undefined;
      if (typeof spec === 'string') {
        // nothing was saved: the line below now says what saving again replaces
        setOtherSpec(spec);
        const jobs = e instanceof ApiError ? e.details.queuedJobs : undefined;
        setQueuedJobs(typeof jobs === 'number' ? jobs : 0);
        setStatus(null);
      } else setStatus({ ok: false, text: messageOf(e) });
    } finally {
      setSaving(false);
    }
  };

  const fetchAgain = async (record: SubtitleRecord, gone: RecordRelease, toshoId: number) => {
    setFetching(gone.id);
    const offset = state.episodeOffset;
    fetchingKey.current = gone.id;
    try {
      // the backend downloads the release file by file; the saved choices are restored once every file is in
      const release = await completed(api, await api.fetchRelease(toshoId, offset), offset, () => mounted.current);
      // the page went while it waited: its cleanup let go of the download at once
      if (release === null) return;
      if (release.download?.state === 'failed') {
        api.cancelDownload(gone.id).catch(() => undefined);
        throw new Error(release.download.reason ?? `${gone.label} did not download.`);
      }
      dispatch({ type: 'restoreRelease', record, release, disc: episodes });
      setMissing((m) => m.filter((x) => x.id !== gone.id));
      setGoneIds((ids) => ids.filter((id) => id !== gone.id));
      setStatus({ ok: true, text: `Fetched ${gone.label} again and restored the saved choices that use it.` });
    } catch (e) {
      setStatus({ ok: false, text: messageOf(e) });
    } finally {
      if (fetchingKey.current === gone.id) fetchingKey.current = null;
      setFetching(null);
    }
  };

  // the saved releases that are gone (or some of whose files are); one gone from the backend but back in the pool
  // (added again in step 1) no longer counts
  const missingOf = (r: RecordRelease): number => missing.filter((m) => m.id === r.id).reduce((n, m) => n + m.files.length, 0);
  const gone = (saved?.releases ?? []).filter((r) => (goneIds.includes(r.id) && releaseOf(state, r.id) === null) || missingOf(r) > 0);
  // saving now would write no tracks for the episodes that used a release that is not in the pool
  // (an episode the user has since given another file or marked none no longer counts)
  const blocks = (r: RecordRelease): boolean =>
    releaseOf(state, r.id) === null && (saved?.episodes.some((e) => state.choices[e.index] === undefined && e.tracks.some((t) => t.release === r.id)) ?? false);
  const blocked = gone.some(blocks);
  // Save waits until every chosen track is downloaded; a failed one must be tried again or replaced
  const unready = unreadyChoices(state);
  const failedRelease = unready.find((u) => u.failed)?.pooled.release.label ?? null;
  const waitText = failedRelease !== null ? failedText(failedRelease) : unready.length > 0 ? WAITING_TEXT : null;
  const waiting = waitText !== null;

  return (
    <>
      <div className="actions">
        {children}
        <button
          type="button"
          className="quiet"
          disabled={session === null || saved === null || state.dirty || saving}
          onClick={() => {
            if (session !== null) {
              navigate(routeHref({ kind: 'queueNew', discKey: session.discKey, playlistId: session.playlistId, spec: session.episodeSpec, noSubtitles: false }, location.search));
            }
          }}
        >
          Queue encode
        </button>
        <button
          type="button"
          className="primary"
          disabled={session === null || saving || blocked || waiting || restoring}
          aria-describedby={waiting ? 'save-waiting' : undefined}
          onClick={() => void save()}
        >
          Save for encoding
        </button>
      </div>
      {waiting && (
        <p id="save-waiting" className="save-status muted">
          {waitText}
        </p>
      )}
      {(status !== null || gone.length > 0 || otherSpec !== null) && (
        <div className="save-notes">
          {otherSpec !== null && (
            <p className="save-status">
              {`Subtitle choices are saved for episodes ${otherSpec}; saving here replaces them.`}
              {queuedJobs > 0 && ` ${QUEUED_JOBS_WARNING}`}
            </p>
          )}
          {status !== null && (
            <p className={status.ok ? 'save-status muted' : 'save-status error'} role="status">
              {status.text}
            </p>
          )}
          {saved !== null &&
            gone.map((r) => {
              const files = missingOf(r);
              const toshoId = toshoIdOf(r.id);
              return (
                <div className="save-missing" key={r.id}>
                  <p>
                    {files > 0
                      ? `${files} ${files === 1 ? 'file' : 'files'} of ${r.label} ${files === 1 ? 'is' : 'are'} gone from the helper's cache.`
                      : `${r.label} is gone from the helper's cache.`}{' '}
                    {toshoId === null ? 'These were your own files. Add them again in step 1.' : 'Fetch it again to use the saved choices.'}
                    {blocks(r) && ' Saving is off until the release is back, so the saved choices are not overwritten.'}
                  </p>
                  {toshoId !== null && (
                    <button type="button" className="quiet" disabled={fetching !== null} onClick={() => void fetchAgain(saved, r, toshoId)}>
                      {fetching === r.id ? `Fetching ${r.label}…` : `Fetch ${r.label} again`}
                    </button>
                  )}
                </div>
              );
            })}
        </div>
      )}
    </>
  );
}
