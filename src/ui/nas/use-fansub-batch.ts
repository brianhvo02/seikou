// SPDX-License-Identifier: LGPL-3.0-or-later
import { useCallback, useEffect, useState } from 'react';
import type { FansubBatch } from '@seikou/nas/nas-api';
import { NasHttpError, type NasClient } from './nas-client';
import { pollMs } from './fansub-batch-model';

/** What `useFansubBatch` gives: the batch as last read, whether the NAS has forgotten it, and a way to take a newer answer (a stop's). */
export interface FansubBatchView {
  /** The batch as last read; null before the first answer, without a batch, or once forgotten. */
  readonly batch: FansubBatch | null;
  /** The NAS no longer knows the batch (a restart, or an hour after it ended). */
  readonly gone: boolean;
  /** Takes an answer read elsewhere (Stop's), in place of the last read. */
  replace(b: FansubBatch): void;
}

/**
 * Follows a season batch on the NAS: asks for it at once, then every `pollMs(menuOpen)` while it runs, and stops asking
 * once it has ended, when the NAS no longer knows it, when `batchId` changes and on unmount. The batch itself runs on
 * the NAS whatever the page does; this only reads it.
 */
export function useFansubBatch(nas: Pick<NasClient, 'batch'> | null, batchId: string | null, menuOpen: boolean): FansubBatchView {
  const [read, setRead] = useState<{ readonly id: string; readonly batch: FansubBatch | null; readonly gone: boolean } | null>(null);
  const mine = batchId !== null && read?.id === batchId ? read : null;
  const ended = mine !== null && (mine.gone || (mine.batch !== null && mine.batch.state !== 'running'));

  useEffect(() => {
    if (nas === null || batchId === null || ended) return;
    let on = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => {
      nas.batch(batchId).then(
        (b) => {
          if (!on) return;
          setRead({ id: batchId, batch: b, gone: false });
          if (b.state === 'running') timer = setTimeout(ask, pollMs(menuOpen));
        },
        (err: unknown) => {
          if (!on) return;
          if (err instanceof NasHttpError && err.status === 404) {
            setRead({ id: batchId, batch: null, gone: true });
            return;
          }
          console.warn('reading the subtitle batch failed', err);
          timer = setTimeout(ask, pollMs(menuOpen));
        },
      );
    };
    ask();
    return () => {
      on = false;
      clearTimeout(timer);
    };
  }, [nas, batchId, menuOpen, ended]);

  const replace = useCallback((b: FansubBatch) => setRead({ id: b.id, batch: b, gone: false }), []);
  return { batch: mine?.batch ?? null, gone: mine?.gone ?? false, replace };
}
