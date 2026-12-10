// SPDX-License-Identifier: LGPL-3.0-or-later
/** Keeps the pool's release downloads in step with the backend: polls those that run, and lets go of those that leave. */
import { useEffect, useRef, type Dispatch } from 'react';
import { ApiError, type HelperApi } from './api';
import type { ReleaseAnswer } from './api-types';
import type { HelperAction, HelperState } from './helper-model';

/** How often a queued or running download is asked how far it has got. */
export const DOWNLOAD_POLL_MS = 1000;

/** Why a download the backend no longer knows, of a release it does not store either, failed. */
const GONE_REASON = 'The helper stopped this download.';

/** Whether a pooled release's download is still to finish: queued or running. */
function downloading(state: HelperState['releases'][number]): boolean {
  const s = state.download?.state;
  return s === 'queued' || s === 'running';
}

/**
 * While any pooled release's download is queued or running, asks the backend for each such release every second
 * (`HelperApi.download`, at the state's episode offset) and applies each answer (`updateDownload`); an answer asked at
 * an offset the user has changed since is dropped. A download the backend no longer knows is read once as a stored
 * release (`HelperApi.release`); when it is not stored either, the download is shown as failed. Either ends its
 * polling. Every Anime Tosho release that leaves the pool (removed, dropped with its show, replaced by a restore) is
 * let go of (`HelperApi.cancelDownload`), so the backend stops a download no session wants. Polling stops when the
 * page unmounts.
 */
export function useDownloads(api: HelperApi, state: HelperState, dispatch: Dispatch<HelperAction>): void {
  const offsetNow = useRef(state.episodeOffset);
  offsetNow.current = state.episodeOffset;
  const poolNow = useRef(state.releases);
  poolNow.current = state.releases;

  // releases leaving the pool: compare the keys with those of the last render
  const pooled = useRef<readonly string[]>([]);
  const keys = state.releases.map((p) => p.release.key);
  const keysText = keys.join('\n');
  useEffect(() => {
    const now = new Set(keysText === '' ? [] : keysText.split('\n'));
    for (const key of pooled.current) {
      if (!now.has(key) && key.startsWith('tosho-')) api.cancelDownload(key).catch(() => undefined);
    }
    pooled.current = [...now];
  }, [api, keysText]);

  const active = state.releases.filter(downloading).map((p) => p.release.key).join('\n');
  const offset = state.episodeOffset;
  useEffect(() => {
    if (active === '') return;
    const keys = active.split('\n');
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = (answer: ReleaseAnswer): void => {
      if (live && offsetNow.current === offset) dispatch({ type: 'updateDownload', answer });
    };
    const ask = async (key: string): Promise<void> => {
      try {
        apply(await api.download(key, offset));
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) return;
        // the backend forgot the download: what it stores, if anything, is the release now
        try {
          apply({ ...(await api.release(key, offset)), download: null });
        } catch {
          // gone altogether: the release keeps what it had, and its download shows as failed so it can be tried again
          const pooled = poolNow.current.find((p) => p.release.key === key);
          if (pooled?.download) apply({ ...pooled.release, download: { ...pooled.download, state: 'failed', reason: GONE_REASON } });
        }
      }
    };
    const tick = (): void => {
      void Promise.all(keys.map(ask)).then(() => {
        if (live) timer = setTimeout(tick, DOWNLOAD_POLL_MS);
      });
    };
    timer = setTimeout(tick, DOWNLOAD_POLL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, dispatch, active, offset]);
}
