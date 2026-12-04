// SPDX-License-Identifier: LGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadMvcWasm, MvcPictureDecoder, type DecodedPair, type MvcWasm } from './wasm-mvc';

const ES = 'fixtures/synthetic/mvc-es';
const reference = JSON.parse(readFileSync(`${ES}/reference.json`, 'utf8')) as { width: number; height: number; pictures: number; leftSha256: string; rightSha256: string };
const { width: W, height: H } = reference;

/** The access units of an Annex B stream, each starting at a NAL unit of type `delimiter`. */
function accessUnits(bytes: Uint8Array, delimiter: number): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 4 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1 && (bytes[i + 4]! & 31) === delimiter) starts.push(i);
  }
  return starts.map((at, k) => bytes.subarray(at, starts[k + 1] ?? bytes.length));
}

const base = accessUnits(new Uint8Array(readFileSync(`${ES}/base.264`)), 9);
const dependent = accessUnits(new Uint8Array(readFileSync(`${ES}/dependent.264`)), 24);

/** One eye's I420 picture out of a pair laid side by side (`half` 0 the left one). */
function eye(pair: DecodedPair, half: 0 | 1): Uint8Array {
  const w = pair.width / 2;
  const out = new Uint8Array((w * pair.height * 3) / 2);
  let to = 0;
  let from = 0;
  for (const [pw, ph, full] of [[w, pair.height, pair.width], [w / 2, pair.height / 2, pair.width / 2], [w / 2, pair.height / 2, pair.width / 2]] as const) {
    for (let y = 0; y < ph; y++) {
      out.set(pair.data.subarray(from + y * full + half * pw, from + y * full + half * pw + pw), to);
      to += pw;
    }
    from += full * ph;
  }
  return out;
}

function decodeAll(d: MvcPictureDecoder, opts: { dependent?: boolean; from?: number } = {}): DecodedPair[] {
  const out: DecodedPair[] = [];
  for (let i = opts.from ?? 0; i < base.length; i++) {
    d.push(base[i]!, opts.dependent === false ? null : dependent[i]!, i * 41_708);
    out.push(...d.drain());
  }
  out.push(...d.flush());
  return out;
}

describe('MvcPictureDecoder', () => {
  let wasm: MvcWasm;
  beforeAll(async () => {
    wasm = await loadMvcWasm(readFileSync('packages/engine/wasm/mvc/mvc.wasm'));
  });

  it('decodes both views exactly as the encoder reconstructed them, side by side', () => {
    const d = new MvcPictureDecoder(wasm, { baseViewIsRight: false });
    const pairs = decodeAll(d);
    d.close();
    expect(pairs).toHaveLength(reference.pictures);
    const left = createHash('sha256');
    const right = createHash('sha256');
    for (const p of pairs) {
      expect(p).toMatchObject({ stereo: true, width: 2 * W, height: H });
      left.update(eye(p, 0));
      right.update(eye(p, 1));
    }
    expect(left.digest('hex')).toBe(reference.leftSha256);
    expect(right.digest('hex')).toBe(reference.rightSha256);
    expect(pairs.map((p) => p.ptsUs)).toEqual(Array.from({ length: reference.pictures }, (_, i) => i * 41_708));
  });

  it('puts the white square that only the right view has in the right half', () => {
    const d = new MvcPictureDecoder(wasm, { baseViewIsRight: false });
    const pair = decodeAll(d)[48]!;
    d.close();
    expect(pair.data[48 * pair.width + W + 48]).toBeGreaterThan(200);
    expect(pair.data[48 * pair.width + 48]).toBeLessThan(200);
  });

  it('puts the base view on the right when the playlist says it is the right eye', () => {
    const d = new MvcPictureDecoder(wasm, { baseViewIsRight: true });
    const pair = decodeAll(d)[48]!;
    d.close();
    expect(pair.data[48 * pair.width + 48]).toBeGreaterThan(200);
    expect(pair.data[48 * pair.width + W + 48]).toBeLessThan(200);
  });

  it('decodes the base view alone as single pictures', () => {
    const d = new MvcPictureDecoder(wasm, { baseViewIsRight: false });
    const pictures = decodeAll(d, { dependent: false });
    d.close();
    expect(pictures).toHaveLength(reference.pictures);
    const left = createHash('sha256');
    for (const p of pictures) {
      expect(p).toMatchObject({ stereo: false, width: W, height: H });
      left.update(p.data);
    }
    expect(left.digest('hex')).toBe(reference.leftSha256);
  });

  it('starts again from a key picture after a reset, with the same pictures', () => {
    const d = new MvcPictureDecoder(wasm, { baseViewIsRight: false });
    const whole = decodeAll(d);
    d.reset();
    const again = decodeAll(d, { from: 48 });
    d.close();
    expect(again).toHaveLength(48);
    expect(again[0]!.ptsUs).toBe(48 * 41_708);
    expect(Buffer.from(again[0]!.data).equals(Buffer.from(whole[48]!.data))).toBe(true);
    expect(Buffer.from(again[47]!.data).equals(Buffer.from(whole[95]!.data))).toBe(true);
  });

  it('goes on in single pictures when the dependent view stops coming', () => {
    const d = new MvcPictureDecoder(wasm, { baseViewIsRight: false });
    const out: DecodedPair[] = [];
    for (let i = 0; i < base.length; i++) {
      d.push(base[i]!, i < 48 ? dependent[i]! : null, i * 41_708);
      out.push(...d.drain());
    }
    out.push(...d.flush());
    d.close();
    expect(out).toHaveLength(reference.pictures);
    expect(out.slice(0, 48).every((p) => p.stereo)).toBe(true);
    expect(out.slice(48).every((p) => !p.stereo && p.width === W)).toBe(true);
  });
});
