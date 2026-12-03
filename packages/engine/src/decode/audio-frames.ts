/**
 * The frame syntax a framer cuts: AC-3 (also a TrueHD core), E-AC-3 (access units made of substreams), DTS (core
 * frames; extension substreams are dropped), DTS-HD (a core frame and the extension substream after it, as one packet),
 * DTS Express (extension substream frames with no core, each a packet: a Blu-ray's secondary audio) or TrueHD (MLP
 * access units, from the first major sync).
 */
export type FramerKind = 'ac3' | 'eac3' | 'dts' | 'dtshd' | 'dtsexpress' | 'truehd';

/** One frame (E-AC-3: one access unit) ready for the decoder. */
export interface AudioFrame {
  /** The frame's bytes, from its sync word. */
  readonly data: Uint8Array;
  /** Presentation time in microseconds: the PES PTS where a frame starts in a payload, else the previous frame's end. */
  readonly ptsUs: number;
  /** Duration in 48 kHz sample frames. */
  readonly samples: number;
}

interface Parsed {
  readonly size: number;
  readonly samples: number;
  /** Starts an access unit (E-AC-3: independent substream 0); other frames join the open one. */
  readonly startsUnit: boolean;
  readonly drop?: boolean;
}

const SAMPLE_RATE = 48_000;
/** AC-3 frame size in 16-bit words per frmsizecod at 48 kHz (ATSC A/52 Table 5.18). */
const AC3_WORDS_48K = [
  64, 64, 80, 80, 96, 96, 112, 112, 128, 128, 160, 160, 192, 192, 224, 224, 256, 256, 320, 320, 384, 384, 448, 448, 512, 512, 640, 640, 768, 768, 896,
  896, 1024, 1024, 1152, 1152, 1280, 1280,
];
const EAC3_BLOCKS = [1, 2, 3, 6];
const DTS_SYNC = 0x7ffe8001;
const EXSS_SYNC = 0x64582025;
/** A DTS Express (LBR) frame at 48 kHz lasts 4096 sample frames. */
const DTS_EXPRESS_SAMPLES = 4096;
/** TrueHD's major sync word, at byte 4 of an access unit that carries one. */
const TRUEHD_MAJOR_SYNC = 0xf8726fba;
/** One MLP access unit lasts 1/1200 s: 40 sample frames at 48 kHz (80 at 96, 160 at 192). */
const TRUEHD_UNIT_SAMPLES = 40;

function readBits(b: Uint8Array, bitPos: number, count: number): number {
  let v = 0;
  for (let i = 0; i < count; i++) {
    const p = bitPos + i;
    v = v * 2 + ((b[p >> 3] >> (7 - (p & 7))) & 1);
  }
  return v;
}

/** Splits a codec's PES payloads into frames (or E-AC-3 access units) and gives each a PTS. */
export class AudioFramer {
  private carry: Uint8Array = new Uint8Array(0);
  private nextPtsUs: number | null = null;
  /** PTS of the push a frame started in, for the carried frame that was cut off at that push's end. */
  private carryPtsUs: number | null = null;
  private group: { parts: Uint8Array[]; ptsUs: number; samples: number } | null = null;
  /** TrueHD: a major sync has been seen since the last reset or resync, so unit lengths can be trusted. */
  private synced = false;

  constructor(private readonly kind: FramerKind) {}

  /**
   * Adds a PES payload and returns the frames that are now complete. A frame cut off at the end is kept for the next
   * push; bytes that are no frame are skipped one at a time until a sync word is found.
   */
  push(data: Uint8Array, ptsUs: number): AudioFrame[] {
    const buf = this.carry.length === 0 ? data : concat(this.carry, data);
    const newFrom = this.carry.length;
    const out: AudioFrame[] = [];
    let ptsPending = true;
    let at = 0;
    while (at < buf.length) {
      const parsed = this.kind === 'dts' || this.kind === 'dtshd' || this.kind === 'dtsexpress' ? this.parseDts(buf, at) : this.kind === 'truehd' ? this.parseTrueHd(buf, at) : this.parseAc3(buf, at);
      if (parsed === 'resync') {
        at++;
        continue;
      }
      if (parsed === null) {
        // Header cut off by the push boundary: keep this push's PTS for it unless it turns out to be a dependent frame.
        if (at >= newFrom && ptsPending) {
          this.carryPtsUs = ptsUs;
          ptsPending = false;
        }
        break;
      }
      const start = at;
      if (at + parsed.size > buf.length) {
        if (start >= newFrom && ptsPending && parsed.startsUnit) {
          this.carryPtsUs = ptsUs;
          ptsPending = false;
        }
        break;
      }
      const carriedPtsUs = start < newFrom ? this.carryPtsUs : null;
      this.carryPtsUs = null;
      const bytes = buf.slice(at, at + parsed.size);
      at += parsed.size;
      if (parsed.drop) continue;
      if (!parsed.startsUnit) {
        if (this.group && this.kind === 'dtshd') {
          // FFmpeg's dca decoder looks for the extension substream at the core's size rounded up to 4 bytes.
          const pad = (4 - (this.group.parts.reduce((n, p) => n + p.length, 0) % 4)) % 4;
          if (pad > 0) this.group.parts.push(new Uint8Array(pad));
        }
        this.group?.parts.push(bytes);
        continue;
      }
      let frameUs = this.nextPtsUs ?? ptsUs;
      if (carriedPtsUs !== null) {
        frameUs = carriedPtsUs;
      } else if (ptsPending && start >= newFrom) {
        frameUs = ptsUs;
        ptsPending = false;
      }
      this.nextPtsUs = frameUs + (parsed.samples * 1e6) / SAMPLE_RATE;
      if (this.kind === 'eac3' || this.kind === 'dtshd') {
        if (this.group) out.push(finish(this.group));
        this.group = { parts: [bytes], ptsUs: frameUs, samples: parsed.samples };
      } else {
        out.push({ data: bytes, ptsUs: frameUs, samples: parsed.samples });
      }
    }
    this.carry = buf.slice(at);
    return out;
  }

  /** Forgets the carried bytes and the running time (after a seek). */
  reset(): void {
    this.carry = new Uint8Array(0);
    this.nextPtsUs = null;
    this.carryPtsUs = null;
    this.group = null;
    this.synced = false;
  }

  /** At the end of input: the open E-AC-3 or DTS-HD packet, which would otherwise wait for the next one to start. */
  flush(): AudioFrame[] {
    const g = this.group;
    this.group = null;
    return g ? [finish(g)] : [];
  }

  /** TrueHD: the decoder rejected a unit, so the lengths may be off; cut again from the next major sync. */
  resync(): void {
    this.synced = false;
  }

  private parseTrueHd(b: Uint8Array, at: number): Parsed | 'resync' | null {
    if (b.length - at < (this.synced ? 4 : 8)) return null;
    const size = (((b[at] & 0x0f) << 8) | b[at + 1]) * 2;
    if (!this.synced) {
      const sync = ((b[at + 4] << 24) | (b[at + 5] << 16) | (b[at + 6] << 8) | b[at + 7]) >>> 0;
      if (sync !== TRUEHD_MAJOR_SYNC || size < 28) return 'resync';
      this.synced = true;
    } else if (size < 4) {
      this.synced = false;
      return 'resync';
    }
    return { size, samples: TRUEHD_UNIT_SAMPLES, startsUnit: true };
  }

  private parseAc3(b: Uint8Array, at: number): Parsed | 'resync' | null {
    if (b.length - at < 2) return null;
    if (b[at] !== 0x0b || b[at + 1] !== 0x77) return 'resync';
    if (b.length - at < 6) return null;
    const bsid = b[at + 5] >> 3;
    const fscod = b[at + 4] >> 6;
    if (bsid <= 10) {
      const frmsizecod = b[at + 4] & 0x3f;
      if (fscod !== 0 || frmsizecod >= AC3_WORDS_48K.length) return 'resync'; // Blu-ray AC-3 is always 48 kHz
      return { size: AC3_WORDS_48K[frmsizecod] * 2, samples: 1536, startsUnit: true };
    }
    if (bsid > 16) return 'resync';
    const strmtyp = b[at + 2] >> 6;
    if (strmtyp === 3) return 'resync';
    if (fscod !== 0) return 'resync'; // reduced-rate header: corrupt or a false sync; real non-48 kHz streams fail the decoder's rate check
    const substreamId = (b[at + 2] >> 3) & 0x07;
    const frmsiz = ((b[at + 2] & 0x07) << 8) | b[at + 3];
    const blocks = EAC3_BLOCKS[(b[at + 4] >> 4) & 0x03];
    const startsUnit = this.kind !== 'eac3' || (strmtyp !== 1 && substreamId === 0);
    return { size: (frmsiz + 1) * 2, samples: blocks * 256, startsUnit };
  }

  private parseDts(b: Uint8Array, at: number): Parsed | 'resync' | null {
    if (b.length - at < 4) return null;
    const sync = ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
    if (sync === DTS_SYNC) {
      if (this.kind === 'dtsexpress') return 'resync'; // no core in such a stream: not a frame of it
      if (b.length - at < 8) return null;
      const nblks = ((b[at + 4] & 0x01) << 6) | (b[at + 5] >> 2);
      const fsize = (((b[at + 5] & 0x03) << 12) | (b[at + 6] << 4) | (b[at + 7] >> 4)) + 1;
      if (fsize < 96) return 'resync';
      return { size: fsize, samples: (nblks + 1) * 32, startsUnit: true };
    }
    if (sync === EXSS_SYNC) {
      if (b.length - at < 12) return null;
      const base = at * 8 + 32 + 8 + 2; // after sync, UserDefinedBits(8), nExtSSIndex(2)
      const wide = readBits(b, base, 1) === 1;
      const fsize = readBits(b, base + 1 + (wide ? 12 : 8), wide ? 20 : 16) + 1;
      if (this.kind === 'dtsexpress') return { size: fsize, samples: DTS_EXPRESS_SAMPLES, startsUnit: true };
      return { size: fsize, samples: 0, startsUnit: false, drop: this.kind === 'dts' };
    }
    return 'resync';
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function finish(group: { parts: Uint8Array[]; ptsUs: number; samples: number }): AudioFrame {
  return { data: group.parts.length === 1 ? group.parts[0] : concat(...group.parts), ptsUs: group.ptsUs, samples: group.samples };
}
