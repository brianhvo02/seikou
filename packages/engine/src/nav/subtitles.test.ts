import { describe, expect, it } from 'vitest';
import { buildMpls } from '../../../../tests/helpers/bdmv-builders';
import { muxM2ts } from '../../../../tests/helpers/ts-muxer';
import {
  dialogPresentationSegment, dialogStyleSegment, textStPes, type DialogPresentationSpec, type TextStUserStyleSpec,
} from '../../../../tests/helpers/textst-builders';
import type { TextStGlyphs } from '@seikou/pg/textst-render';
import { clearSegments, endSegment, pcsSegment, pdsSegment, odsSegment, subtitleSegments, wdsSegment } from '../../../../tests/helpers/pg-builders';
import { parseMpls, type PlayItem } from '@seikou/bdmv/mpls-parser';
import type { UoOp } from '../hdmv/uo-mask';
import { PSR, RegisterFile } from '../hdmv/registers';
import { PgStreamControl, type TextStHost } from './subtitles';
import { SubPathTooLargeError } from './subpath-pg';

const PG_CODING = 0x90;

function item(
  streams: Array<{ pid: number; lang: string; streamType?: number }> = [{ pid: 0x1200, lang: 'eng' }, { pid: 0x1201, lang: 'jpn' }],
  connectionCondition = 1,
): PlayItem {
  const mpls = parseMpls(buildMpls({
    playItems: [{
      clipId: '00001', inTime: 0, outTime: 45_000 * 60, connectionCondition,
      video: [{ pid: 0x1011, codingType: 0x1b }],
      pg: streams.map((s) => ({ pid: s.pid, codingType: PG_CODING, lang: s.lang, streamType: s.streamType, subPathId: 0, subClipId: 0 })),
    }],
  }));
  return mpls.playItems[0]!;
}

function setup(opts: { masked?: UoOp[]; lang?: string; pgAsLibbluray?: boolean } = {}) {
  const regs = new RegisterFile();
  if (opts.lang) regs.psrSettingWrite(PSR.PG_AND_SUB_LANG, ((opts.lang.charCodeAt(0) << 16) | (opts.lang.charCodeAt(1) << 8) | opts.lang.charCodeAt(2)) >>> 0);
  const pids: Array<number | null> = [];
  const masked = new Set(opts.masked ?? []);
  const pg = new PgStreamControl({ regs, isMasked: (op) => masked.has(op), pidChanged: (pid) => pids.push(pid), pgAsLibbluray: opts.pgAsLibbluray });
  return { regs, pg, pids, masked };
}

function push(pg: PgStreamControl, segs: Uint8Array[], ptsUs: number, dtsUs?: number): void {
  for (const data of segs) pg.push({ data, ptsUs, ...(dtsUs !== undefined ? { dtsUs } : {}) });
}

/** Turns stream 1 on with the display flag, as a user pick would. */
function showStream1(regs: RegisterFile): void {
  regs.psrWrite(PSR.PG_STREAM, 0x80000001);
}

describe('PgStreamControl', () => {
  it('initialises PSR2 from the subtitle language when it owns the registers', () => {
    const jpn = setup({ lang: 'jpn' });
    jpn.pg.playItemStarted(item(), true);
    expect(jpn.pg.selection).toEqual({ stream: 2, display: true });
    expect(jpn.pg.pid).toBe(0x1201);

    const def = setup();
    def.pg.playItemStarted(item(), true);
    expect(def.pg.selection).toEqual({ stream: 1, display: false });
    expect(def.pg.pid).toBe(0x1200);
    expect(def.pg.tracks()).toEqual([{ index: 1, language: 'eng' }, { index: 2, language: 'jpn' }]);
  });

  it('renders a display set at its PTS and clears it with the next one', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    push(pg, subtitleSegments({}), 5_000_000);
    push(pg, clearSegments(1), 7_000_000);
    pg.tick(4_999_999);
    expect(pg.plane.hasContent).toBe(false);
    expect(pg.shown).toBeNull();
    pg.tick(5_000_000);
    expect(pg.plane.hasContent).toBe(true);
    expect(pg.shown).toEqual({ objectsShown: 1, forced: 0 });
    pg.tick(6_999_999);
    expect(pg.plane.hasContent).toBe(true);
    pg.tick(7_000_000);
    expect(pg.plane.hasContent).toBe(false);
    expect(pg.shown).toEqual({ objectsShown: 0, forced: 0 });
  });

  it('presents a display set at its PTS, not its DTS', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    push(pg, subtitleSegments({}), 5_000_000, 4_000_000);
    pg.tick(4_000_000);
    expect(pg.plane.hasContent).toBe(false);
    pg.tick(5_000_000);
    expect(pg.plane.hasContent).toBe(true);
  });

  it('clears at once on a seek and never shows what was queued before it', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    push(pg, subtitleSegments({ x: 10 }), 1_000_000);
    push(pg, subtitleSegments({ x: 500 }), 3_000_000);
    pg.tick(1_000_000);
    expect(pg.plane.hasContent).toBe(true);
    pg.seek();
    expect(pg.plane.hasContent).toBe(false);
    pg.tick(3_000_000);
    expect(pg.plane.hasContent).toBe(false);
    push(pg, subtitleSegments({ x: 200 }), 20_000_000);
    pg.tick(20_000_000);
    expect(pg.plane.rgba({ x: 200, y: 900, w: 1, h: 1 })[3]).toBe(255);
  });

  it('switching streams resets the plane at once and asks for the new PID', () => {
    const { regs, pg, pids } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    push(pg, subtitleSegments({}), 1_000_000);
    pg.tick(1_000_000);
    expect(pg.plane.hasContent).toBe(true);
    expect(pg.select({ pg: 2 })).toBe(true);
    expect(pg.plane.hasContent).toBe(false);
    expect(pids).toEqual([0x1201]);
    expect(pg.pid).toBe(0x1201);
    expect(pg.selection).toEqual({ stream: 2, display: true });
    push(pg, subtitleSegments({ x: 300 }), 1_000_000);
    pg.tick(1_100_000);
    expect(pg.plane.rgba({ x: 300, y: 900, w: 1, h: 1 })[3]).toBe(255);
  });

  describe('fed every stream by PID', () => {
    const feed = (pg: PgStreamControl, pid: number, segs: Uint8Array[], ptsUs: number): void => segs.forEach((data) => pg.pushStream(pid, { data, ptsUs }));
    const opaque = (pg: PgStreamControl, x: number): boolean => pg.plane.rgba({ x, y: 900, w: 1, h: 1 })[3] === 255;

    it('a switch shows the other stream\'s subtitle already on screen, with no restart', () => {
      const { regs, pg, pids } = setup();
      showStream1(regs);
      pg.playItemStarted(item(), false);
      feed(pg, 0x1200, subtitleSegments({ x: 10 }), 1_000_000);
      feed(pg, 0x1201, subtitleSegments({ x: 300 }), 1_200_000);
      feed(pg, 0x1201, subtitleSegments({ x: 600 }), 4_000_000); // read ahead of the playhead
      pg.tick(2_000_000);
      expect(opaque(pg, 10)).toBe(true);
      expect(opaque(pg, 300)).toBe(false);
      expect(pg.select({ pg: 2 })).toBe(true);
      expect(pids).toEqual([]);
      expect(pg.pid).toBe(0x1201);
      pg.tick(2_000_000);
      expect(opaque(pg, 10)).toBe(false);
      expect(opaque(pg, 300)).toBe(true);
      // what was read ahead shows at its time, and so does what arrives from now on
      pg.tick(4_000_000);
      expect(opaque(pg, 600)).toBe(true);
      feed(pg, 0x1200, subtitleSegments({ x: 10 }), 6_000_000);
      feed(pg, 0x1201, subtitleSegments({ x: 800 }), 6_000_000);
      pg.tick(6_000_000);
      expect(opaque(pg, 800)).toBe(true);
      expect(opaque(pg, 10)).toBe(false);
    });

    it('turning the display on brings back the subtitle on screen, with no restart', () => {
      const { regs, pg, pids } = setup();
      regs.psrWrite(PSR.PG_STREAM, 1); // stream 1, display off
      pg.playItemStarted(item(), false);
      feed(pg, 0x1200, subtitleSegments({ x: 10 }), 1_000_000);
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
      expect(pg.select({ pg: 1 })).toBe(true);
      pg.tick(2_000_000);
      expect(pids).toEqual([]);
      expect(opaque(pg, 10)).toBe(true);
    });

    it('a seek forgets what was kept', () => {
      const { regs, pg, pids } = setup();
      showStream1(regs);
      pg.playItemStarted(item(), false);
      feed(pg, 0x1201, subtitleSegments({ x: 300 }), 1_000_000);
      pg.seek();
      feed(pg, 0x1201, subtitleSegments({ x: 600 }), 9_000_000);
      pg.select({ pg: 2 });
      pg.tick(9_500_000);
      expect(pids).toEqual([]);
      expect(opaque(pg, 300)).toBe(false);
      expect(opaque(pg, 600)).toBe(true);
    });

    it('resets at a play item change that lies inside what is decoded again', () => {
      const { regs, pg } = setup();
      showStream1(regs);
      pg.playItemStarted(item(), false, 0, true);
      feed(pg, 0x1201, subtitleSegments({ x: 300 }), 1_000_000);
      pg.playItemStarted(item(), false, 3_000_000); // the reader is in the next item; nothing of it has come yet
      pg.select({ pg: 2 });
      pg.tick(2_000_000);
      expect(opaque(pg, 300)).toBe(true);
      pg.tick(3_000_000);
      expect(pg.plane.hasContent).toBe(false);
    });

    it('a stream on a sub-path still asks for the restart', () => {
      const { regs, pg, pids } = setup();
      showStream1(regs);
      pg.playItemStarted(item([{ pid: 0x1200, lang: 'eng' }, { pid: 0x1201, lang: 'jpn', streamType: 2 }]), false);
      feed(pg, 0x1200, subtitleSegments({}), 1_000_000);
      pg.select({ pg: 2 });
      expect(pids).toEqual([null]);
    });
  });

  it('off keeps the stream and shows only forced objects', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    expect(pg.select('off')).toBe(true);
    expect(pg.selection).toEqual({ stream: 1, display: false });
    push(pg, subtitleSegments({ x: 10 }), 1_000_000);
    pg.tick(1_000_000);
    expect(pg.plane.hasContent).toBe(false);
    push(pg, subtitleSegments({ x: 20, forced: true }), 2_000_000);
    pg.tick(2_000_000);
    expect(pg.plane.rgba({ x: 20, y: 900, w: 1, h: 1 })[3]).toBe(255);
    expect(pg.shown).toEqual({ objectsShown: 1, forced: 1 });
  });

  it('turning the display off keeps display sets already queued, so a forced caption read ahead still shows', () => {
    const { regs, pg, pids } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    push(pg, subtitleSegments({ x: 10 }), 1_000_000);
    push(pg, subtitleSegments({ x: 20, forced: true }), 3_000_000);
    pg.tick(1_000_000);
    expect(pg.plane.rgba({ x: 10, y: 900, w: 1, h: 1 })[3]).toBe(255);
    expect(pg.select('off')).toBe(true);
    expect(pg.plane.hasContent).toBe(false);
    expect(pids).toEqual([]); // same PID, nothing more to show now: no restart
    pg.tick(3_000_000);
    expect(pg.plane.rgba({ x: 20, y: 900, w: 1, h: 1 })[3]).toBe(255);
  });

  it('refuses masked changes and leaves PSR2 alone', () => {
    const { regs, pg, masked } = setup({ masked: ['pgChange'] });
    showStream1(regs);
    pg.playItemStarted(item(), false);
    expect(pg.select({ pg: 2 })).toBe(false);
    expect(regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001);
    masked.clear();
    masked.add('pgEnableDisable');
    expect(pg.select('off')).toBe(false);
    expect(regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001);
    expect(pg.select({ pg: 3 })).toBe(false); // no such stream
    expect(pg.select({ pg: 0 })).toBe(false);
  });

  it('keeps at most 64 completed display sets', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    for (let i = 0; i < 70; i++) push(pg, subtitleSegments({ x: 10 * i, w: 4, h: 2 }), 1_000_000 + i * 1000);
    pg.tick(2_000_000);
    expect(pg.plane.rgba({ x: 690, y: 900, w: 1, h: 1 })[3]).toBe(255);
    // each set clears the one before it, so only the newest is visible
    expect(pg.plane.rgba({ x: 680, y: 900, w: 1, h: 1 })[3]).toBe(0);
    expect(pg.queued).toBe(0);
    for (let i = 0; i < 70; i++) push(pg, subtitleSegments({ x: 10 * i, w: 4, h: 2 }), 5_000_000 + i * 1000);
    expect(pg.queued).toBe(64);
  });

  it('a PSR2 write by the disc program resets and asks for the new PID', () => {
    const { regs, pg, pids } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    push(pg, subtitleSegments({}), 1_000_000);
    pg.tick(1_000_000);
    regs.psrWrite(PSR.PG_STREAM, 0x80000002); // SET_STREAM
    pg.tick(1_010_000);
    expect(pg.plane.hasContent).toBe(false);
    expect(pids).toEqual([0x1201]);
  });

  it('a play item start does not ask for a PID restart', () => {
    const { regs, pg, pids } = setup();
    pg.playItemStarted(item(), true);
    regs.psrWrite(PSR.PG_STREAM, 0x80000002); // the navigator's _update_clip_psrs before the next item opens
    pg.playItemStarted(item(), false);
    pg.tick(0);
    expect(pids).toEqual([]);
    expect(pg.pid).toBe(0x1201);
  });

  it('refuses a selection as a whole when any part of it is masked', () => {
    const { regs, pg } = setup({ masked: ['pgChange'] });
    pg.playItemStarted(item(), true); // stream 1, display off
    expect(pg.select({ pg: 2 })).toBe(false); // would turn the display on (allowed) and change the stream (masked)
    expect(regs.psrRead(PSR.PG_STREAM) & 0x80000fff).toBe(1);
  });

  it('keeps the previous play item\'s queued display sets until presentation reaches the next item', () => {
    const { regs, pg, pids } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false, 0);
    push(pg, subtitleSegments({ x: 10 }), 1_000_000);
    pg.playItemStarted(item(), false, 2_000_000); // the reader opened the next item while 1 s is still ahead
    push(pg, subtitleSegments({ x: 300 }), 2_500_000);
    pg.tick(1_000_000);
    expect(pg.plane.rgba({ x: 10, y: 900, w: 1, h: 1 })[3]).toBe(255);
    pg.tick(2_000_000);
    expect(pg.plane.hasContent).toBe(false); // _init_pg_stream at the item change
    pg.tick(2_500_000);
    expect(pg.plane.rgba({ x: 300, y: 900, w: 1, h: 1 })[3]).toBe(255);
    expect(pids).toEqual([]);
  });

  it('keeps a subtitle on screen until presentation reaches the next play item, even with nothing queued', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false, 0);
    push(pg, subtitleSegments({ x: 10 }), 1_000_000); // its clear set lies past OUT (dropped) or in the next clip
    pg.tick(1_000_000);
    pg.playItemStarted(item(), false, 2_000_000); // the reader opens the next item 1 s ahead, queue empty
    pg.tick(1_500_000);
    expect(pg.plane.rgba({ x: 10, y: 900, w: 1, h: 1 })[3]).toBe(255);
    pg.tick(2_000_000);
    expect(pg.plane.hasContent).toBe(false);
  });

  describe('Epoch Continue at a seamless play item change', () => {
    const seamless = (cc = 5): PlayItem => item(undefined, cc);
    const lit = (pg: PgStreamControl, x: number): boolean => pg.plane.rgba({ x, y: 900, w: 1, h: 1 })[3] === 255;
    /** Item A shows a subtitle (composition 4) from 1 s; the reader opens item B at 2 s while it is on screen. */
    const startB = (pg: PgStreamControl, regs: RegisterFile, b: PlayItem): void => {
      showStream1(regs);
      pg.playItemStarted(item(), false, 0);
      push(pg, subtitleSegments({ x: 10, compositionNumber: 4 }), 1_000_000);
      pg.tick(1_000_000);
      pg.playItemStarted(b, false, 2_000_000);
    };

    it('keeps the subtitle on screen across the change when the next clip continues the epoch', () => {
      const { regs, pg } = setup();
      startB(pg, regs, seamless());
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_100_000);
      pg.tick(2_000_000);
      expect(lit(pg, 10)).toBe(true); // no reset at the item change
      pg.tick(2_100_000);
      expect(lit(pg, 10)).toBe(true);
      push(pg, clearSegments(5), 3_000_000); // a Normal Case set of the same epoch
      pg.tick(3_000_000);
      expect(pg.plane.hasContent).toBe(false);
    });

    it('treats connection condition 6 as 5', () => {
      const { regs, pg } = setup();
      startB(pg, regs, seamless(6));
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_100_000);
      pg.tick(2_050_000);
      expect(lit(pg, 10)).toBe(true);
    });

    it('resets at the change when the next clip starts another epoch', () => {
      const { regs, pg } = setup();
      startB(pg, regs, seamless());
      push(pg, subtitleSegments({ x: 300, compositionNumber: 0 }), 2_500_000);
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
      pg.tick(2_500_000);
      expect(lit(pg, 300)).toBe(true);
    });

    it('resets at the change when the composition number is another', () => {
      const { regs, pg } = setup();
      startB(pg, regs, seamless());
      push(pg, subtitleSegments({ x: 300, state: 'epochContinue', compositionNumber: 9 }), 2_500_000);
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
      pg.tick(2_500_000);
      expect(lit(pg, 300)).toBe(true);
    });

    it('resets at a change that is not seamless, whatever the next clip says', () => {
      const { regs, pg } = setup();
      startB(pg, regs, item());
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_500_000);
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
      pg.tick(2_500_000);
      expect(lit(pg, 10)).toBe(true);
    });

    it('resets when presentation reaches the change before the next clip has said anything', () => {
      const { regs, pg } = setup();
      startB(pg, regs, seamless());
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_100_000); // read late: still shown
      pg.tick(2_100_000);
      expect(lit(pg, 10)).toBe(true);
    });

    it('resets when the stream is another in the next item', () => {
      const { regs, pg } = setup();
      startB(pg, regs, item([{ pid: 0x1205, lang: 'eng' }], 5));
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_500_000);
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
    });

    it('after a seek the continued epoch is an epoch start', () => {
      const { regs, pg } = setup();
      startB(pg, regs, seamless());
      pg.seek();
      pg.playItemStarted(seamless(), false, 2_000_000);
      expect(pg.plane.hasContent).toBe(false);
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_100_000);
      pg.tick(2_100_000);
      expect(lit(pg, 10)).toBe(true);
    });

    it('as libbluray, resets at every play item change', () => {
      const { regs, pg } = setup({ pgAsLibbluray: true });
      startB(pg, regs, seamless());
      push(pg, subtitleSegments({ x: 10, state: 'epochContinue', compositionNumber: 4 }), 2_500_000);
      pg.tick(2_000_000);
      expect(pg.plane.hasContent).toBe(false);
    });
  });

  it('resets at each of two play item boundaries that the reader passes within its read-ahead', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false, 0);
    push(pg, subtitleSegments({ x: 10 }), 1_000_000); // item A: on screen up to its end at 2 s
    pg.tick(1_000_000);
    pg.playItemStarted(item(), false, 2_000_000); // a short item B
    push(pg, subtitleSegments({ x: 300 }), 2_500_000);
    pg.playItemStarted(item(), false, 3_000_000); // item C, read before presentation reaches B
    pg.tick(2_000_000);
    expect(pg.plane.hasContent).toBe(false); // A's subtitle ends with A
    pg.tick(2_500_000);
    expect(pg.plane.rgba({ x: 300, y: 900, w: 1, h: 1 })[3]).toBe(255);
    pg.tick(3_000_000);
    expect(pg.plane.hasContent).toBe(false); // and B's with B
  });

  it('after a seek starts the item at the target, a subtitle due at the target still shows', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false, 0);
    push(pg, subtitleSegments({ x: 10 }), 1_000_000);
    pg.tick(1_000_000);
    pg.seek();
    pg.playItemStarted(item(), false, 5_500_000); // the read starts at the keyframe before 5.5 s
    push(pg, subtitleSegments({ x: 40 }), 5_200_000);
    pg.tick(5_500_000);
    expect(pg.plane.rgba({ x: 40, y: 900, w: 1, h: 1 })[3]).toBe(255);
  });

  it('gives no PID for a sub-path stream', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item([{ pid: 0x1200, lang: 'eng', streamType: 2 }]), false);
    expect(pg.pid).toBeNull();
  });

  it('counts corrupt segments and stop closes the plane', () => {
    const { regs, pg } = setup();
    showStream1(regs);
    pg.playItemStarted(item(), false);
    const bad = [
      pcsSegment({ compositionState: 'epochStart', paletteId: 0, objects: [{ objectId: 0, windowId: 0, x: 0, y: 0 }] }).subarray(0, 12),
      wdsSegment([]), pdsSegment(0, 0, []), ...odsSegment(0, 0, 2, 2, [[1, 1], [1, 1]]), endSegment(),
    ];
    push(pg, bad, 1000);
    expect(pg.errors).toBe(1);
    push(pg, subtitleSegments({}), 2000);
    pg.tick(2000);
    expect(pg.plane.hasContent).toBe(true);
    pg.stop();
    expect(pg.plane.hasContent).toBe(false);
    expect(pg.pid).toBeNull();
  });
});

// ---- TextST -------------------------------------------------------------------------------------------------------

const TEXT_CODING = 0x92;
/** The main clip's first PTS, as on the synthetic discs. */
const CLIP_START = 900_000;
const at = (seconds: number): number => CLIP_START + Math.round(seconds * 90_000);

/** A play item with PG stream 1 on the main path and TextST streams 2 (eng, sub-path 0) and 3 (fra, sub-path 1). */
function textItem(): PlayItem {
  const mpls = parseMpls(buildMpls({
    playItems: [{
      clipId: '00001', inTime: CLIP_START / 2, outTime: CLIP_START / 2 + 45_000 * 60,
      video: [{ pid: 0x1011, codingType: 0x1b }],
      pg: [
        { pid: 0x1200, codingType: PG_CODING, lang: 'eng' },
        { pid: 0x1800, codingType: TEXT_CODING, lang: 'eng', streamType: 2, subPathId: 0, subClipId: 0, charCode: 1 },
        { pid: 0x1800, codingType: TEXT_CODING, lang: 'fra', streamType: 2, subPathId: 1, subClipId: 0, charCode: 1 },
      ],
    }],
  }));
  return mpls.playItems[0]!;
}

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A dialog shown in region style 0 from `from` to `to` seconds of clip time; `forced` sets forced_on_flag. */
function dialog(from: number, to: number, text: string, forced = false): DialogPresentationSpec {
  return { startPts: at(from), endPts: at(to), regions: [{ forcedOn: forced, regionStyleIdRef: 0, elems: [{ type: 'string', bytes: ascii(text) }] }] };
}

/** The dialogs most tests use: a line at 1–3 s, a forced line at 3.5–5.5 s, a long one at 10–20 s. */
const DIALOGS = [dialog(1, 3, 'One'), dialog(3.5, 5.5, 'Forced', true), dialog(10, 20, 'Long')];

/** A TextST clip's bytes: the dialog style and the dialogs, each segment its own PES on PID 0x1800. */
function textStClip(dialogs: DialogPresentationSpec[], userStyles: TextStUserStyleSpec[] = []): Uint8Array {
  const style = dialogStyleSegment({
    regionStyles: [{
      id: 0, region: { xpos: 100, ypos: 300, width: 1720, height: 200 }, backgroundColor: 0,
      textBox: { xpos: 0, ypos: 0, width: 1720, height: 200 }, lineSpace: 40, fontSize: 32, fontColor: 1,
    }],
    userStyles, palette: [{ id: 1, y: 235, cr: 128, cb: 128, t: 255 }], totalDialog: dialogs.length,
  });
  const segments = [style, ...dialogs.map(dialogPresentationSegment)];
  return muxM2ts(segments.map((seg) => ({ pid: 0x1800, streamId: 0, pts: 0, payload: new Uint8Array(0), raw: textStPes(seg) }))).bytes;
}

/** Glyphs without FreeType: every character a solid box as tall as the font size and half as wide. */
function fakeGlyphs(): TextStGlyphs {
  let fonts = 0;
  let size = 32;
  return {
    addFont: (bytes) => (bytes.length > 0 ? (fonts++, true) : false),
    fontCount: () => fonts,
    setSize: (_, s) => { size = s; },
    styleFlags: () => 0,
    loadChar: () => true,
    embolden: () => {},
    oblique: () => {},
    renderSlot: () => true,
    ascender: () => size,
    slot: () => {
      const width = size >> 1;
      return { width, rows: size, pitch: width, left: 0, top: size, advanceX: width + 2, buffer: new Uint8Array(width * size).fill(0xff) };
    },
    stroke: () => null,
    reset: () => { fonts = 0; },
  };
}

/** Lets the TextST load's promises settle. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface TextStSetupOptions {
  /** Each sub-path's clip bytes, by clip id (sub-path 0 is 00011, sub-path 1 is 00012). */
  clips?: Record<string, Uint8Array>;
  fonts?: boolean;
  /** Two play items over the same clip time from 0 s, the first 10 s long and the second 30 s, instead of one of 60 s. */
  shortItems?: boolean;
  /** A read that waits until aborted, for that clip. */
  hang?: string;
  /** Seikou's additions (default on); off as in the libbluray comparisons. */
  additions?: boolean;
  /** The sub-path clip keeps its own times, this many 90 kHz ticks past the main clip's, and the host places it by the SubPlayItem (subPathAt). */
  ownTimes90?: number;
}

function textStSetup(opts: TextStSetupOptions = {}) {
  const regs = new RegisterFile();
  const pids: Array<number | null> = [];
  const reads: string[] = [];
  const aborted: string[] = [];
  const clips = opts.clips ?? { '00011': textStClip(DIALOGS) };
  const host: TextStHost = {
    additions: opts.additions ?? true,
    subPathClip: (subPath, subClip) => (subClip === 0 ? (['00011', '00012'][subPath] ?? null) : null),
    async readSubPathClip(clipId, signal, onChunk) {
      reads.push(clipId);
      signal.addEventListener('abort', () => aborted.push(clipId), { once: true });
      if (clipId === opts.hang) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      const bytes = clips[clipId];
      if (!bytes) throw new Error(`no clip ${clipId}`);
      // chunks that cut source packets, as 2 MB reads of a real clip do
      for (let o = 0; o < bytes.length; o += 1000) onChunk(bytes.subarray(o, o + 1000));
    },
    clipFontFiles: async () => ['00000'],
    readAuxFont: async () => (opts.fonts === false ? null : new Uint8Array([1, 2, 3])),
    textStGlyphs: async () => fakeGlyphs(),
    locate(playlistUs) {
      if (!opts.shortItems) return { index: 0, clip90: CLIP_START + playlistUs * 0.09, in90: CLIP_START, out90: CLIP_START + 60 * 90_000 };
      // item 0 plays 0–10 s of clip time, item 1 (from 10 s of playlist time) 0–30 s of the same clip time
      const index = playlistUs < 10_000_000 ? 0 : 1;
      return { index, clip90: CLIP_START + (playlistUs - index * 10_000_000) * 0.09, in90: CLIP_START, out90: CLIP_START + (index ? 30 : 10) * 90_000 };
    },
  };
  const pg = new PgStreamControl({ regs, isMasked: () => false, pidChanged: (pid) => pids.push(pid), textSt: host });
  return { regs, pg, pids, reads, aborted };
}

/** Stream 2 (TextST, eng) on with the display flag, then the play item opened and the clip loaded. */
async function showTextSt(t: ReturnType<typeof textStSetup>, value = 0x80000002): Promise<void> {
  t.regs.psrWrite(PSR.PG_STREAM, value);
  t.pg.playItemStarted(textItem(), false, 0);
  await settle();
}

describe('PgStreamControl TextST', () => {
  it('selecting TextST loads its clip once and shows dialog 1 at 1.0 s', async () => {
    const t = textStSetup();
    await showTextSt(t);
    expect(t.reads).toEqual(['00011']);
    expect(t.pg.pid).toBeNull();
    t.pg.tick(999_000);
    expect(t.pg.plane.hasContent).toBe(false);
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hasContent).toBe(true);
    t.pg.tick(2_999_000);
    expect(t.pg.plane.hasContent).toBe(true);
    t.pg.tick(3_000_000);
    expect(t.pg.plane.hasContent).toBe(false);
    expect(t.pg.textSt).toMatchObject({ clip: '00011', dialogs: 3, fonts: 1, shown: 1, errors: 0 });
    // the same stream again (the display toggled) loads nothing more
    expect(t.pg.select('off')).toBe(true);
    expect(t.pg.select({ pg: 2 })).toBe(true);
    await settle();
    expect(t.reads).toEqual(['00011']);
  });

  it('a pick in the middle of the playlist loads the clip and shows the dialog on screen at once', async () => {
    const t = textStSetup();
    await showTextSt(t, 0x80000001); // PG to start with
    t.pg.tick(12_000_000);
    expect(t.reads).toEqual([]);
    expect(t.pg.select({ pg: 2 })).toBe(true);
    await settle();
    expect(t.reads).toEqual(['00011']);
    t.pg.tick(12_100_000);
    expect(t.pg.plane.hasContent).toBe(true);
  });

  it('with the additions off, a pick in the middle of the playlist loads nothing, as libbluray', async () => {
    const t = textStSetup({ additions: false });
    await showTextSt(t, 0x80000001); // PG to start with
    expect(t.pg.select({ pg: 2 })).toBe(true);
    await settle();
    expect(t.reads).toEqual([]);
    for (let us = 0; us <= 3_000_000; us += 250_000) t.pg.tick(us);
    expect(t.pg.plane.hasContent).toBe(false);
  });

  it('with the additions off, the dialogs show with the display flag off, as libbluray', async () => {
    const t = textStSetup({ additions: false });
    await showTextSt(t, 0x00000002);
    t.pg.tick(0);
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hasContent).toBe(true);
  });

  it('a newer pick aborts an older load', async () => {
    const t = textStSetup({ clips: { '00011': textStClip(DIALOGS), '00012': textStClip([dialog(1, 3, 'Un')]) }, hang: '00011' });
    await showTextSt(t);
    expect(t.pg.select({ pg: 3 })).toBe(true);
    await settle();
    expect(t.aborted).toEqual(['00011']);
    t.pg.tick(1_000_000);
    expect(t.pg.textSt).toMatchObject({ clip: '00012', dialogs: 1, shown: 1 });
  });

  it('drops a picked user style the next TextST stream does not have', async () => {
    const t = textStSetup({ clips: { '00011': textStClip(DIALOGS, [{ id: 0, fontSize: 12 }, { id: 1 }, { id: 2 }, { id: 3 }]), '00012': textStClip(DIALOGS, [{ id: 0, fontSize: 12 }]) } });
    await showTextSt(t);
    t.pg.selectTextStStyle(3);
    expect(t.pg.textStStyle).toBe(3);
    expect(t.pg.textStStyleLabels).toHaveLength(4);
    expect(t.pg.select({ pg: 3 })).toBe(true);
    await settle();
    expect(t.pg.textSt).toMatchObject({ clip: '00012', userStyles: 1, userStyle: null });
    expect(t.pg.textStStyle).toBeNull();
    expect(t.pg.textStStyleLabels).toHaveLength(1);
  });

  it('switching TextST back to PG restores PG', async () => {
    const t = textStSetup();
    await showTextSt(t);
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hasContent).toBe(true);
    expect(t.pg.select({ pg: 1 })).toBe(true);
    expect(t.pg.plane.hasContent).toBe(false);
    expect(t.pids).toEqual([0x1200]);
    expect(t.pg.textSt).toBeNull();
    push(t.pg, subtitleSegments({ x: 100 }), 1_500_000);
    t.pg.tick(1_500_000);
    expect(t.pg.plane.rgba({ x: 100, y: 900, w: 1, h: 1 })[3]).toBe(255);
    const pgOnly = t.pg.plane.hash();
    t.pg.tick(3_600_000); // TextST's forced dialog would start here: nothing of TextST draws
    expect(t.pg.plane.hash()).toBe(pgOnly);
    // and back to TextST: no new read, the long dialog shows at once
    expect(t.pg.select({ pg: 2 })).toBe(true);
    t.pg.tick(12_000_000);
    expect(t.reads).toEqual(['00011']);
    expect(t.pg.plane.rgba({ x: 100, y: 900, w: 1, h: 1 })[3]).toBe(0);
    expect(t.pg.plane.hasContent).toBe(true);
  });

  it('dialog outside the play item is not drawn', async () => {
    // the long dialog (10–20 s of clip time) starts at the first item's OUT: it waits for the second item
    const t = textStSetup({ shortItems: true });
    await showTextSt(t);
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hasContent).toBe(true);
    t.pg.tick(9_999_000);
    expect(t.pg.plane.hasContent).toBe(false);
    // the second item opens its clip as libbluray does (GC_CTRL_PG_RESET, then the timer from the clip's time): the
    // dialogs start again from the first, so dialog 1 shows again at 1 s of its clip time
    t.pg.tick(11_000_000);
    expect(t.pg.plane.hasContent).toBe(true);
    for (let us = 12_000_000; us < 20_000_000; us += 500_000) t.pg.tick(us);
    // hashing the plane at every step is slow: count instead (dialog 1 twice, then the forced one at 13.5 s)
    expect(t.pg.textSt?.shown).toBe(3);
    expect(t.pg.plane.hasContent).toBe(false);
    t.pg.tick(20_000_000); // 10 s of the second item's clip time, inside its IN–OUT
    expect(t.pg.plane.hasContent).toBe(true);
  });

  it('missing font draws nothing and counts an error', async () => {
    const t = textStSetup({ fonts: false });
    await showTextSt(t);
    t.pg.tick(1_000_000);
    t.pg.tick(1_500_000);
    expect(t.pg.plane.hasContent).toBe(false);
    expect(t.pg.textSt).toMatchObject({ clip: '00011', dialogs: 3, fonts: 0, shown: 0, errors: 1 });
  });

  it('seek back re-shows dialogs', async () => {
    const t = textStSetup();
    await showTextSt(t);
    t.pg.tick(1_000_000);
    const one = t.pg.plane.hash();
    t.pg.tick(3_000_000);
    t.pg.tick(5_000_000);
    t.pg.seek();
    expect(t.pg.plane.hasContent).toBe(false);
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hash()).toBe(one);
  });

  it('a seek into the long dialog shows it at once', async () => {
    const t = textStSetup();
    await showTextSt(t);
    t.pg.tick(1_000_000);
    t.pg.seek();
    t.pg.tick(15_000_000);
    expect(t.pg.plane.hasContent).toBe(true);
    t.pg.tick(20_000_000);
    expect(t.pg.plane.hasContent).toBe(false);
  });

  it('display off hides all but the forced dialog, and turning subtitles off clears TextST', async () => {
    const t = textStSetup();
    await showTextSt(t, 0x00000002);
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hasContent).toBe(false);
    t.pg.tick(3_500_000);
    expect(t.pg.plane.hasContent).toBe(true);
    t.pg.tick(5_500_000);
    t.pg.tick(10_000_000);
    expect(t.pg.plane.hasContent).toBe(false);

    const on = textStSetup();
    await showTextSt(on);
    on.pg.tick(1_000_000);
    expect(on.pg.plane.hasContent).toBe(true);
    expect(on.pg.select('off')).toBe(true);
    expect(on.pg.plane.hasContent).toBe(false);
    on.pg.tick(1_500_000);
    expect(on.pg.plane.hasContent).toBe(false);
  });

  it('tracks() lists the TextST streams', () => {
    const t = textStSetup();
    t.pg.playItemStarted(textItem(), false);
    expect(t.pg.tracks()).toEqual([{ index: 1, language: 'eng' }, { index: 2, language: 'eng' }, { index: 3, language: 'fra' }]);
  });

  it('selectTextStStyle changes the next dialog\'s plane hash', async () => {
    const t = textStSetup({ clips: { '00011': textStClip(DIALOGS, [{ id: 0, fontSize: 12 }, { id: 1, regionVpos: -100 }, { id: 2, fontSize: -4, regionVpos: 40 }, { id: 3 }]) } });
    await showTextSt(t);
    expect(t.pg.textStStyleLabels).toEqual(['Larger text', 'Higher', 'Smaller text, Lower', 'Style 4']);
    t.pg.tick(1_000_000);
    const own = t.pg.plane.hash();
    t.pg.selectTextStStyle(1);
    expect(t.pg.textStStyle).toBe(1);
    t.pg.seek();
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hash()).not.toBe(own);
    expect(t.pg.textSt).toMatchObject({ userStyles: 4, userStyle: 1 });
    t.pg.selectTextStStyle(null);
    t.pg.seek();
    t.pg.tick(1_000_000);
    expect(t.pg.plane.hash()).toBe(own);
  });
});

// ---- Sub-path PG -------------------------------------------------------------------------------------------------

/** A play item with PG stream 1 on the main path and stream 2, the same PID, on sub-path 2 (clip 00010). */
function subPgItem(): PlayItem {
  const mpls = parseMpls(buildMpls({
    playItems: [{
      clipId: '00001', inTime: CLIP_START / 2, outTime: CLIP_START / 2 + 45_000 * 60,
      video: [{ pid: 0x1011, codingType: 0x1b }],
      pg: [
        { pid: 0x1200, codingType: PG_CODING, lang: 'eng' },
        { pid: 0x1200, codingType: PG_CODING, lang: 'eng', streamType: 2, subPathId: 2, subClipId: 0 },
        { pid: 0x1800, codingType: TEXT_CODING, lang: 'eng', streamType: 2, subPathId: 0, subClipId: 0, charCode: 1 },
      ],
    }],
  }));
  return mpls.playItems[0]!;
}

/** The display sets of both PG streams, in seconds of playlist time: a line at 1–3 s, another at 4–6 s, one at 10–20 s. */
const PG_LINES: Array<[number, Uint8Array[]]> = [
  [1, subtitleSegments({ x: 100 })], [3, clearSegments(1)],
  [4, subtitleSegments({ x: 300, compositionNumber: 2 })], [6, clearSegments(3)],
  [10, subtitleSegments({ x: 500, compositionNumber: 4 })], [20, clearSegments(5)],
];

/** The sub-path clip of PG_LINES: the same segments at the same times of the main clip's STC, or `shift90` later. */
function subPgClip(shift90 = 0): Uint8Array {
  return muxM2ts(PG_LINES.flatMap(([s, segs]) => segs.map((payload) => ({ pid: 0x1200, streamId: 0xbd, pts: at(s) + shift90, payload })))).bytes;
}

interface SubPgOptions {
  /** How the read of 00010 ends: the default reads it all. */
  read?: 'ok' | 'too-large' | 'fail' | 'gate';
  /** Seikou's additions (default on); off as in the libbluray comparisons. */
  additions?: boolean;
  /** The sub-path clip keeps its own times, this many 90 kHz ticks past the main clip's, and the host places it by the SubPlayItem (subPathAt). */
  ownTimes90?: number;
}

function subPgSetup(opts: SubPgOptions = {}) {
  const regs = new RegisterFile();
  const reads: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const host: TextStHost = {
    additions: opts.additions ?? true,
    subPathClip: (subPath, subClip) => (subClip === 0 ? (['00011', '00012', '00010'][subPath] ?? null) : null),
    async readSubPathClip(clipId, signal, onChunk) {
      reads.push(clipId);
      if (clipId === '00011') { onChunk(textStClip(DIALOGS)); return; }
      if (opts.read === 'too-large') throw new SubPathTooLargeError('00010');
      const bytes = subPgClip(opts.ownTimes90 ?? 0);
      const half = Math.floor(bytes.length / 2 / 192) * 192;
      onChunk(bytes.subarray(0, 1000));
      onChunk(bytes.subarray(1000, half));
      if (opts.read === 'fail') throw new Error('read failed');
      if (opts.read === 'gate') await gate;
      signal.throwIfAborted();
      onChunk(bytes.subarray(half));
    },
    clipFontFiles: async () => ['00000'],
    readAuxFont: async () => new Uint8Array([1, 2, 3]),
    textStGlyphs: async () => fakeGlyphs(),
    locate: (playlistUs) => ({ index: 0, clip90: CLIP_START + playlistUs * 0.09, in90: CLIP_START, out90: CLIP_START + 60 * 90_000 }),
    ...(opts.ownTimes90 !== undefined
      ? { subPathAt: (subPath: number, _subClip: number, playlistUs: number) => (subPath === 2 ? { clipId: '00010', clip90: CLIP_START + opts.ownTimes90! + playlistUs * 0.09, out90: CLIP_START + opts.ownTimes90! + 60 * 90_000 } : null) }
      : {}),
  };
  const pg = new PgStreamControl({ regs, isMasked: () => false, pidChanged: () => {}, textSt: host });
  return { regs, pg, reads, release: () => release() };
}

/** Times (seconds of playlist time) the hashes are compared at: hashing the whole plane is slow, so not every tick. */
const HASH_AT = new Set([0.5, 1, 3, 4, 6, 15, 20]);

/** Ticks every 100 ms from 0 to 21 s, recording the plane's hash ('empty' when nothing shows) at the times of HASH_AT. */
function planeHashes(pg: PgStreamControl, feedMain: boolean): string[] {
  const hashes: string[] = [];
  const fed = new Set<number>();
  for (let k = 0; k <= 210; k++) {
    const t = k * 100_000;
    if (feedMain) {
      // the pipeline delivers main-path units about a second ahead
      for (const [s, segs] of PG_LINES) if (!fed.has(s) && s * 1e6 <= t + 1_000_000) { fed.add(s); push(pg, segs, s * 1e6); }
    }
    pg.tick(t);
    if (HASH_AT.has(k / 10)) hashes.push(pg.plane.hasContent ? pg.plane.hash() : 'empty');
  }
  return hashes;
}

describe('PgStreamControl sub-path PG', () => {
  it('stream 2 on a sub-path shows the same planes as stream 1 in the mux at the same times', async () => {
    const main = subPgSetup();
    main.regs.psrWrite(PSR.PG_STREAM, 0x80000001);
    main.pg.playItemStarted(subPgItem(), false, 0);
    const expected = planeHashes(main.pg, true);

    const sub = subPgSetup();
    sub.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    sub.pg.playItemStarted(subPgItem(), false, 0);
    expect(sub.pg.pid).toBeNull();
    expect(sub.pg.subPathPg).toBe('reading');
    await settle();
    expect(sub.reads).toEqual(['00010']);
    expect(sub.pg.subPathPg).toBe('ready');
    expect(planeHashes(sub.pg, false)).toEqual(expected);
    expect(new Set(expected).size).toBeGreaterThan(2);
    // two runs of 21 s of subtitles, 1.5 s alone: more than the default 5 s when the whole suite runs beside it
  }, 30_000);

  it('a sub-path clip with times of its own shows at the playlist times its SubPlayItem places it at', async () => {
    const main = subPgSetup();
    main.regs.psrWrite(PSR.PG_STREAM, 0x80000001);
    main.pg.playItemStarted(subPgItem(), false, 0);
    const expected = planeHashes(main.pg, true);

    // the sub-clip's clock runs 500 s ahead of the main clip's: read by the main clip's times nothing would ever show
    const sub = subPgSetup({ ownTimes90: 500 * 90_000 });
    sub.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    sub.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    expect(sub.pg.subPathPg).toBe('ready');
    expect(planeHashes(sub.pg, false)).toEqual(expected);
  }, 30_000);

  it('with the additions off, a sub-path PG stream reads nothing and draws nothing, as libbluray', async () => {
    const t = subPgSetup({ additions: false });
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    t.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    expect(t.reads).toEqual([]);
    expect(t.pg.subPathPg).toBeNull();
    expect(planeHashes(t.pg, false).every((h) => h === 'empty')).toBe(true);
  });

  it('tracks() lists the sub-path PG stream', () => {
    const t = subPgSetup();
    t.pg.playItemStarted(subPgItem(), false);
    expect(t.pg.tracks()).toEqual([{ index: 1, language: 'eng' }, { index: 2, language: 'eng' }, { index: 3, language: 'eng' }]);
  });

  it('a clip past the limit draws nothing and says so', async () => {
    const t = subPgSetup({ read: 'too-large' });
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    t.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    expect(t.pg.subPathPg).toBe('too-large');
    for (let us = 0; us < 4_000_000; us += 250_000) t.pg.tick(us);
    expect(t.pg.plane.hasContent).toBe(false);
  });

  it('a failed read draws nothing, even what it read', async () => {
    const t = subPgSetup({ read: 'fail' });
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    t.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    expect(t.pg.subPathPg).toBe('failed');
    t.pg.tick(1_500_000);
    expect(t.pg.plane.hasContent).toBe(false);
  });

  it('a seek feeds from the epoch start before the clock', async () => {
    const t = subPgSetup();
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    t.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    t.pg.tick(1_000_000);
    t.pg.seek();
    expect(t.pg.plane.hasContent).toBe(false);
    // 15 s lies in the epoch that started at 10 s
    t.pg.tick(15_000_000);
    expect(t.pg.plane.rgba({ x: 500, y: 900, w: 1, h: 1 })[3]).toBe(255);
    t.pg.tick(20_000_000);
    expect(t.pg.plane.hasContent).toBe(false);
  });

  it('display sets not read yet show once read, if still due', async () => {
    const t = subPgSetup({ read: 'gate' });
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    t.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    expect(t.pg.subPathPg).toBe('reading');
    t.pg.tick(1_000_000); // the first half is in: the line at 1 s
    expect(t.pg.plane.rgba({ x: 100, y: 900, w: 1, h: 1 })[3]).toBe(255);
    t.pg.tick(10_500_000); // the line at 10 s is in the half not read yet
    expect(t.pg.plane.hasContent).toBe(false);
    t.release();
    await settle();
    expect(t.pg.subPathPg).toBe('ready');
    t.pg.tick(10_600_000);
    expect(t.pg.plane.rgba({ x: 500, y: 900, w: 1, h: 1 })[3]).toBe(255);
  });

  it('switching to TextST and back resets the plane each time', async () => {
    const t = subPgSetup();
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000002);
    t.pg.playItemStarted(subPgItem(), false, 0);
    await settle();
    t.pg.tick(1_000_000);
    expect(t.pg.plane.rgba({ x: 100, y: 900, w: 1, h: 1 })[3]).toBe(255);
    expect(t.pg.select({ pg: 3 })).toBe(true);
    expect(t.pg.subPathPg).toBeNull();
    await settle();
    t.pg.tick(1_100_000); // TextST's first dialog, alone on the plane
    expect(t.pg.plane.rgba({ x: 100, y: 900, w: 1, h: 1 })[3]).toBe(0);
    expect(t.pg.plane.hasContent).toBe(true);
    t.pg.tick(4_000_000); // PG's second line would start here: nothing of PG draws
    expect(t.pg.plane.rgba({ x: 300, y: 900, w: 1, h: 1 })[3]).toBe(0);
    expect(t.pg.select({ pg: 2 })).toBe(true);
    expect(t.reads).toEqual(['00010', '00011']); // the index is kept
    t.pg.tick(4_100_000);
    expect(t.pg.plane.rgba({ x: 300, y: 900, w: 1, h: 1 })[3]).toBe(255);
  });
});
