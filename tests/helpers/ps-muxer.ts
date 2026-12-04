// SPDX-License-Identifier: LGPL-3.0-or-later
// A program stream muxer for the synthetic HD DVD: video, audio and subtitle units into an EVO of 2048-byte packs
// with a navigation pack at each unit's start, and the time map entries that go with it (packages/hddvd/FORMAT.md).
import { evoPack, navPack, packetise, pesCapacity, type BuiltUnit } from './hddvd-builders';

/** One video access unit, in decode order. */
export interface EvoVideoUnit {
  readonly data: Uint8Array;
  /** Presentation and decoding times in 90 kHz ticks (the decoding time defaults to none). */
  readonly pts: number;
  readonly dts?: number;
  /** Starts a group of pictures: a unit (EVOBU) begins here. */
  readonly key: boolean;
}

/** One audio frame or one whole subtitle unit, with its time. */
export interface EvoStreamUnit {
  readonly pts: number;
  readonly payload: Uint8Array;
}

/** What goes into one clip. */
export interface EvoClipSpec {
  readonly video: {
    /** 0xE0 to 0xEF for MPEG-2 and AVC, 0xFD for VC-1 (with `extension` 0x55). */
    readonly streamId: number;
    readonly extension?: number;
    /** Fields a frame lasts: 2 for progressive 29.97 fps video. */
    readonly fieldsPerFrame: number;
    readonly units: readonly EvoVideoUnit[];
  };
  /** Audio streams by private stream 1 sub-id (0xC0 up), a frame per unit. */
  readonly audio: readonly { readonly subId: number; readonly frames: readonly EvoStreamUnit[] }[];
  /** Subtitle streams by sub-id (0x20 up), an encoded `8bitRLC` unit per unit. */
  readonly subtitles: readonly { readonly subId: number; readonly units: readonly EvoStreamUnit[] }[];
}

/** A muxed clip. */
export interface MuxedEvo {
  readonly evo: Uint8Array;
  /** The time map's entries. */
  readonly units: BuiltUnit[];
  /** The first unit's start time and the clip's end time. */
  readonly startPts: number;
  readonly endPts: number;
}

/** One video field in 90 kHz ticks, times two (to stay in whole numbers). */
const TWO_FIELDS = 3003;

/**
 * Muxes one clip. A unit runs from a key picture to the next: its navigation pack, its pictures (each starting a
 * packet with its time stamps), then the audio frames and subtitle units whose times fall in it (those before the
 * first unit's start go in the first, those after the last unit's in the last). Throws when the video does not
 * start with a key picture or a unit is longer than a time map entry can say.
 */
export function muxEvo(spec: EvoClipSpec): MuxedEvo {
  const video = spec.video.units;
  if (!video[0]?.key) throw new Error('muxEvo: the video must start with a key picture');
  const groups: EvoVideoUnit[][] = [];
  for (const unit of video) {
    if (unit.key) groups.push([]);
    groups[groups.length - 1]!.push(unit);
  }
  const startOf = (group: readonly EvoVideoUnit[]): number => Math.min(...group.map((unit) => unit.pts));
  const startPts = startOf(groups[0]!);
  const endPts = startPts + Math.round((video.length * spec.video.fieldsPerFrame * TWO_FIELDS) / 2);

  const packs: Uint8Array[] = [];
  const units: BuiltUnit[] = [];
  groups.forEach((group, g) => {
    const from = g === 0 ? -Infinity : startOf(group);
    const to = g + 1 < groups.length ? startOf(groups[g + 1]!) : Infinity;
    const inUnit = (unit: EvoStreamUnit): boolean => unit.pts >= from && unit.pts < to;
    const body: Uint8Array[] = [];
    let firstRef = 0;
    group.forEach((unit, i) => {
      body.push(...packetise({ id: spec.video.streamId, extension: spec.video.extension, pts: unit.pts, dts: unit.dts, payload: unit.data }));
      if (i === 0) firstRef = body.length + 1;
    });
    for (const stream of spec.audio) {
      // Whole frames, as many as fit a pack, behind the sub-id, a frame count and a pointer to the first frame.
      const frames = stream.frames.filter(inUnit);
      for (let i = 0; i < frames.length; ) {
        const room = pesCapacity({ id: 0xbd, pts: frames[i]!.pts }) - 4;
        let count = 0;
        let size = 0;
        while (i + count < frames.length && size + frames[i + count]!.payload.length <= room) size += frames[i + count++]!.payload.length;
        if (count === 0) throw new Error('muxEvo: an audio frame is larger than a pack');
        const payload = new Uint8Array(4 + size);
        payload.set([stream.subId, count, 0, 1]);
        let at = 4;
        for (const frame of frames.slice(i, i + count)) {
          payload.set(frame.payload, at);
          at += frame.payload.length;
        }
        body.push(evoPack([{ id: 0xbd, pts: frames[i]!.pts, payload }]));
        i += count;
      }
    }
    for (const stream of spec.subtitles) {
      for (const unit of stream.units.filter(inUnit)) body.push(...packetise({ id: 0xbd, pts: unit.pts, payload: unit.payload }, new Uint8Array([stream.subId])));
    }
    const size = body.length + 1;
    const fields = group.length * spec.video.fieldsPerFrame;
    if (size > 0x1fff || fields > 0xff) throw new Error(`muxEvo: unit ${g} (${size} packs, ${fields} fields) does not fit a time map entry`);
    packs.push(navPack({ pack: packs.length, startPts: startOf(group), packs: size, clipStartPts: startPts, clipEndPts: endPts }), ...body);
    units.push({ packs: size, fields, firstRef: Math.min(firstRef, 0x7ff) });
  });
  const evo = new Uint8Array(packs.length * 2048);
  packs.forEach((pack, i) => evo.set(pack, i * 2048));
  return { evo, units, startPts, endPts };
}
