// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * An episode's pictures as tiny greyscale fingerprints, for lining a second disc's episode up with the first's: the
 * episode's frames, cut and joined exactly as the remux's video is, resized to 64×36 luma by VapourSynth, read raw
 * from `vspipe`, and each evened out for brightness and contrast.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { ChainError } from '../pipeline/chain';
import { videoSourceLines, type VpyOptions } from '../pipeline/vpy';
import type { EpisodePlan } from '../plan/episodes';

/** Width of a fingerprint in pixels. */
export const FINGERPRINT_WIDTH = 64;
/** Height of a fingerprint in pixels. */
export const FINGERPRINT_HEIGHT = 36;
/** Values in one fingerprint: one per pixel, row by row. */
const FINGERPRINT_SIZE = FINGERPRINT_WIDTH * FINGERPRINT_HEIGHT;

/**
 * A fingerprint keeps each normalised value times this, rounded and clamped to a signed byte: steps of 1/32 of a
 * standard deviation, out to about four either side, which holds all but a few values of any real picture.
 */
export const FINGERPRINT_SCALE = 32;

/**
 * A frame whose luma spreads less than this (on the 0 to 255 scale) is taken as flat and left all zeros: normalising
 * a black frame's dither would make loud noise of it, different on every disc.
 */
const FLAT_SPREAD = 1;

const STDERR_TAIL_BYTES = 4096;

/** An episode's fingerprints and its frame rate. */
export interface Fingerprints {
  fpsNum: number;
  fpsDen: number;
  /**
   * One per frame of the episode, in order: the frame's luma values with their mean subtracted, divided by their
   * standard deviation, in units of 1/`FINGERPRINT_SCALE` (a flat frame stays all zeros).
   */
  frames: Int8Array[];
}

/**
 * `values` with their mean subtracted, divided by their (population) standard deviation, times `FINGERPRINT_SCALE`,
 * rounded and clamped to -127 to 127; all zeros when the standard deviation is under one level of 255, which a flat
 * frame's is.
 */
export function normaliseFingerprint(values: ArrayLike<number>): Int8Array {
  const n = values.length;
  const out = new Int8Array(n);
  if (n === 0) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i]!;
  const mean = sum / n;
  let squares = 0;
  for (let i = 0; i < n; i++) squares += (values[i]! - mean) ** 2;
  const spread = Math.sqrt(squares / n);
  if (spread < FLAT_SPREAD) return out;
  const scale = FINGERPRINT_SCALE / spread;
  for (let i = 0; i < n; i++) out[i] = Math.max(-127, Math.min(127, Math.round((values[i]! - mean) * scale)));
  return out;
}

/**
 * The VapourSynth script that outputs an episode's fingerprint pictures: the same sources, frame slices and joins as
 * `buildVideoScript`, resized to 64×36 `GRAY8` (the luma alone). Throws when a path cannot be embedded in a Python raw
 * string.
 */
export function buildFingerprintScript(plan: EpisodePlan, opts: VpyOptions): string {
  return [
    ...videoSourceLines(plan, opts),
    `clip = core.resize.Bilinear(clip, width=${FINGERPRINT_WIDTH}, height=${FINGERPRINT_HEIGHT}, format=vs.GRAY8)`,
    'clip.set_output(0)',
    '',
  ].join('\n');
}

/** Runs `vspipe <script> -` and hands each whole raw frame of its output to `onFrame`; resolves with the frame count. */
function runVspipe(vspipe: string, script: string, onFrame: (bytes: Uint8Array) => void, signal: AbortSignal | undefined): Promise<number> {
  return new Promise<number>((resolveCount, reject) => {
    const proc = spawn(vspipe, [script, '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = Buffer.alloc(0);
    (proc.stderr as Readable).on('data', (d: Buffer) => {
      const all = Buffer.concat([tail, d]);
      tail = all.length > STDERR_TAIL_BYTES ? all.subarray(all.length - STDERR_TAIL_BYTES) : all;
    });
    const onAbort = (): void => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // An abort while the script was being written came before the listener: stop now, before vspipe decodes anything.
    if (signal?.aborted === true) onAbort();

    let spawnError: Error | null = null;
    proc.on('error', (e: Error) => {
      spawnError = e;
    });
    const frame = new Uint8Array(FINGERPRINT_SIZE);
    let filled = 0;
    let count = 0;
    let readError: unknown = null;
    (proc.stdout as Readable).on('data', (chunk: Buffer) => {
      if (readError !== null) return;
      try {
        for (let at = 0; at < chunk.length; ) {
          const take = Math.min(FINGERPRINT_SIZE - filled, chunk.length - at);
          frame.set(chunk.subarray(at, at + take), filled);
          filled += take;
          at += take;
          if (filled === FINGERPRINT_SIZE) {
            onFrame(frame);
            filled = 0;
            count++;
          }
        }
      } catch (e) {
        readError = e;
        onAbort();
      }
    });
    // 'close' comes after the process has exited and its stdio has ended, so the output and stderr tail are complete.
    proc.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted === true) return reject(signal.reason);
      if (spawnError !== null) return reject(new ChainError('vspipe', null, null, `${(spawnError as Error).message}\n${tail.toString('utf8')}`));
      if (readError !== null) return reject(readError);
      if (code !== 0) return reject(new ChainError('vspipe', code, sig, tail.toString('utf8')));
      resolveCount(count);
    });
  });
}

/**
 * Decodes `plan`'s frames through `buildFingerprintScript` and `vspipe` and returns their fingerprints, with the
 * plan's frame rate. The frames share one buffer of signed bytes (2,304 bytes a frame, so about 80 MB for a 24-minute
 * episode and at most about 750 MB for the longest one lined up, `MAX_LINE_UP_MS` in `lineup.ts`). The
 * script goes in a temporary folder that is removed afterwards; BestSource's index files go under `cacheDir` (created
 * if missing) and are reused. Rejects with a `ChainError` carrying vspipe's last stderr output when it fails or cannot
 * start, with an `Error` naming both counts when it gives another number of frames than `plan.frameCount`, and with
 * the signal's reason (vspipe stopped, or never started) when `signal` aborts.
 */
export async function fingerprintEpisode(
  plan: EpisodePlan,
  tools: { vspipe: string },
  cacheDir: string,
  signal?: AbortSignal,
): Promise<Fingerprints> {
  signal?.throwIfAborted();
  const cache = resolve(cacheDir);
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), 'seikou-fingerprint-'));
  try {
    const script = join(dir, 'fingerprint.vpy');
    await writeFile(script, buildFingerprintScript(plan, { cacheDir: cache }));
    const all = new Int8Array(plan.frameCount * FINGERPRINT_SIZE);
    const frames: Int8Array[] = [];
    const count = await runVspipe(
      tools.vspipe,
      script,
      (bytes) => {
        if (frames.length >= plan.frameCount) return;
        const f = all.subarray(frames.length * FINGERPRINT_SIZE, (frames.length + 1) * FINGERPRINT_SIZE);
        f.set(normaliseFingerprint(bytes));
        frames.push(f);
      },
      signal,
    );
    if (count !== plan.frameCount) {
      throw new Error(`Episode ${plan.index}: vspipe gave ${count} fingerprint frames, the episode has ${plan.frameCount}`);
    }
    return { fpsNum: plan.video.fpsNum, fpsDen: plan.video.fpsDen, frames };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
