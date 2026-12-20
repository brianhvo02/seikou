// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What the NAS keeps of its line-ups: each pair's answer as a small file, and the fingerprints of the sides it has
 * decoded, so a side shared by two pairs or a pair tried again is not decoded twice.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LINE_UP_VERSION, type Fingerprints } from '@seikou/lineup';
import type { OtherReleaseLineUp } from '@seikou/nas/nas-api';

const NAME = /^[0-9a-zA-Z_-]{1,80}$/;
const REFUSALS = new Set(['frame-rate', 'no-match', 'differs', 'too-long', 'failed']);
/** `SKFP`, then the rate, the frame count and the values a frame, each a 32-bit little-endian word. */
const MAGIC = 0x50464b53;
const HEADER_BYTES = 20;

/**
 * The key a pair's answer is kept under: a sha1 over the two sides' stamps (`sideStamp`), the playing side first,
 * and the matcher's version, so an answer is never read for a disc that changed or a matcher that did.
 */
export function pairKey(ownStamp: string, otherStamp: string): string {
  return createHash('sha1').update(JSON.stringify([LINE_UP_VERSION, ownStamp, otherStamp])).digest('hex');
}

function validAnswer(v: unknown): v is OtherReleaseLineUp {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  const whole = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n);
  if (o.state === 'ready') return whole(o.offsetFrames) && whole(o.fpsNum) && whole(o.fpsDen) && (o.fpsNum as number) > 0 && (o.fpsDen as number) > 0;
  if (o.state === 'refused') return typeof o.code === 'string' && REFUSALS.has(o.code) && (o.atMs === undefined || typeof o.atMs === 'number');
  return false;
}

/** Line-up answers and fingerprints under one folder of the data directory. */
export class LineUpStore {
  private readonly prints: string;

  /** `dir` is made when missing; fingerprints are kept up to `maxFingerprintBytes`, the oldest dropped first. */
  constructor(private readonly dir: string, private readonly maxFingerprintBytes: number) {
    this.prints = join(dir, 'fingerprints');
    mkdirSync(this.prints, { recursive: true });
  }

  /** The answer kept under `key` and when it was kept, or null: none, or a file that is not a whole answer. */
  get(key: string): { value: Exclude<OtherReleaseLineUp, { state: 'pending' }>; at: number } | null {
    if (!NAME.test(key)) return null;
    try {
      const read = JSON.parse(readFileSync(join(this.dir, `${key}.json`), 'utf8')) as { v?: unknown; at?: unknown; value?: unknown };
      if (read.v !== 1 || typeof read.at !== 'number' || !validAnswer(read.value) || read.value.state === 'pending') return null;
      return { value: read.value, at: read.at };
    } catch {
      return null;
    }
  }

  /** Keeps `value` under `key` as of `at`, whole or not at all (written beside and renamed). Throws for a key that is not a plain name. */
  put(key: string, value: Exclude<OtherReleaseLineUp, { state: 'pending' }>, at: number): void {
    if (!NAME.test(key)) throw new Error('line-up: bad key');
    const path = join(this.dir, `${key}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify({ v: 1, at, value }));
    renameSync(`${path}.tmp`, path);
  }

  /** The fingerprints kept for a side's stamp, or null: none, or a file cut short. */
  fingerprints(stamp: string): Fingerprints | null {
    if (!NAME.test(stamp)) return null;
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(this.prints, `${stamp}.bin`));
    } catch {
      return null;
    }
    if (bytes.length < HEADER_BYTES || bytes.readUInt32LE(0) !== MAGIC) return null;
    const [fpsNum, fpsDen, count, size] = [bytes.readUInt32LE(4), bytes.readUInt32LE(8), bytes.readUInt32LE(12), bytes.readUInt32LE(16)];
    if (fpsNum === 0 || fpsDen === 0 || bytes.length !== HEADER_BYTES + count * size) return null;
    const frames: Int8Array[] = [];
    // one copy of the values, off the file's buffer: the frames are views of it
    const values = new Int8Array(bytes.buffer.slice(bytes.byteOffset + HEADER_BYTES, bytes.byteOffset + bytes.length));
    for (let i = 0; i < count; i++) frames.push(values.subarray(i * size, (i + 1) * size));
    return { fpsNum, fpsDen, frames };
  }

  /** Keeps a side's fingerprints under its stamp, then drops the oldest others while the folder is over its bound. */
  keepFingerprints(stamp: string, f: Fingerprints): void {
    if (!NAME.test(stamp)) throw new Error('line-up: bad stamp');
    const size = f.frames[0]?.length ?? 0;
    const out = Buffer.alloc(HEADER_BYTES + f.frames.length * size);
    out.writeUInt32LE(MAGIC, 0);
    out.writeUInt32LE(f.fpsNum, 4);
    out.writeUInt32LE(f.fpsDen, 8);
    out.writeUInt32LE(f.frames.length, 12);
    out.writeUInt32LE(size, 16);
    f.frames.forEach((frame, i) => out.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.length), HEADER_BYTES + i * size));
    const path = join(this.prints, `${stamp}.bin`);
    writeFileSync(`${path}.tmp`, out);
    renameSync(`${path}.tmp`, path);
    this.trim(`${stamp}.bin`);
  }

  private trim(keep: string): void {
    const files = readdirSync(this.prints).flatMap((name) => {
      try {
        const st = statSync(join(this.prints, name));
        return [{ name, size: st.size, mtimeMs: st.mtimeMs }];
      } catch {
        return [];
      }
    });
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files.filter((x) => x.name !== keep).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.maxFingerprintBytes) break;
      rmSync(join(this.prints, f.name), { force: true });
      total -= f.size;
    }
  }
}
