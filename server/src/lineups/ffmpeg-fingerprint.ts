// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * An episode's pictures as fingerprints, made by ffmpeg from the disc's own stream files: each piece of the episode
 * decoded, the frames inside it scaled to 64 by 36 luma and read raw from the pipe.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setPriority } from 'node:os';
import { CodingType } from '@seikou/bdmv/stream-types';
import { FINGERPRINT_HEIGHT, FINGERPRINT_SIZE, FINGERPRINT_WIDTH, normaliseFingerprint, type Fingerprints } from '@seikou/lineup';
import type { ReleaseSide } from '@seikou/nas/nas-api';
import type { ClipInput } from '../levels/encoder';
import type { DiscInfo } from '../levels/level-version';
import { stretchPieces, type Stretch, type StretchPiece } from './stretch';

/** How ffmpeg decodes the pictures: on the processor, or with Intel Quick Sync. */
export type VideoDecode = 'software' | 'qsv';

/** The nice value of a fingerprinting ffmpeg: everything a viewer waits for comes first. */
const NICE = 10;
const STDERR_TAIL_BYTES = 4096;

const QSV_DECODERS = new Map<number, string>([
  [CodingType.AVC, 'h264_qsv'],
  [CodingType.HEVC, 'hevc_qsv'],
  [CodingType.MPEG2_VIDEO, 'mpeg2_qsv'],
]);

/**
 * ffmpeg's arguments for one piece: the clip's byte range as a transport stream with its own time stamps kept, the
 * frames stamped from half a frame before the in time to half a frame before the out time (a frame stamped a tick
 * early is still the piece's), each as 64 by 36 grey bytes on standard output, and each one's time stamp on standard
 * error (`showinfo`), which is how `fingerprintSide` knows the first picture is the piece's first. `qsv` decodes on the GPU where the
 * coding has a Quick Sync decoder here (VC-1 never).
 */
export function fingerprintArgs(piece: StretchPiece, rate: { fpsNum: number; fpsDen: number }, decode: VideoDecode, input: ClipInput): string[] {
  const half = Math.round((90_000 * rate.fpsDen) / rate.fpsNum / 2);
  const source = 'path' in input ? `subfile,,start,${piece.fromByte},end,${piece.toByte ?? 0},,:${input.path}` : 'pipe:0';
  const decoder = decode === 'qsv' ? QSV_DECODERS.get(piece.codingType) : undefined;
  const select = `select='gte(pts,${piece.inPts90 - half})*lt(pts,${piece.outPts90 - half})'`;
  return [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-copyts',
    ...(decoder ? ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-c:v', decoder] : []),
    '-f', 'mpegts', '-i', source,
    '-map', '0:v:0', '-an', '-sn',
    '-vf', `${select}${decoder ? ',hwdownload,format=nv12' : ''},scale=${FINGERPRINT_WIDTH}:${FINGERPRINT_HEIGHT}:flags=bilinear,format=gray,showinfo=checksum=0`,
    '-fps_mode', 'passthrough',
    '-f', 'rawvideo', 'pipe:1',
  ];
}

/**
 * What a side's fingerprints depend on: a sha1 over each piece's clip path, byte range, times, and the clip's size
 * and modification time now. Throws an `Error` when a clip is gone.
 */
export async function sideStamp(disc: DiscInfo, stretch: Stretch): Promise<string> {
  const hash = createHash('sha1');
  for (const p of stretch.pieces) {
    const clip = await disc.source.clip(p.clipPath);
    const stamp = clip && (await clip.stamp());
    if (!stamp) throw new Error(`line-up: ${p.clipPath} of disc ${disc.id} is gone`);
    hash.update(JSON.stringify([p.clipPath, p.fromByte, p.toByte, p.inPts90, p.outPts90, stamp.size, stamp.mtimeMs]));
  }
  return hash.digest('hex');
}

/** What `fingerprintSide` needs. */
export interface FingerprintSideOptions {
  readonly disc: DiscInfo;
  readonly side: ReleaseSide;
  readonly ffmpegPath: string;
  readonly decode: VideoDecode;
  /** Stops the decode: the running ffmpeg is killed and the call rejects with the signal's reason. */
  readonly signal: AbortSignal;
  /** Starts ffmpeg; default `child_process.spawn`. */
  readonly spawn?: typeof nodeSpawn;
}

/**
 * The fingerprints of `side`'s frames, in order, one ffmpeg run per piece at a lowered priority, with the side's
 * stamp (`sideStamp`, taken before the first read). Rejects with the signal's reason when aborted, with an `Error`
 * naming ffmpeg's last words when it fails or ends inside a frame, with an `Error` when a piece's first picture is
 * stamped a frame or more after its in time (the frames before it did not decode, and every index would be off), and
 * with what `stretchPieces` throws.
 */
export async function fingerprintSide(o: FingerprintSideOptions): Promise<Fingerprints & { stamp: string }> {
  const stretch = stretchPieces(o.disc, o.side);
  const stamp = await sideStamp(o.disc, stretch);
  const frames: Int8Array[] = [];
  for (const piece of stretch.pieces) {
    o.signal.throwIfAborted();
    const clip = await o.disc.source.clip(piece.clipPath);
    if (!clip) throw new Error(`line-up: ${piece.clipPath} of disc ${o.disc.id} is gone`);
    await runPiece(o, piece, stretch, clip.input, frames);
  }
  return { fpsNum: stretch.fpsNum, fpsDen: stretch.fpsDen, frames, stamp };
}

function runPiece(o: FingerprintSideOptions, piece: StretchPiece, stretch: Stretch, input: ClipInput, frames: Int8Array[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const frame90 = (90_000 * stretch.fpsDen) / stretch.fpsNum;
    const child = (o.spawn ?? nodeSpawn)(o.ffmpegPath, fingerprintArgs(piece, stretch, o.decode, input), { stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    let stderr = Buffer.alloc(0);
    let held = Buffer.alloc(0);
    // standard error up to the first picture's line: its stamp says whether the decoder gave the piece's first picture
    let head = '';
    let firstPts: number | null = null;
    let count = 0;
    const feed = 'read' in input ? input.read(piece.fromByte, piece.toByte ?? undefined) : null;
    const finish = (err?: unknown): void => {
      if (settled) return;
      settled = true;
      o.signal.removeEventListener('abort', onAbort);
      feed?.destroy();
      if (err !== undefined) {
        child.kill('SIGKILL');
        reject(err);
      } else resolve();
    };
    const onAbort = (): void => finish(o.signal.reason);
    o.signal.addEventListener('abort', onAbort, { once: true });
    if (child.pid !== undefined) {
      try {
        setPriority(child.pid, NICE);
      } catch {
        // the decode runs at the server's priority
      }
    }
    child.on('error', (err) => finish(new Error(`line-up: ffmpeg could not start: ${err.message}`)));
    child.stdin.on('error', () => {}); // ffmpeg closing its input early ends in its exit code
    if (feed) {
      feed.on('error', (err) => finish(err));
      feed.pipe(child.stdin);
    } else child.stdin.end();
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL_BYTES);
      if (firstPts !== null) return;
      head = (head + chunk.toString('latin1')).slice(-STDERR_TAIL_BYTES);
      const first = /showinfo[^\n]*\bn: *0 +pts: *(-?\d+)/.exec(head);
      if (first) {
        firstPts = Number(first[1]);
        head = '';
      }
    });
    child.stdout.on('data', (chunk: Buffer) => {
      const data = held.length ? Buffer.concat([held, chunk]) : chunk;
      const whole = data.length - (data.length % FINGERPRINT_SIZE);
      count += whole / FINGERPRINT_SIZE;
      for (let at = 0; at < whole; at += FINGERPRINT_SIZE) frames.push(normaliseFingerprint(data.subarray(at, at + FINGERPRINT_SIZE)));
      held = Buffer.from(data.subarray(whole));
    });
    child.on('close', (code) => {
      if (code !== 0) finish(new Error(`line-up: ffmpeg ended with ${code ?? 'a signal'} on ${piece.clipPath}: ${stderr.toString('utf8').trim()}`));
      else if (held.length) finish(new Error(`line-up: ffmpeg ended inside a frame of ${piece.clipPath}`));
      else if (count > 0 && firstPts === null) finish(new Error(`line-up: ffmpeg did not say when the first picture of ${piece.clipPath} is`));
      else if (firstPts !== null && firstPts >= piece.inPts90 + frame90) {
        finish(new Error(`line-up: ${piece.clipPath} starts ${Math.round((firstPts - piece.inPts90) / 90)} ms after its in time: the first pictures did not decode`));
      } else finish();
    });
  });
}
