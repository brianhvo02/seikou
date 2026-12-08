// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ProgramStream } from '@seikou/bdmv/clpi-parser';
import { PesAssembler } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import { openClip, type ClipBytes } from './clip-range';
import type { PlaylistItem } from './playlist';
import { audioChannels, audioRate, videoFormat, videoRate } from './stream-codes';

// An m2ts file is a sequence of 192-byte source packets: a 4-byte header (a 2-bit copy-permission
// indicator and a 30-bit arrival timestamp) followed by one 188-byte MPEG-2 transport packet
// (ISO/IEC 13818-1 §2.4.3.2).
const SOURCE_PACKET_SIZE = 192;

/** Thrown when a clip's streams cannot be described: a PID missing from the CLPI, or no PES with a timestamp. */
export class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeError';
  }
}

/** What the clip-info file and the first video PES say about a clip's video. */
export interface VideoProbe {
  pid: number;
  /** PTS of the first video PES, in 90 kHz ticks (ISO/IEC 13818-1 §2.4.3.7: 33 bits, so it wraps after about 26.5 hours). */
  firstPts90: number;
  /** Frame rate as a fraction, from the stream's `video_rate` code. */
  fpsNum: number;
  fpsDen: number;
  /** Frame size from the stream's `video_format` code. */
  width: number;
  height: number;
  interlaced: boolean;
  /** CLPI stream coding type (0x1b is H.264, 0x24 HEVC, 0x02 MPEG-2, 0xea VC-1). */
  codingType: number;
}

/** What the clip-info file and the first audio PES say about one audio stream. */
export interface AudioProbe {
  pid: number;
  /** PTS of the first PES of this stream, in 90 kHz ticks. */
  firstPts90: number;
  /** Hz, from the stream's audio rate code. */
  sampleRate: number;
  channels: number;
  /** CLPI stream coding type (0x80 LPCM, 0x81 AC-3, 0x82 DTS, 0x83 TrueHD, 0x84 E-AC-3, 0x85 and 0x86 DTS-HD). */
  codingType: number;
}

/** A probed clip: its video stream and its main-path audio streams in playlist order. */
export interface ClipProbe {
  clipId: string;
  video: VideoProbe;
  audio: AudioProbe[];
}

function findStream(item: PlaylistItem, pid: number): ProgramStream {
  for (const program of item.clpi.programs) {
    const stream = program.streams.find((s) => s.pid === pid);
    if (stream !== undefined) return stream;
  }
  throw new ProbeError(`Clip ${item.clipId}: PID ${pid} has no stream entry in the CLPI`);
}

/**
 * What `item`'s CLPI says about its video, with no clip read: everything of `probeClip`'s `video` but the first PTS.
 * Throws `ProbeError` when the video PID has no CLPI entry, and on a rate or format code the tables lack.
 */
export function clipVideo(item: PlaylistItem): Omit<VideoProbe, 'firstPts90'> {
  const stream = findStream(item, item.videoPid);
  return { pid: item.videoPid, ...videoRate(stream.rate), ...videoFormat(stream.format), codingType: stream.codingType };
}

/** Reads the m2ts just far enough to get the first PTS of each wanted PID, from the bytes `bytes` gives when set. */
async function firstPtsByPid(item: PlaylistItem, pids: readonly number[], chunkPackets: number, bytes?: ClipBytes): Promise<Map<number, number>> {
  const wanted = new Set(pids);
  const found = new Map<number, number>();
  const assembler = new PesAssembler((pes) => {
    if (wanted.has(pes.pid) && !found.has(pes.pid) && pes.pts !== undefined) found.set(pes.pid, pes.pts);
  });

  const clip = await openClip(item.m2tsPath, bytes);
  try {
    const chunkSize = SOURCE_PACKET_SIZE * chunkPackets;
    let tail = new Uint8Array(0); // partial packet left over from the previous chunk
    let at = 0;
    while (found.size < wanted.size) {
      // A fresh buffer per chunk (the source gives one): the assembler keeps views into packet payloads, so a buffer must never be reused.
      const read = await clip.source.read(item.m2tsPath, at, chunkSize - tail.length);
      if (read.length === 0) break;
      at += read.length;
      const buf = new Uint8Array(tail.length + read.length);
      buf.set(tail);
      buf.set(read, tail.length);
      const whole = buf.length - (buf.length % SOURCE_PACKET_SIZE);
      for (let off = 0; off < whole && found.size < wanted.size; off += SOURCE_PACKET_SIZE) {
        const packet = parseSourcePacket(buf, off);
        if (packet !== null) assembler.push(packet);
      }
      tail = buf.slice(whole);
    }
    if (found.size < wanted.size) assembler.flush();
  } finally {
    await clip.close();
  }

  for (const pid of wanted) {
    if (!found.has(pid)) throw new ProbeError(`Clip ${item.clipId}: no PES with a PTS found for PID ${pid}`);
  }
  return found;
}

/**
 * Describes one play item's clip. Stream attributes come from the CLPI; the first PTS of each
 * stream comes from reading the start of the m2ts (the CLPI does not hold it), and the PTS values
 * are what let the planner place audio relative to video. `chunkPackets` is the read size in
 * source packets (only the memory/speed trade-off; the result does not depend on it). Rejects
 * with `ProbeError` when a stream has no CLPI entry or never shows a PTS before the file ends. With `bytes`, only
 * the bytes it gives the clip are read (`openClip`), and the file ends where they do.
 */
export async function probeClip(item: PlaylistItem, chunkPackets = 512, bytes?: ClipBytes): Promise<ClipProbe> {
  const video0 = clipVideo(item);
  const audioStreams = item.audioPids.map((pid) => findStream(item, pid));
  const firstPts = await firstPtsByPid(item, [item.videoPid, ...item.audioPids], chunkPackets, bytes);
  const ptsOf = (pid: number): number => {
    const pts = firstPts.get(pid);
    if (pts === undefined) throw new ProbeError(`Clip ${item.clipId}: no first PTS for PID ${pid}`);
    return pts;
  };

  // Keys in the order they have always come in, for anything that prints a probe.
  const { pid, codingType, ...shape } = video0;
  const video: VideoProbe = { pid, firstPts90: ptsOf(item.videoPid), ...shape, codingType };
  const audio: AudioProbe[] = audioStreams.map((s) => ({
    pid: s.pid,
    firstPts90: ptsOf(s.pid),
    sampleRate: audioRate(s.rate),
    channels: audioChannels(s.format),
    codingType: s.codingType,
  }));
  return { clipId: item.clipId, video, audio };
}
