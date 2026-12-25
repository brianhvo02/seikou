// SPDX-License-Identifier: LGPL-3.0-or-later
// A fifth-order one-bit sigma-delta modulator that turns 44.1 kHz PCM into DSD at 64 times the rate, for synthetic
// Super Audio CD sound. Original code. The design follows the textbook recipe in R. Schreier and G. C. Temes,
// "Understanding Delta-Sigma Data Converters" (IEEE Press / Wiley, 2005): the noise transfer function's zeros at
// the roots of the fifth Legendre polynomial spread over the 20 kHz band (their section on optimized zeros), its
// poles those of a maximally flat (Butterworth) high-pass scaled until the out-of-band gain is 1.5 (Lee's rule), and
// the loop in the error-feedback form, so the signal passes with a gain of exactly one. The coefficients are worked
// out here at load, not copied from anywhere. Full scale is a sample of +1 or -1 (every bit one, or every bit zero).

/** Digital silence in DSD: the byte 0x69 (0b01101001, as many ones as zeros), repeated. */
export const DSD_SILENCE = 0x69;

const ORDER = 5;
const PCM_RATE = 44_100;
const OVERSAMPLE = 64;
const BAND_HZ = 20_000;
const MAX_GAIN = 1.5;

type Complex = [number, number];

const mul = (a: Complex, b: Complex): Complex => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];

/** The coefficients of Π (1 - r z⁻¹) over `roots`, from z⁰ (always 1), real parts only (the roots come in pairs). */
function polynomial(roots: readonly Complex[]): number[] {
  let poly: Complex[] = [[1, 0]];
  for (const r of roots) {
    const next: Complex[] = poly.map((c) => [c[0], c[1]]);
    next.push([0, 0]);
    for (let i = 0; i < poly.length; i++) {
      const t = mul(poly[i], r);
      next[i + 1][0] -= t[0];
      next[i + 1][1] -= t[1];
    }
    poly = next;
  }
  return poly.map((c) => c[0]);
}

/** |P(e^{jω})| for P given from z⁰ in powers of z⁻¹. */
function magnitude(poly: readonly number[], w: number): number {
  let re = 0;
  let im = 0;
  poly.forEach((c, k) => {
    re += c * Math.cos(w * k);
    im -= c * Math.sin(w * k);
  });
  return Math.hypot(re, im);
}

/** The zeros: one at DC and two pairs at the roots of P5 (±0.5385, ±0.9062) scaled to the band edge. */
function zeros(): Complex[] {
  const edge = (2 * Math.PI * BAND_HZ) / (PCM_RATE * OVERSAMPLE);
  const out: Complex[] = [[1, 0]];
  for (const r of [Math.sqrt(5 - 2 * Math.sqrt(10 / 7)) / 3, Math.sqrt(5 + 2 * Math.sqrt(10 / 7)) / 3]) {
    const w = r * edge;
    out.push([Math.cos(w), Math.sin(w)], [Math.cos(w), -Math.sin(w)]);
  }
  return out;
}

/** The poles of a fifth-order Butterworth high-pass cut off at `wc` (radians a sample), through the bilinear transform. */
function butterworthPoles(wc: number): Complex[] {
  const omega = 2 * Math.tan(wc / 2);
  const out: Complex[] = [];
  for (let k = 0; k < ORDER; k++) {
    const theta = (Math.PI * (2 * k + ORDER + 1)) / (2 * ORDER);
    const s: Complex = [Math.cos(theta), Math.sin(theta)];
    // the high-pass pole omega / s, then z = (1 + p/2) / (1 - p/2)
    const d = s[0] * s[0] + s[1] * s[1];
    const p: Complex = [(omega * s[0]) / d, (-omega * s[1]) / d];
    const num: Complex = [1 + p[0] / 2, p[1] / 2];
    const den: Complex = [1 - p[0] / 2, -p[1] / 2];
    const dd = den[0] * den[0] + den[1] * den[1];
    out.push([(num[0] * den[0] + num[1] * den[1]) / dd, (num[1] * den[0] - num[0] * den[1]) / dd]);
  }
  return out;
}

/** The noise transfer function N(z)/D(z): its numerator and denominator, from z⁰, with the largest gain 1.5. */
function design(): { n: number[]; d: number[] } {
  const n = polynomial(zeros());
  const peak = (d: readonly number[]): number => {
    let max = 0;
    for (let i = 0; i <= 2048; i++) {
      const w = (Math.PI * i) / 2048;
      max = Math.max(max, magnitude(n, w) / magnitude(d, w));
    }
    return max;
  };
  let low = 1e-4;
  let high = Math.PI / 2;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (peak(polynomial(butterworthPoles(mid))) > MAX_GAIN) high = mid;
    else low = mid;
  }
  return { n, d: polynomial(butterworthPoles(low)) };
}

const NTF = design();

const TAPS_EACH_SIDE = 24;

/**
 * The interpolation filter: a Kaiser-windowed sinc cut off at 22.05 kHz, 2 × 24 input samples long, as 64 phases;
 * phase p weighs the input samples around output sample 64n + p, each phase scaled to a gain of one.
 */
function interpolationPhases(): Float64Array[] {
  const beta = 8;
  const bessel0 = (x: number): number => {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 40; k++) {
      term *= (x / (2 * k)) ** 2;
      sum += term;
    }
    return sum;
  };
  const phases: Float64Array[] = [];
  for (let p = 0; p < OVERSAMPLE; p++) {
    const h = new Float64Array(2 * TAPS_EACH_SIDE);
    let sum = 0;
    for (let i = 0; i < h.length; i++) {
      // input sample n - TAPS_EACH_SIDE + 1 + i, at a distance t (in input samples) from the output instant n + p/64
      const t = i - TAPS_EACH_SIDE + 1 - p / OVERSAMPLE;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const x = t / TAPS_EACH_SIDE;
      h[i] = Math.abs(x) >= 1 ? 0 : sinc * (bessel0(beta * Math.sqrt(1 - x * x)) / bessel0(beta));
      sum += h[i];
    }
    for (let i = 0; i < h.length; i++) h[i] /= sum;
    phases.push(h);
  }
  return phases;
}

const PHASES = interpolationPhases();

/** A loop state this far from the input means the loop has lost hold; it is cleared. */
const LIMIT = 16;

/**
 * Modulates one channel of 44.1 kHz PCM (full scale ±1) to DSD at 64 times the rate: eight samples a byte, the
 * earliest in the most significant bit, a one for +1. The input is interpolated by a windowed sinc, then shaped by
 * the fifth-order loop; a tiny dither from a fixed seed keeps silence from settling into a pattern, so the output is
 * the same for the same input every time.
 */
export function modulate(pcm: Float64Array, oversample: 64): Uint8Array {
  if (oversample !== OVERSAMPLE) throw new Error('only 64 times oversampling is supported');
  const out = new Uint8Array(pcm.length * (OVERSAMPLE / 8));
  const { n, d } = NTF;
  // the error filter (N - D) / D, both monic, run on the quantization error
  const b = n.map((c, i) => c - d[i]);
  const e = new Float64Array(ORDER + 1);
  const g = new Float64Array(ORDER + 1);
  let seed = 0x2545f491;
  const at = (i: number): number => (i >= 0 && i < pcm.length ? pcm[i] : 0);
  let bit = 0;
  for (let s = 0; s < pcm.length; s++) {
    for (let p = 0; p < OVERSAMPLE; p++) {
      const h = PHASES[p];
      let u = 0;
      for (let i = 0; i < h.length; i++) u += h[i] * at(s - TAPS_EACH_SIDE + 1 + i);
      for (let k = ORDER; k > 0; k--) {
        e[k] = e[k - 1];
        g[k] = g[k - 1];
      }
      let filtered = 0;
      for (let k = 1; k <= ORDER; k++) filtered += b[k] * e[k] - d[k] * g[k];
      g[0] = filtered;
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const dither = ((seed >>> 0) / 0x100000000 - 0.5) * 1e-3;
      const w = u + filtered;
      const v = w + dither >= 0 ? 1 : -1;
      e[0] = v - w;
      if (Math.abs(w) > LIMIT) {
        e.fill(0);
        g.fill(0);
      }
      if (v > 0) out[bit >> 3] |= 0x80 >> (bit & 7);
      bit++;
    }
  }
  return out;
}
