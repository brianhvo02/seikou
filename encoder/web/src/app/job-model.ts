// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Job, JobEpisode, JobProgress, JobState } from '../api-types';

// What the queue shows about a job, worked out from the job and its latest progress report. Pure.

/** The share (0 to 1) of an episode that is encoded; the live `progress` report, when it is for this episode, is newer than the job's. */
export function episodeFraction(episode: JobEpisode, progress?: JobProgress): number {
  if (episode.state === 'done' || episode.state === 'packaging-failed' || episode.state === 'upload-waiting') return 1;
  const live = progress !== undefined && progress.episode === episode.index && episode.state === 'running';
  const done = live ? progress.framesDone : episode.framesDone;
  const frames = live ? progress.frames : episode.frames;
  if (frames <= 0) return 0;
  return Math.min(1, done / frames);
}

/** How many of the job's episodes it encodes: those it was not queued without. */
export function encodedCount(job: Job): number {
  return job.episodes.filter((e) => e.skipped !== true).length;
}

/** The episode being encoded now, or null. */
export function runningEpisode(job: Job): JobEpisode | null {
  return job.episodes.find((e) => e.state === 'running') ?? null;
}

/** The share of the whole job that is done, from 0 to 100, every episode counting the same. */
export function overallPercent(job: Job, progress?: JobProgress): number {
  const counted = job.episodes.filter((e) => e.skipped !== true);
  if (counted.length === 0) return job.state === 'done' ? 100 : 0;
  const sum = counted.reduce((n, e) => n + episodeFraction(e, progress), 0);
  return Math.floor((sum / counted.length) * 100);
}

/**
 * Seconds left for the job: the running episode's own estimate plus, for each episode still waiting, the time the
 * running one needs from start to finish at its speed. Null when the speed is not known yet.
 */
export function secondsLeft(job: Job, progress?: JobProgress): number | null {
  const running = runningEpisode(job);
  if (running === null || progress === undefined || progress.episode !== running.index) return null;
  if (progress.etaSeconds === null || progress.fps === null || progress.fps <= 0) return null;
  const waiting = job.episodes.filter((e) => e.state === 'queued').length;
  const frames = progress.frames > 0 ? progress.frames : running.frames;
  return progress.etaSeconds + (frames > 0 ? Math.round((waiting * frames) / progress.fps) : 0);
}

/** A time left in words: "under a minute left", "12 min left", "1 h 05 min left". */
export function formatLeft(seconds: number): string {
  if (seconds < 60) return 'under a minute left';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min left`;
}

/** What a state is called on screen; a running remux (`remux`) is Remuxing. */
export function stateLabel(state: JobState, paused = false, remux = false): string {
  if (state === 'queued' && paused) return 'Paused';
  switch (state) {
    case 'queued':
      return 'Waiting';
    case 'running':
      return remux ? 'Remuxing' : 'Encoding';
    case 'done':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'interrupted':
      return 'Interrupted';
    case 'cancelled':
      return 'Cancelled';
  }
}

/** Bytes done of a total in one unit, the total's: "120 of 640 MB", "1.2 of 4.0 GB" (decimal units). */
export function formatBytesOf(done: number, total: number): string {
  if (total >= 1e9) return `${(done / 1e9).toFixed(1)} of ${(total / 1e9).toFixed(1)} GB`;
  return `${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB`;
}

/** Seconds as text for a millisecond count: at most three decimals, none when whole (`1.043`, `5.5`, `0`). */
const secondsText = (ms: number): string => String(Number((ms / 1000).toFixed(3)));

/**
 * How a remux episode's second release was lined up, once the run has found it: `Lined up with USBD: 1.043 s`, then
 * `, 4 s cut at the start` when part of the second release's start was left out and `, starts 2 s in` when its tracks
 * begin after the episode does. Null before the run has lined it up, or for an episode that has no second release.
 */
export function lineUpLine(job: Job, episode: JobEpisode): string | null {
  const second = job.remux?.second?.[String(episode.index)];
  const found = episode.lineUp;
  if (second === undefined || found === undefined) return null;
  return [
    `Lined up with ${second.label}: ${secondsText(found.offsetMs)} s`,
    ...(found.trimmedStartMs > 0 ? [`, ${secondsText(found.trimmedStartMs)} s cut at the start`] : []),
    ...(found.leadMs > 0 ? [`, starts ${secondsText(found.leadMs)} s in`] : []),
  ].join('');
}

/**
 * What an episode of the open job is doing, in a line: "Fetching from the NAS · 1.2 of 4.0 GB", "Encoding",
 * "Uploading episode 2 of 6 · 45%", "Uploaded" (the NAS took it; its `encodeId`, or a remux's `nasFile`, stays on the episode),
 * "Encoded · upload waits for the NAS", "Upload failed: <reason>", or the plain states.
 */
export function episodeStatus(job: Job, episode: JobEpisode): string {
  if (episode.skipped === true) return 'Already encoded';
  switch (episode.state) {
    case 'queued':
      return 'Waiting';
    case 'done':
      return episode.encodeId !== undefined || episode.nasFile !== undefined ? 'Uploaded' : 'Done';
    case 'packaging-failed':
      return 'Encoded, web package failed';
    case 'upload-failed':
      return `Upload failed: ${episode.error ?? 'the NAS did not take it'}`;
    case 'upload-waiting':
      return 'Encoded · upload waits for the NAS';
    case 'failed':
      return 'Failed';
    case 'running':
      if (episode.step === 'fetching') {
        return episode.stepTotal > 0 ? `Fetching from the NAS · ${formatBytesOf(episode.stepDone, episode.stepTotal)}` : 'Fetching from the NAS';
      }
      if (episode.step === 'uploading') {
        const percent = episode.stepTotal > 0 ? Math.floor((Math.min(episode.stepDone, episode.stepTotal) / episode.stepTotal) * 100) : 0;
        return `Uploading episode ${episode.index} of ${job.episodes.length} · ${percent}%`;
      }
      return isRemux(job) ? 'Remuxing' : 'Encoding';
  }
}

/** The job's wait for the NAS with when it is tried again (the runner's `nasRetryMs`, 60 s), or null. */
export function waitingText(job: Job): string | null {
  return job.waiting === null ? null : `${job.waiting}. Trying again every minute.`;
}

/** Whether the job sends its episodes to the NAS rather than a folder: an encode to its Encodes library, a remux to its remux folder. */
export function sendsToNas(job: Job): boolean {
  return job.settings.destination === 'nas';
}

/** Whether the job remuxes (copies the disc's streams) rather than encodes. */
export function isRemux(job: Job): boolean {
  return job.settings.kind === 'remux';
}

/**
 * A remux job's release folder, from the first file whose path is known (an extra's sits in the folder's `Extras/`);
 * null before the run has named one. For a remux to the NAS it is the folder's name in the NAS's remux folder, from
 * where the NAS filed an episode or where the run staged it.
 */
export function remuxFolderOf(job: Job): string | null {
  if (sendsToNas(job)) {
    const filed = job.episodes.find((e) => e.nasFile !== undefined)?.nasFile;
    if (filed !== undefined) return filed.split('/')[0]!;
    const staged = job.episodes.find((e) => e.path?.startsWith(`${job.outDir}/`))?.path;
    return staged === undefined ? null : staged.slice(job.outDir.length + 1).split('/')[0]!;
  }
  const path = job.episodes.find((e) => e.path !== undefined)?.path;
  if (path === undefined) return null;
  const dir = path.slice(0, path.lastIndexOf('/'));
  return dir.endsWith('/Extras') ? dir.slice(0, -'/Extras'.length) : dir;
}

/** Whether a job has stopped for good (it can be removed, and retried unless it is done). */
export function isFinished(job: Job): boolean {
  return job.state === 'done' || job.state === 'failed' || job.state === 'interrupted' || job.state === 'cancelled';
}

/** The running job, or null; the queue runs one at a time. */
export function runningJob(jobs: readonly Job[] | null): Job | null {
  return jobs?.find((j) => j.state === 'running') ?? null;
}

/** The queue as the Queue page lists it: what is running or waiting in the order it runs, then the finished, newest first. */
export function orderJobs(jobs: readonly Job[]): Job[] {
  const active = jobs.filter((j) => !isFinished(j));
  const running = active.filter((j) => j.state === 'running');
  const waiting = active.filter((j) => j.state !== 'running');
  const finished = jobs.filter(isFinished).sort((a, b) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt));
  return [...running, ...waiting, ...finished];
}

/** The file name of a path, either separator. */
export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).filter((p) => p !== '').pop() ?? path;
}

/** The speed of an encode, such as "21.4 fps". */
export function formatFps(fps: number): string {
  return `${fps.toFixed(1)} fps`;
}

/** Jobs just queued as re-encodes that replace an earlier encode's files, whose page has not said so yet. */
const replacesFiles = new Set<string>();

/** Remembers that the job just queued with `id` replaces an earlier encode's files, for its page to say once. */
export function noteReplacesFiles(id: string): void {
  replacesFiles.add(id);
}

/** Whether the page of job `id` still has to say that it replaces earlier files (see `takeReplacesFilesNotice`). */
export function hasReplacesFilesNotice(id: string): boolean {
  return replacesFiles.has(id);
}

/** Like `hasReplacesFilesNotice`, and forgets the note, so the notice is shown once. */
export function takeReplacesFilesNotice(id: string): boolean {
  return replacesFiles.delete(id);
}
