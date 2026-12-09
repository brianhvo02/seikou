// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Muxing one planned episode into one MKV from sources that run as chains of tools: what an encode and a remux share
 * once their sources are started (chain failures, abort, the `.partial` file and its rename, progress, the temporary
 * folder).
 */
import { mkdtemp, rename, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MkvAttachment, MkvAudioTrack, MkvSubtitleTrack, MkvVideoPacket, TrackLabel, VideoTrackInfo } from '@seikou/matroska';
import type { EncodeEvent } from '../encode';
import { assertPlanFetched } from '../nas/fetch';
import { ChainError, type Chain } from '../pipeline/chain';
import { WavGuardError } from '../pipeline/wav-guard';
import type { SelectedAudio } from '../plan/audio-streams';
import type { EpisodePlan } from '../plan/episodes';
import type { RecordMetadata } from '../subs/record';
import { writeMkv } from './mkv-file';

const SETTLE_TIMEOUT_MS = 5000;
const PROGRESS_INTERVAL_MS = 1000;

/** The error an aborted encode rejects with: named `AbortError`, as the platform's own aborts are. */
export function abortError(): Error {
  return new DOMException('The encode was aborted', 'AbortError');
}

/**
 * `packets` as they are, calling `onPacket` after each one has been taken by the consumer. Once `isAborted()` is true
 * it throws `abortError()` instead of passing on another packet, which stops a mux whose sources are not chains (a
 * copy read straight from the disc) and closes the source.
 */
async function* counting<T>(packets: AsyncIterable<T>, onPacket: () => void, isAborted: () => boolean): AsyncGenerator<T> {
  for await (const packet of packets) {
    if (isAborted()) throw abortError();
    yield packet;
    onPacket();
  }
}

/**
 * Closes `packets` when it is its own iterator (an async generator): its `finally` blocks run, so a clip it reads is
 * closed. An error in closing is ignored, since the mux is failing anyway.
 */
export async function closePackets(packets: AsyncIterable<unknown>): Promise<void> {
  const it = packets as Partial<AsyncIterator<unknown>> & AsyncIterable<unknown>;
  if (typeof it.return !== 'function' || packets[Symbol.asyncIterator]() !== it) return;
  await it.return(undefined).catch(() => undefined);
}

/** A chain's own failure: a tool's `ChainError` or the audio guard's `WavGuardError`, not a reader's symptom of one. */
function isChainFailure(e: unknown): e is ChainError | WavGuardError {
  return e instanceof ChainError || e instanceof WavGuardError;
}

/** After a failure, prefer a chain's own failure over a downstream parse error it caused. */
function chainFailure(chains: Chain[]): Promise<ChainError | WavGuardError | null> {
  // A healthy chain is drained and its output discarded: the episode is failing anyway.
  // The failed reader's async iterator leaves a 'readable' listener behind, which makes resume() a no-op.
  for (const c of chains) {
    c.stream.removeAllListeners('readable');
    c.stream.resume();
  }
  return new Promise((res) => {
    let pending = chains.length;
    const timer = setTimeout(() => res(null), SETTLE_TIMEOUT_MS);
    const finish = (e: ChainError | WavGuardError | null): void => {
      clearTimeout(timer);
      res(e);
    };
    if (pending === 0) finish(null);
    for (const c of chains) {
      c.done.then(
        () => {
          if (--pending === 0) finish(null);
        },
        (e: unknown) => {
          if (isChainFailure(e)) finish(e);
          else if (--pending === 0) finish(null);
        },
      );
    }
  });
}

/** One stretch of a playlist to mux into one MKV, whatever makes its streams (`muxPlan`). */
export interface PlanMuxOptions {
  /** What to cut: from `planEpisodes` or `planRanges`. Its `index` is the episode number the events carry. */
  plan: EpisodePlan;
  /**
   * The audio streams to write, each one track, in track order: their names, languages and default flags label the
   * tracks `start` gives, one for one (an empty list writes the video alone). An encode cuts `audio[i]` from the plan's
   * audio stream `i`; a remux with a second disc puts that disc's streams among them.
   */
  audio: readonly SelectedAudio[];
  /** The MKV to write; it is written as `<outPath>.partial` and renamed once complete. */
  outPath: string;
  /** Where BestSource keeps its index files; must exist. */
  cacheDir: string;
  /** Aborts the mux: every chain is stopped and has exited, no further video packet is written, the partial file is removed, and it rejects with an `AbortError`. */
  signal?: AbortSignal | undefined;
  /** The clock, in milliseconds, that paces `progress` events. Default `Date.now`. */
  now?: (() => number) | undefined;
  /** The MKV's segment title. */
  title?: string | undefined;
  /** The helper record's labels for this episode: the video track's name and language. Chapter titles are the plan's. */
  metadata?: RecordMetadata | null;
  /** The video track's name when there is no record (`metadata` null or left out); empty by default. */
  defaultVideoName?: string;
  /** Segment-level tags written to the MKV (see `episodeTags`); none when left out. */
  tags?: Readonly<Record<string, string>>;
  /** Subtitle tracks muxed after the audio. */
  subtitles?: MkvSubtitleTrack[];
  /** Attachments, such as fonts. */
  attachments?: MkvAttachment[];
}

/** The streams of one plan, as `muxPlan`'s `start` gives them. */
export interface PlanSources {
  /** Every chain of tools that was started; a failure of one stops the others, and all have exited before `muxPlan` settles. */
  chains: Chain[];
  /**
   * The video track and its packets, and each of `o.audio`'s tracks in order, without their labels (`muxPlan` adds
   * them). Called once, right after `start` resolves; every reader of a chain's stream must attach before its first
   * await, since Node discards the unread output of a child that exits while nobody reads it.
   */
  tracks: () => Promise<{ video: VideoTrackInfo; videoPackets: AsyncIterable<MkvVideoPacket>; audio: Omit<MkvAudioTrack, keyof TrackLabel>[] }>;
}

/**
 * Muxes one plan into one MKV from the sources `start` gives. `start` gets a fresh temporary folder for its scripts,
 * starts its chains and resolves without awaiting after the first chain starts; it checks `o.signal` itself before
 * starting any tool. The file is written to `<outPath>.partial` and renamed to `outPath` once complete, so an earlier
 * file of that name survives a failure. `progress` events count the video packets written, at most once a second, and
 * a closing one at 100% follows the rename. When any chain fails the others are stopped, every tool has exited and the
 * partial file is removed before the error is thrown: the chain's own (`ChainError`, `WavGuardError`) when there is
 * one, since a downstream parse error is usually its symptom. `o.signal` aborts the same way and rejects with an
 * `AbortError`. After a failure the video's and each audio track's packets are closed (`return()`), so a source read from the
 * disc closes its clips. On a NAS disc's mirror every clip of the plan must have been fetched whole, else it throws
 * (`assertPlanFetched`) before `start` is called. The temporary folder is removed in every case.
 */
export async function muxPlan(o: PlanMuxOptions, start: (tmp: string) => Promise<PlanSources>, onEvent: (e: EncodeEvent) => void): Promise<void> {
  const isAborted = (): boolean => o.signal?.aborted === true;
  const now = o.now ?? Date.now;
  const { plan, audio, outPath } = o;
  const metadata = o.metadata ?? null;
  const partialPath = `${outPath}.partial`;
  if (isAborted()) throw abortError();
  // BestSource reads the plan's clips whole; on a NAS disc's mirror a clip still only a head would read as zeros.
  await assertPlanFetched(plan);
  const tmp = await mkdtemp(join(tmpdir(), 'encoding-tools-'));
  const chains: Chain[] = [];
  // The first real failure of a chain: an abort that arrives later does not replace it.
  let chainError: ChainError | WavGuardError | null = null;
  const onAbort = (): void => {
    for (const c of chains) c.abort(abortError());
  };
  let tracks: Awaited<ReturnType<PlanSources['tracks']>> | null = null;
  try {
    const sources = await start(tmp);
    chains.push(...sources.chains);
    // A failure in any chain stops the others at once.
    for (const c of chains) {
      c.done.catch((e: unknown) => {
        if (chainError === null && isChainFailure(e)) chainError = e;
        for (const other of chains) if (other !== c) other.abort(e instanceof Error ? e : new Error(String(e)));
      });
    }

    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (isAborted()) onAbort();

    tracks = await sources.tracks();
    let framesDone = 0;
    let lastProgress = now();
    await writeMkv(partialPath, {
      title: o.title,
      video: {
        ...tracks.video,
        name: metadata?.video.name ?? o.defaultVideoName ?? '',
        language: metadata?.video.language || 'und',
        isDefault: true,
      },
      videoPackets: counting(tracks.videoPackets, () => {
        framesDone += 1;
        const t = now();
        // The closing event at 100% is sent once the episode is complete.
        if (t - lastProgress < PROGRESS_INTERVAL_MS || framesDone >= plan.frameCount) return;
        lastProgress = t;
        onEvent({ kind: 'progress', episode: plan.index, message: `Episode ${plan.index}: ${framesDone} of ${plan.frameCount} frames`, framesDone, frames: plan.frameCount });
      }, isAborted),
      audio: tracks.audio.map((track, i) => ({
        ...track,
        name: audio[i]!.name,
        language: audio[i]!.language,
        isDefault: audio[i]!.isDefault,
      })),
      subtitles: o.subtitles ?? [],
      attachments: o.attachments ?? [],
      chapters: plan.chapters.map(({ title, startNs }) => ({ title, startNs })),
      ...(o.tags !== undefined ? { tags: o.tags } : {}),
    });
    await Promise.all(chains.map((c) => c.done));
    // An abort after the last packet (or of a mux with no chain to stop) still keeps the file from its name.
    if (isAborted()) throw abortError();
    // A finished file of the same name is replaced only now, by the rename.
    await rename(partialPath, outPath);
  } catch (err) {
    const wasAborted = isAborted() && chainError === null && !isChainFailure(err);
    const toolError = wasAborted || isChainFailure(err) ? null : await chainFailure(chains);
    for (const c of chains) c.abort(err instanceof Error ? err : new Error(String(err)));
    // Leave no process behind: the partial file is removed only once every tool has exited.
    await Promise.all(chains.map((c) => c.exited));
    // The tools are gone; closing the pipes' read ends frees their descriptors.
    for (const c of chains) c.stream.destroy();
    // A source read straight from the disc holds its clip open until its packets are closed.
    if (tracks !== null) await Promise.all([tracks.videoPackets, ...tracks.audio.map((a) => a.packets)].map(closePackets));
    await unlink(partialPath).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
    throw wasAborted ? abortError() : toolError ?? err;
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
  }
  await rm(tmp, { recursive: true, force: true });
  onEvent({ kind: 'progress', episode: plan.index, message: `Episode ${plan.index}: ${plan.frameCount} of ${plan.frameCount} frames`, framesDone: plan.frameCount, frames: plan.frameCount });
}
