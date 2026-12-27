// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * HDR to SDR conversion for the canvas path: what one pixel of PQ (SMPTE ST 2084) video in BT.2020 colours becomes on
 * an sRGB canvas. PQ code values go to linear light, BT.2020 to BT.709, the brightness through BT.2390's roll-off
 * (everything under a knee as it is, the rest eased up to the stream's peak landing on SDR white), and the result to
 * sRGB. SDR white stands for 203 cd/m², BT.2408's HDR reference white, so a scene's ordinary whites stay bright and
 * only highlights are compressed. {@link toneMapPixel} is the reference; {@link TONE_MAP_FRAGMENT} is the same maths
 * as the WebGL2 shader the tone mapper runs.
 * @internal
 */
import { readHdrSei } from '@seikou/bdmv/codecs/hdr-sei';
import { splitNalUnits } from '@seikou/bdmv/codecs/param-sets';
import { pqEotf } from './hdr-overlay';

/** The luminance, in cd/m², that SDR white (1.0) stands for: BT.2408's HDR reference white. */
export const SDR_WHITE_NITS = 203;
/** The peak assumed for a stream that carries no content light level, in cd/m². */
export const DEFAULT_PEAK_NITS = 1000;
const PQ_PEAK_NITS = 10000;

// SMPTE ST 2084 (PQ) constants
const PQ_M1 = 2610 / 16384;
const PQ_M2 = (2523 / 4096) * 128;
const PQ_C1 = 3424 / 4096;
const PQ_C2 = (2413 / 4096) * 32;
const PQ_C3 = (2392 / 4096) * 32;

/** BT.2020 to BT.709 in linear light (BT.2087), row by row. */
export const BT2020_TO_BT709 = [
  [1.6605, -0.5876, -0.0728],
  [-0.1246, 1.1329, -0.0083],
  [-0.0182, -0.1006, 1.1187],
] as const;

/**
 * The maximum content light level an H.265 access unit carries in its SEI, in cd/m²; null when it has none (or the
 * unit can't be read).
 */
export function streamMaxCll(accessUnit: Uint8Array): number | null {
  try {
    return readHdrSei(splitNalUnits(accessUnit)).light?.maxCll ?? null;
  } catch {
    return null;
  }
}

/** The PQ code value in [0, 1] of a luminance in cd/m² (the inverse of SMPTE ST 2084's EOTF). */
export function pqInverseEotf(nits: number): number {
  const y = Math.pow(Math.min(Math.max(nits, 0), PQ_PEAK_NITS) / PQ_PEAK_NITS, PQ_M1);
  return Math.pow((PQ_C1 + PQ_C2 * y) / (1 + PQ_C3 * y), PQ_M2);
}

/**
 * The peak the curve is built for, in cd/m²: the stream's maximum content light level when it gives one, else 1000.
 * The mastering display's peak is not used: discs often declare 4000 or 10000 for pictures that never get near it,
 * which would darken everything. Never under SDR white, never over PQ's 10000.
 */
export function toneMapPeak(maxCll: number | null): number {
  if (maxCll === null || !Number.isFinite(maxCll) || maxCll <= 0) return DEFAULT_PEAK_NITS;
  return Math.min(PQ_PEAK_NITS, Math.max(SDR_WHITE_NITS, maxCll));
}

/**
 * BT.2390's EETF for a display whose peak is SDR white: a luminance in cd/m² of a stream that peaks at `peakNits`
 * becomes one in [0, 203]. It works on PQ values scaled by the stream's peak: under the knee (1.5 × the target's
 * share − 0.5) nothing changes, above it a Hermite spline eases to the target. Light above the peak is treated as
 * the peak.
 */
export function toneCurve(nits: number, peakNits: number): number {
  const source = pqInverseEotf(Math.max(peakNits, SDR_WHITE_NITS));
  const target = pqInverseEotf(SDR_WHITE_NITS) / source;
  const knee = 1.5 * target - 0.5;
  const e1 = Math.min(pqInverseEotf(nits) / source, 1);
  if (e1 <= knee || target >= 1) return pqEotf(Math.min(e1, target) * source);
  const t = (e1 - knee) / (1 - knee);
  const t2 = t * t;
  const t3 = t2 * t;
  const e2 = (2 * t3 - 3 * t2 + 1) * knee + (t3 - 2 * t2 + t) * (1 - knee) + (-2 * t3 + 3 * t2) * target;
  return pqEotf(e2 * source);
}

const srgbEncode = (v: number): number => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

/**
 * One pixel: PQ-coded R'G'B' in BT.2020 primaries (each in [0, 1], as WebGL2 gets a decoded HDR frame) to sRGB in
 * [0, 1], for a stream whose peak is `peakNits` (see {@link toneMapPeak}). The curve is applied to the brightest
 * channel after the change to BT.709 and the others follow in proportion, which keeps the hue; colours BT.709 can't
 * hold are clipped to it first.
 */
export function toneMapPixel(pq: readonly [number, number, number] | readonly number[], peakNits: number): [number, number, number] {
  const linear = [pqEotf(pq[0]!), pqEotf(pq[1]!), pqEotf(pq[2]!)];
  const rgb = BT2020_TO_BT709.map((row) => Math.max(0, row[0] * linear[0]! + row[1] * linear[1]! + row[2] * linear[2]!));
  const brightest = Math.max(rgb[0]!, rgb[1]!, rgb[2]!);
  const scale = brightest > 0 ? toneCurve(brightest, peakNits) / brightest : 0;
  return rgb.map((v) => srgbEncode(Math.min(1, (v * scale) / SDR_WHITE_NITS))) as [number, number, number];
}

const f = (n: number): string => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** The vertex shader of the tone mapper: one triangle over the picture, `uv` with its origin at the top left. */
export const TONE_MAP_VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * {@link toneMapPixel} as a WebGL2 fragment shader. `frame` is the decoded HDR frame as the browser uploads it
 * (PQ-coded BT.2020 R'G'B'), `peak` the stream's peak in cd/m². The uploaded frame has 8 bits a channel, and one
 * step of PQ is two to three steps of sRGB in the mid-tones, so each pixel's value is moved by up to half a step
 * either way before the conversion: a gradient's bands become a fine fixed grain.
 */
export const TONE_MAP_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D frame;
uniform float peak;
in vec2 uv;
out vec4 color;

const float M1 = ${f(PQ_M1)};
const float M2 = ${f(PQ_M2)};
const float C1 = ${f(PQ_C1)};
const float C2 = ${f(PQ_C2)};
const float C3 = ${f(PQ_C3)};
const float WHITE = ${f(SDR_WHITE_NITS)};

vec3 pqToNits(vec3 e) {
  vec3 p = pow(max(e, 0.0), vec3(1.0 / M2));
  return 10000.0 * pow(max(p - C1, 0.0) / (C2 - C3 * p), vec3(1.0 / M1));
}
float pqToNits1(float e) {
  float p = pow(max(e, 0.0), 1.0 / M2);
  return 10000.0 * pow(max(p - C1, 0.0) / (C2 - C3 * p), 1.0 / M1);
}
float nitsToPq(float n) {
  float y = pow(clamp(n, 0.0, 10000.0) / 10000.0, M1);
  return pow((C1 + C2 * y) / (1.0 + C3 * y), M2);
}
float toneCurve(float nits) {
  float source = nitsToPq(max(peak, WHITE));
  float target = nitsToPq(WHITE) / source;
  float knee = 1.5 * target - 0.5;
  float e1 = min(nitsToPq(nits) / source, 1.0);
  if (e1 <= knee || target >= 1.0) return pqToNits1(min(e1, target) * source);
  float t = (e1 - knee) / (1.0 - knee);
  float t2 = t * t;
  float t3 = t2 * t;
  float e2 = (2.0 * t3 - 3.0 * t2 + 1.0) * knee + (t3 - 2.0 * t2 + t) * (1.0 - knee) + (-2.0 * t3 + 3.0 * t2) * target;
  return pqToNits1(e2 * source);
}
vec3 srgbEncode(vec3 v) {
  return mix(12.92 * v, 1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, v));
}
void main() {
  // interleaved gradient noise, the same for a pixel on every frame, half a step of the uploaded frame either way
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  vec3 lin = pqToNits(texture(frame, uv).rgb + (noise - 0.5) / 255.0);
  vec3 rgb = max(vec3(0.0), vec3(
    dot(vec3(${BT2020_TO_BT709[0].map(f).join(', ')}), lin),
    dot(vec3(${BT2020_TO_BT709[1].map(f).join(', ')}), lin),
    dot(vec3(${BT2020_TO_BT709[2].map(f).join(', ')}), lin)));
  float brightest = max(rgb.r, max(rgb.g, rgb.b));
  float scale = brightest > 0.0 ? toneCurve(brightest) / brightest : 0.0;
  color = vec4(srgbEncode(min(vec3(1.0), rgb * scale / WHITE)), 1.0);
}
`;
